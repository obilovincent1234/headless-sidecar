// Nexthour headless capture sidecar.
//
// Opens a URL in headless Chromium, watches network traffic, and returns
// the DIRECT stream URLs (.m3u8/.mp4) the player actually loads — including
// players behind JS challenges/obfuscated bundles that plain HTTP clients
// cannot resolve (MultiEmbed/SuperEmbed, AutoEmbed, SmashyStream, Cinezo,
// Filmo, Flixer...). Ad/demo/embed PAGE urls are never returned as streams;
// only media playlist/file requests the player itself makes.
//
//   POST /capture   {url, timeoutMs?, waitMs?, referer?, clickSelector?, clickText?}
//                   (header X-Sidecar-Token if SIDECAR_TOKEN set)
//   → {streams:[{url, referer, origin, userAgent}], finalUrl, frames, title}
//   POST /html      {url, ...} → {html, finalUrl, status, frames, title}
//   GET  /health    → {ok:true, browser:bool, proxyConfigured:bool, ...}
//
// Residential proxy (datacenter bot-walls — Turnstile, CF 403/reset,
// geo/legal 451 — are IP-reputation based):
//   Set RESIDENTIAL_PROXY_URL on THIS service only, e.g.
//     http://USER:PASS@gate.residential-provider.example:PORT
//     socks5://USER:PASS@host:PORT
//   …and every capture's browser traffic egresses through it. No code change
//   or redeploy of the Node API is needed — just set the env on the sidecar
//   (Render dashboard → Environment) and restart the service. Credentials
//   are never logged or returned; /health reports proxyConfigured + the
//   proxy host:port only. PROXY_URL / HTTPS_PROXY are accepted as fallbacks.
//
// Optional persistence:
//   SIDECAR_PROFILE_DIR=/path — reuse a Chromium profile dir so cookies /
//   passed JS challenges survive between captures (needs writable disk;
//   Render free disks are ephemeral, a paid persistent disk works).
//
// Chromium: @sparticuz/chromium on Render/serverless; set LOCAL_CHROMIUM_PATH
// to use a system Chrome locally (dev).
const http = require('http');
const crypto = require('crypto');
const { validateTargetUrl, isBlockedLiteralUrl } = require('./utils/urlSafety');

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.SIDECAR_TOKEN || '';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
// Authentication is mandatory in production: refuse to start unauthenticated
// rather than expose a full browser-capture service to anyone who finds it.
if (IS_PRODUCTION && !TOKEN) {
  console.error('[sidecar] FATAL: SIDECAR_TOKEN is required when NODE_ENV=production (refusing to start unauthenticated)');
  process.exit(1);
}
function tokenMatches(given) {
  if (!TOKEN) return !IS_PRODUCTION;
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const PROFILE_DIR = process.env.SIDECAR_PROFILE_DIR || '';

// ---- residential proxy -------------------------------------------------
// Parse once. The browser gets --proxy-server=scheme://host:port (no
// credentials in argv where possible); per-page auth supplies user/pass.
function parseProxy(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  try {
    const u = new URL(value);
    if (!['http:', 'https:', 'socks5:', 'socks4:'].includes(u.protocol) || !u.hostname) return null;
    return {
      server: `${u.protocol}//${u.host}`,
      host: u.host,
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
    };
  } catch {
    return null;
  }
}
const PROXY = parseProxy(
  process.env.RESIDENTIAL_PROXY_URL || process.env.PROXY_URL ||
  process.env.HTTPS_PROXY || process.env.https_proxy || ''
);
if (process.env.RESIDENTIAL_PROXY_URL && !PROXY) {
  console.error('[sidecar] RESIDENTIAL_PROXY_URL set but unparseable — ignoring (check format scheme://user:pass@host:port)');
}

let puppeteer;
try {
  puppeteer = require('puppeteer-core');
} catch (e) {
  console.error('puppeteer-core missing — run: npm install');
  process.exit(1);
}

let browser = null;
let launching = null;

const STEALTH_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-blink-features=AutomationControlled',
  '--disable-infobars',
  '--no-first-run',
  '--no-default-browser-check',
  '--window-size=1280,720',
  '--lang=en-US,en',
];

async function launch() {
  if (browser) return browser;
  if (launching) return launching;
  launching = (async () => {
    let executablePath;
    let args = [...STEALTH_ARGS];
    const localPath = process.env.LOCAL_CHROMIUM_PATH;
    if (localPath) {
      executablePath = localPath;
    } else {
      // @sparticuz/chromium API shape varies by version (function vs
      // promise/string property, CJS vs ESM default) — normalise all.
      const mod = require('@sparticuz/chromium');
      const chromium = mod.default || mod;
      const ep = chromium.executablePath;
      executablePath = typeof ep === 'function' ? await ep() : await ep;
      let chrArgs = [];
      try {
        chrArgs = typeof chromium.args === 'function' ? await chromium.args() : (chromium.args || []);
      } catch {
        chrArgs = [];
      }
      args = [...chrArgs, ...STEALTH_ARGS, '--single-process'];
    }
    if (PROXY) args.push(`--proxy-server=${PROXY.server}`);
    const launchOpts = {
      executablePath,
      args,
      headless: true,
      defaultViewport: { width: 1280, height: 720 },
      // Bound every CDP call: a renderer hung on a hostile/blocked page must
      // throw within 30s instead of wedging a capture slot indefinitely.
      protocolTimeout: 30000,
    };
    if (PROFILE_DIR) launchOpts.userDataDir = PROFILE_DIR;
    const b = await puppeteer.launch(launchOpts);
    b.on('disconnected', () => {
      browser = null;
      launching = null;
    });
    browser = b;
    console.log(`[sidecar] browser launched proxy=${PROXY ? PROXY.host : 'none'} profile=${PROFILE_DIR ? 'set' : 'ephemeral'}`);
    return b;
  })();
  return launching;
}

// Bounded parallelism: captures run side-by-side in separate pages of the
// same browser (SIDECAR_CONCURRENCY, default 2 — raise on bigger hosts,
// lower it if the container OOMs). Each capture is one page; the browser
// process itself is shared. Requests that wait too long for a slot are
// rejected instead of queueing (and holding callers) indefinitely.
const CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.SIDECAR_CONCURRENCY) || 2));
const QUEUE_TIMEOUT_MS = Math.max(5000, Math.min(120000, Number(process.env.SIDECAR_QUEUE_TIMEOUT_MS) || 30000));
let activeCaptures = 0;
const captureWaiters = [];
let capturesTotal = 0;
let htmlTotal = 0;
let lastCaptureMs = 0;
let lastError = null;
async function acquireSlot() {
  if (activeCaptures < CONCURRENCY) {
    activeCaptures++;
    return;
  }
  await new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null };
    waiter.timer = setTimeout(() => {
      const idx = captureWaiters.indexOf(waiter);
      if (idx >= 0) captureWaiters.splice(idx, 1);
      const err = new Error(`sidecar queue timeout after ${QUEUE_TIMEOUT_MS}ms (busy=${activeCaptures}, queued=${captureWaiters.length})`);
      err.code = 'EQUEUE_TIMEOUT';
      reject(err);
    }, QUEUE_TIMEOUT_MS);
    captureWaiters.push(waiter);
  });
  activeCaptures++;
}
function releaseSlot() {
  activeCaptures = Math.max(0, activeCaptures - 1);
  const next = captureWaiters.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve();
  }
}

const MEDIA_RE = /\.(m3u8|mp4|mov|mkv|webm|mpd)$/i;
// Test the PATHNAME only: testing the whole URL false-positives on domain
// TLDs (e.g. streamingnow.mov/... matched ".mov" and ended polls early).
// Players often fetch playlists through a proxy endpoint whose target (and
// .m3u8 extension) lives in the ?url= query param, e.g.
//   https://api.anyembed.xyz/api/proxy?url=https%3A%2F%2Fcdn...%2Findex.m3u8%3F...
// Recurse into that target so those direct playlists are not dropped.
function isMediaUrl(u, depth = 0) {
  if (!/^https?:\/\//i.test(u || '') || depth > 2) return false;
  try {
    const parsed = new URL(u);
    if (/\.ts$/i.test(parsed.pathname)) return false; // HLS segments, not playlists
    if (MEDIA_RE.test(parsed.pathname)) return true;
    const target = parsed.searchParams.get('url');
    if (target && /^https?:\/\//i.test(target)) return isMediaUrl(target, depth + 1);
    return false;
  } catch {
    return /\.(m3u8|mp4|mov|mkv|webm|mpd)(\?|$)/i.test(u);
  }
}
const DEBUG_URL_RE = /\.(m3u8|mp4|mpd|mov|mkv|webm|json)(?=[?&#/%]|$)|\/api\/proxy|manifest|playlist|sources=|punkflix|yenime|vidgold|flikhub/i;

async function closePageBounded(page) {
  await Promise.race([
    page.close().catch(() => {}),
    new Promise((r) => setTimeout(r, 4000)),
  ]);
}

async function preparePage(page, referer, targetUrl = '') {
  if (typeof page.setDefaultTimeout === 'function') {
    try {
      const maybePromise = page.setDefaultTimeout(20000);
      if (maybePromise && typeof maybePromise.catch === 'function') maybePromise.catch(() => {});
    } catch { /* ignore */ }
  }
  await page.setUserAgent(UA);
  // Only force a Referer header when it is same-host context for the target:
  // a blanket Referer override also rewrites every subresource request, and
  // some embed hosts (VOE) reset the navigation entirely when the forced
  // referer is an unrelated "leech" page URL (verified: detail-page referer
  // → chrome-error, site-root/same-host referer → player loads).
  let forceReferer = '';
  if (referer && targetUrl) {
    try {
      const refHost = new URL(referer).hostname;
      const targetHost = new URL(targetUrl).hostname;
      if (refHost === targetHost || targetHost.endsWith('.' + refHost) || refHost.endsWith('.' + targetHost)) {
        forceReferer = referer;
      }
    } catch { /* ignore */ }
  }
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'en-US,en;q=0.9',
    ...(forceReferer ? { Referer: forceReferer } : {}),
  }).catch(() => {});
  if (PROXY && (PROXY.username || PROXY.password)) {
    await page.authenticate({ username: PROXY.username, password: PROXY.password }).catch(() => {});
  }
  try {
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
      // Headless Chrome ships an empty plugin list, an easy tell.
      if (!navigator.plugins || navigator.plugins.length === 0) {
        Object.defineProperty(navigator, 'plugins', {
          get: () => [
            { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer' },
            { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai' },
            { name: 'Native Client', filename: 'internal-nacl-plugin' },
          ],
        });
      }
      if (!window.chrome) window.chrome = { runtime: {} };
      if (navigator.permissions && navigator.permissions.query) {
        const orig = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = (p) =>
          p && p.name === 'notifications'
            ? Promise.resolve({ state: Notification.permission })
            : orig(p);
      }
    });
  } catch { /* ignore */ }
}

async function waitOutChallenge(page, maxMs) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      const t = await page.title();
      if (!/just a moment|checking your browser|verify you are|moment\.\.\./i.test(t)) return;
    } catch { return; }
    await new Promise((r) => setTimeout(r, 2500));
  }
}

// Player/download pages usually need one deliberate click (play button,
// provider chip, download button) before any media request fires. The
// caller may name that control (clickSelector / clickText); otherwise we
// click centre stage like before. Frames are tried too — most players
// run inside an iframe.
async function interact(page, opts = {}, light = false) {
  const humanClick = async (x, y, frame = null) => {
    try {
      const m = frame ? frame.mouse : page.mouse;
      await m.move(Math.max(0, x - 120), Math.max(0, y - 60), { steps: 3 });
      await m.click(x, y);
      return true;
    } catch { return false; }
  };
  if (opts.clickSelector) {
    for (const frame of [null, ...page.frames().filter((f) => f !== page.mainFrame())]) {
      try {
        const el = frame ? await frame.$(opts.clickSelector) : await page.$(opts.clickSelector);
        if (el) {
          await el.scrollIntoView().catch(() => {});
          const box = await el.boundingBox();
          if (box) await humanClick(box.x + box.width / 2, box.y + box.height / 2, frame);
          else await el.click().catch(() => {});
          return true;
        }
      } catch { /* try next */ }
    }
  }
  if (opts.clickText) {
    const clicked = await page.evaluate((needle) => {
      const wanted = String(needle).toLowerCase();
      const els = [...document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"], .btn, .play, [class*="play" i], [class*="download" i]')];
      const el = els.find((e) => ((e.textContent || '') + ' ' + (e.value || '') + ' ' + (e.getAttribute('aria-label') || '')).toLowerCase().includes(wanted));
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    }, opts.clickText).catch(() => false);
    if (clicked) return true;
  }
  await humanClick(640, 360);
  // Full frame-clicking is for the first attempt only: ad-heavy pages carry
  // a dozen tracker iframes and clicking each one burns seconds per poll.
  if (!light) {
    try {
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        await humanClick(640, 360, frame);
      }
    } catch { /* no-op */ }
  }
  return false;
}

async function collectDomMedia(page) {
  try {
    return await page.evaluate(() => {
      // Extension must sit in the final path segment (before ? or end),
      // not be a domain TLD like streamingnow.mov/...
      const re = /\.(?:m3u8|mp4|mov|mkv|webm|mpd)(?:\?[^/\s"'<>]*)?(?=["'\s<>]|$)/i;
      const pathExt = (u) => {
        try { return re.test(new URL(u).pathname + new URL(u).search.split('&')[0].replace(/\/$/, '')) || /\.(?:m3u8|mp4|mov|mkv|webm|mpd)$/i.test(new URL(u).pathname); }
        catch { return false; }
      };
      const out = new Set();
      const push = (u) => { if (u && pathExt(u) && /^https?:\/\//i.test(u)) out.add(u); };
      document.querySelectorAll('video, source, a[href], iframe[src], embed[src]').forEach((el) => {
        push(el.currentSrc || el.src || el.href || '');
      });
      try {
        const src = document.documentElement.innerHTML || '';
        for (const m of src.matchAll(/https?:\\?\/\\?\/[^\s"'<>\\]+\.(?:m3u8|mp4|mov|mkv|webm|mpd)(?:\?[^\s"'<>]*)?(?=["'\s<>]|$)/gi)) {
          push(m[0].replace(/\\\//g, '/'));
        }
      } catch { /* ignore */ }
      try {
        for (const e of performance.getEntriesByType('resource')) push(e.name);
      } catch { /* ignore */ }
      return [...out];
    });
  } catch {
    return [];
  }
}

function frameUrls(page) {
  try {
    return page.frames().map((f) => { try { return f.url(); } catch { return ''; } }).filter(Boolean).slice(0, 20);
  } catch { return []; }
}

async function withWatchdog(promise, ms, fallback, onTimeout) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          // Caller already gave up; kill the underlying page so it cannot
          // keep consuming browser/memory after its slot was released.
          if (onTimeout) {
            try { const r = onTimeout(); if (r && r.catch) r.catch(() => {}); } catch { /* ignore */ }
          }
          resolve(fallback);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function boundedOpts(opts = {}) {
  const timeoutMs = Math.min(Math.max(Number(opts.timeoutMs) || 45000, 5000), 60000);
  const waitMs = Math.min(Math.max(Number(opts.waitMs) || 9000, 1000), 25000);
  // Hard lifetime: nav/click/polling may never exceed this, even when the
  // caller asks for more. Keeps a 12s/40s caller budget honest.
  const lifetimeMs = Math.min(timeoutMs + waitMs + 15000, 90000);
  return { timeoutMs, waitMs, lifetimeMs };
}

async function capture(url, opts = {}) {
  const startedAt = Date.now();
  const { lifetimeMs } = boundedOpts(opts);
  await acquireSlot();
  let pageRef = null;
  try {
    const out = await withWatchdog(
      captureInner(url, opts, (p) => { pageRef = p; }),
      lifetimeMs,
      { streams: [], finalUrl: url, title: '', frames: [], proxyUsed: !!PROXY, debugRequests: [], timedOut: true },
      async () => { if (pageRef) await closePageBounded(pageRef); }
    );
    capturesTotal++;
    out.durationMs = Date.now() - startedAt;
    if (out.timedOut) {
      lastError = `capture watchdog ${lifetimeMs}ms for ${String(url).slice(0, 100)}`;
      console.warn(`[sidecar] capture TIMEOUT after ${out.durationMs}ms (lifetime cap ${lifetimeMs}ms) url=${String(url).slice(0, 100)} active=${activeCaptures}`);
    } else {
      console.log(`[sidecar] capture ${out.streams.length} stream(s) from ${String(out.finalUrl || url).slice(0, 80)} in ${out.durationMs}ms (active=${activeCaptures}, total=${capturesTotal})`);
    }
    return out;
  } finally {
    lastCaptureMs = Date.now() - startedAt;
    releaseSlot();
  }
}

async function captureInner(url, opts = {}, onPage = null) {
  const { timeoutMs, waitMs, lifetimeMs } = boundedOpts(opts);
  const hardDeadline = Date.now() + lifetimeMs;
  const withinLifetime = () => Date.now() < hardDeadline;
  const b = await launch();
  const page = await b.newPage();
  if (onPage) onPage(page);
  const streams = new Map();
  const debugRequests = [];
  const addStream = (u, referer, origin, userAgent) => {
    // Callers have validated media-ness (extension OR content-type); do not
    // re-filter by extension or proxy-wrapped playlists get dropped. Reject
    // obvious non-media (ad pixels/trackers sometimes ride along).
    if (!u || !/^https?:\/\//i.test(u) || /\.ts(?=[?&#]|$)/i.test(u)) return;
    if (isBlockedLiteralUrl(u)) return; // private/local literal hosts (e.g. via redirects)
    if (/\.(gif|png|jpe?g|webp|css|js|json|txt)(?=[?&#]|$)/i.test(u) && !isMediaUrl(u)) return;
    if (/ping\.gif|jwplayer6|doubleclick|googlesyndication/i.test(u) && !isMediaUrl(u)) return;
    if (!streams.has(u)) streams.set(u, { url: u, referer: referer || '', origin: origin || '', userAgent: userAgent || UA });
  };
  await preparePage(page, opts.referer || '', url);
  page.on('response', (res) => {
    try {
      const u = res.url();
      const ct = String((res.headers() || {})['content-type'] || '');
      const ctMedia = ct.includes('mpegurl') || ct.includes('application/x-mpegurl') || ct.includes('application/dash+xml') || ct.startsWith('video/');
      if (!(isMediaUrl(u) || ctMedia)) return;
      if (!isMediaUrl(u) && /\.(gif|png|jpe?g|webp|json|html?|txt|css|js)(?=[?&#]|$)/i.test(u)) return;
      const h = res.request().headers() || {};
      addStream(u, h.referer || '', h.origin || '', h['user-agent'] || UA);
    } catch { /* ignore */ }
  });
  page.on('request', (req) => {
    try {
      const u = req.url();
      if (DEBUG_URL_RE.test(u) && debugRequests.length < 60 && !debugRequests.includes(u)) debugRequests.push(u);
      if (!isMediaUrl(u)) return;
      const h = req.headers() || {};
      addStream(u, h.referer || '', h.origin || '', h['user-agent'] || UA);
    } catch { /* ignore */ }
  });
  // NOTE: Puppeteer has no 'commit' waitUntil (that is Playwright) — an
  // invalid value throws before navigation starts and leaves about:blank.
  // Use domcontentloaded, catch timeouts (partial load is fine: player
  // stream requests keep firing in the background while we poll), and
  // retry once if the navigation never landed at all.
  const navStartedAt = Date.now();
  // Race the navigation instead of awaiting DOMContentLoaded: ad-heavy
  // players delay that event 25s+ while the player itself is already
  // interactive and fetching its playlist. (Puppeteer's goto timeout would
  // abort the load; racing leaves it running in the background while we
  // interact/poll.) Fallback retry only if it never lands at all.
  const navBudgetMs = Math.min(9000, Math.max(2000, lifetimeMs - (Date.now() - navStartedAt) - 5000));
  const navPromise = page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    .catch(() => {});
  await Promise.race([
    navPromise,
    new Promise((r) => setTimeout(r, navBudgetMs)),
  ]);
  if (withinLifetime() && page.url() === 'about:blank') {
    await Promise.race([
      navPromise,
      new Promise((r) => setTimeout(r, Math.min(10000, Math.max(2000, hardDeadline - Date.now() - 4000)))),
    ]);
  }
  if (withinLifetime() && page.url() === 'about:blank') {
    try { await page.goto(url, { waitUntil: 'load', timeout: Math.max(2000, Math.min(20000, hardDeadline - Date.now())) }); } catch { /* give polling a chance */ }
  }
  console.log(`[sidecar] nav ${Date.now() - navStartedAt}ms url=${page.url().slice(0, 90)} streams=${streams.size}`);
  if (withinLifetime()) await waitOutChallenge(page, Math.min(waitMs, 15000, Math.max(0, hardDeadline - Date.now())));
  if (withinLifetime()) await interact(page, opts);
  console.log(`[sidecar] interact1 done +${Date.now() - navStartedAt}ms streams=${streams.size}`);
  // Poll until a direct stream shows up (players vary wildly in load
  // speed); return as soon as one is captured instead of always
  // waiting the full budget — keeps captures well inside caller timeouts.
  // The hard lifetime deadline always wins over waitMs.
  const deadline = Math.min(Date.now() + waitMs + 8000, hardDeadline);
  let pollIter = 0;
  while (Date.now() < deadline) {
    if (streams.size > 0) break;
    await new Promise((r) => setTimeout(r, 2500));
    // Clicking centre-stage every poll can toggle play/pause or reopen
    // overlays on busy pages (and CDP input dispatch is slow when the main
    // thread is saturated with ads). Interact on the first polls, then
    // mostly just wait for the player's own requests.
    if (pollIter === 0 || pollIter % 5 === 4) {
      await interact(page, opts, true);
    }
    pollIter++;
  }
  if (streams.size === 0) {
    for (const u of await collectDomMedia(page)) addStream(u, page.url(), '', UA);
  }
  let finalUrl = url;
  let title = '';
  try { finalUrl = page.url(); } catch { /* ignore */ }
  try { title = await page.title(); } catch { /* ignore */ }
  const frames = frameUrls(page);
  await closePageBounded(page);
  return { streams: [...streams.values()].slice(0, 10), finalUrl, title, frames, proxyUsed: !!PROXY, debugRequests };
}

async function captureHtmlInner(url, opts = {}, onPage = null) {
  const { timeoutMs, waitMs, lifetimeMs } = boundedOpts(opts);
  const hardDeadline = Date.now() + lifetimeMs;
  const remaining = () => Math.max(0, hardDeadline - Date.now());
  const b = await launch();
  const page = await b.newPage();
  if (onPage) onPage(page);
  await preparePage(page, opts.referer || '', url);
  let status = 0;
  try {
    // Race the navigation: never block past the lifetime cap on a slow
    // DOMContentLoaded; partial DOM is still harvested below.
    const nav = page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
      .then((r) => { status = r ? r.status() : 0; })
      .catch(() => {});
    await Promise.race([nav, new Promise((r) => setTimeout(r, Math.min(remaining(), Math.max(3000, lifetimeMs - 8000))))]);
  } catch { /* partial load still yields DOM below */ }
  if (remaining() > 1000) await new Promise((res) => setTimeout(res, Math.min(waitMs, 12000, remaining())));
  // Cloudflare-style JS challenges need a few seconds to solve + redirect.
  if (remaining() > 1000) await waitOutChallenge(page, Math.min(15000, remaining()));
  if (remaining() > 500) await interact(page, opts);
  if (remaining() > 500) await new Promise((res) => setTimeout(res, Math.min(2500, remaining())));
  // Some players mint their real embed iframe asynchronously after the
  // click (Filmo's /n/ → VOE). Wait briefly for a non-main https frame to
  // appear so callers harvesting frames get the resolved embed, not a
  // single-use mint URL. Pages with frames already present skip instantly.
  for (let i = 0; i < 3; i++) {
    if (remaining() <= 500) break;
    const urls = frameUrls(page);
    const main = urls[0] || '';
    if (urls.some((u) => u !== main && u !== 'about:blank' && !u.startsWith('chrome-error'))) break;
    await new Promise((res) => setTimeout(res, Math.min(2000, remaining())));
  }
  let html = '';
  let finalUrl = url;
  let title = '';
  try {
    html = await page.content();
    finalUrl = page.url();
    title = await page.title();
  } catch { /* ignore */ }
  const frames = frameUrls(page);
  await closePageBounded(page);
  return { html, finalUrl, status, title, frames, proxyUsed: !!PROXY };
}

async function captureHtml(url, opts = {}) {
  const startedAt = Date.now();
  const { lifetimeMs } = boundedOpts(opts);
  await acquireSlot();
  let pageRef = null;
  try {
    const out = await withWatchdog(
      captureHtmlInner(url, opts, (p) => { pageRef = p; }),
      lifetimeMs,
      { html: '', finalUrl: url, status: 0, title: '', frames: [], proxyUsed: !!PROXY, timedOut: true },
      async () => { if (pageRef) await closePageBounded(pageRef); }
    );
    if (out.timedOut) {
      lastError = `html watchdog ${lifetimeMs}ms for ${String(url).slice(0, 100)}`;
      console.warn(`[sidecar] html TIMEOUT after ${Date.now() - startedAt}ms (lifetime cap ${lifetimeMs}ms) url=${String(url).slice(0, 100)}`);
    } else {
      console.log(`[sidecar] html ${String(out.finalUrl).slice(0, 80)} -> ${out.html.length} bytes proxy=${out.proxyUsed} in ${Date.now() - startedAt}ms`);
    }
    return out;
  } finally {
    htmlTotal++;
    lastCaptureMs = Date.now() - startedAt;
    releaseSlot();
  }
}

function readJson(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

function bodyOpts(body) {
  const { timeoutMs, waitMs } = boundedOpts(body || {});
  return {
    timeoutMs,
    waitMs,
    referer: String(body.referer || ''),
    clickSelector: body.clickSelector ? String(body.clickSelector).slice(0, 300) : '',
    clickText: body.clickText ? String(body.clickText).slice(0, 120) : '',
  };
}

function memoryReport() {
  try {
    const m = process.memoryUsage();
    return {
      rssMB: Math.round(m.rss / 1024 / 1024),
      heapUsedMB: Math.round(m.heapUsed / 1024 / 1024),
      heapTotalMB: Math.round(m.heapTotal / 1024 / 1024),
    };
  } catch {
    return {};
  }
}

const server = http.createServer(async (req, res) => {
  const reply = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  try {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/api/health')) {
      return reply(200, {
        ok: true,
        version: 2,
        browser: !!browser,
        busy: activeCaptures,
        concurrency: CONCURRENCY,
        queue: captureWaiters.length,
        capturesTotal,
        htmlTotal,
        lastCaptureMs,
        queueTimeoutMs: QUEUE_TIMEOUT_MS,
        lastError,
        memory: memoryReport(),
        // Safe to expose: presence + host:port only, never credentials.
        proxyConfigured: !!PROXY,
        proxyHost: PROXY ? PROXY.host : null,
        profilePersistent: !!PROFILE_DIR,
      });
    }
    const authorized = tokenMatches(req.headers['x-sidecar-token']);
    if (req.method === 'POST' && req.url === '/html') {
      if (!authorized) return reply(401, { ok: false, error: 'unauthorized' });
      const body = await readJson(req);
      let url;
      try { url = await validateTargetUrl(body.url); }
      catch (e) { return reply(e.status || 400, { ok: false, error: String(e.message || 'invalid url').slice(0, 200) }); }
      const result = await captureHtml(url, bodyOpts(body));
      return reply(200, { ok: true, ...result });
    }
    if (req.method === 'POST' && req.url === '/capture') {
      if (!authorized) return reply(401, { ok: false, error: 'unauthorized' });
      const body = await readJson(req);
      let url;
      try { url = await validateTargetUrl(body.url); }
      catch (e) { return reply(e.status || 400, { ok: false, error: String(e.message || 'invalid url').slice(0, 200) }); }
      const result = await capture(url, bodyOpts(body));
      return reply(200, { ok: true, ...result });
    }
    return reply(404, { ok: false, error: 'not found' });
  } catch (e) {
    return reply(500, { ok: false, error: String((e && e.message) || e).slice(0, 300) });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`headless sidecar v2 listening on 0.0.0.0:${PORT} token=${TOKEN ? 'set' : 'OFF'} proxyEnv=${process.env.RESIDENTIAL_PROXY_URL ? 'set' : 'unset'} proxy=${PROXY ? PROXY.host : 'none'}`);
});

// --- Graceful shutdown ---------------------------------------------------
// On SIGTERM (deploys/restarts): stop accepting new work, reject queued
// waiters, close the shared browser, then exit. Without resume, in-flight
// pages are killed by process exit — bounded by the hard exit deadline.
let shuttingDown = false;
async function initiateShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[sidecar] ${signal} received — shutting down (active=${activeCaptures}, queued=${captureWaiters.length})`);
  const force = setTimeout(() => {
    console.warn('[sidecar] shutdown deadline reached — forcing exit');
    process.exit(1);
  }, 15000);
  if (typeof force.unref === 'function') force.unref();
  try {
    const waiters = captureWaiters.splice(0);
    for (const w of waiters) {
      clearTimeout(w.timer);
      const err = new Error('sidecar shutting down');
      err.code = 'ESHUTDOWN';
      w.reject(err);
    }
    await new Promise((resolve) => server.close(() => resolve()));
    if (browser) {
      await Promise.race([
        browser.close().catch(() => {}),
        new Promise((r) => setTimeout(r, 8000)),
      ]);
      browser = null;
    }
    console.log('[sidecar] shutdown complete');
    process.exit(0);
  } catch (e) {
    console.error('[sidecar] shutdown error:', e && e.message ? e.message : e);
    process.exit(1);
  }
}
process.on('SIGTERM', () => { initiateShutdown('SIGTERM'); });
process.on('SIGINT', () => { initiateShutdown('SIGINT'); });
