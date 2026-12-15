// Nexthour headless capture sidecar.
//
// Opens a URL in headless Chromium, watches network traffic, and returns
// the DIRECT stream URLs (.m3u8/.mp4) the player actually loads — including
// players behind JS challenges/obfuscated bundles that plain HTTP clients
// cannot resolve (MultiEmbed/SuperEmbed, AutoEmbed, Embed.su, SmashyStream).
//
//   POST /capture   {url, timeoutMs?, waitMs?}   (header X-Sidecar-Token if SIDECAR_TOKEN set)
//   → {streams:[{url, referer, origin, userAgent}], finalUrl}
//   GET  /health    → {ok:true, browser:bool}
//
// One capture at a time (single-page queue) to bound memory on small hosts.
// Chromium: @sparticuz/chromium on Render/serverless; set LOCAL_CHROMIUM_PATH
// to use a system Chrome locally (dev).
const http = require('http');

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.SIDECAR_TOKEN || '';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

let puppeteer;
try {
  puppeteer = require('puppeteer-core');
} catch (e) {
  console.error('puppeteer-core missing — run: npm install');
  process.exit(1);
}

let browser = null;
let launching = null;

async function launch() {
  if (browser) return browser;
  if (launching) return launching;
  launching = (async () => {
    let executablePath;
    let args = ['--no-sandbox', '--disable-dev-shm-usage', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--disable-blink-features=AutomationControlled', '--window-size=1280,720'];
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
      args = [...chrArgs, '--no-sandbox', '--disable-dev-shm-usage', '--single-process', '--disable-blink-features=AutomationControlled'];
    }
    const b = await puppeteer.launch({ executablePath, args, headless: true, defaultViewport: { width: 1280, height: 720 } });
    b.on('disconnected', () => {
      browser = null;
      launching = null;
    });
    browser = b;
    return b;
  })();
  return launching;
}

// Bounded parallelism: captures run side-by-side in separate pages of the
// same browser (SIDECAR_CONCURRENCY, default 2 — raise on bigger hosts,
// lower it if the container OOMs). Each capture is one page; the browser
// process itself is shared.
const CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.SIDECAR_CONCURRENCY) || 2));
let activeCaptures = 0;
const captureWaiters = [];
let capturesTotal = 0;
let htmlTotal = 0;
let lastCaptureMs = 0;
async function acquireSlot() {
  if (activeCaptures < CONCURRENCY) {
    activeCaptures++;
    return;
  }
  await new Promise((resolve) => captureWaiters.push(resolve));
  activeCaptures++;
}
function releaseSlot() {
  activeCaptures--;
  const next = captureWaiters.shift();
  if (next) next();
}

async function capture(url, timeoutMs = 45000, waitMs = 9000, referer = '') {
  const startedAt = Date.now();
  await acquireSlot();
  try {
    return await captureInner(url, timeoutMs, waitMs, referer);
  } finally {
    capturesTotal++;
    lastCaptureMs = Date.now() - startedAt;
    console.log(`[sidecar] capture done in ${lastCaptureMs}ms (active=${activeCaptures}, total=${capturesTotal})`);
    releaseSlot();
  }
}

async function captureInner(url, timeoutMs = 45000, waitMs = 9000, referer = '') {
  const b = await launch();
  const page = await b.newPage();
  const streams = new Map();
  await page.setUserAgent(UA);
  try {
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
  } catch { /* ignore */ }
  if (referer) {
    try { await page.setExtraHTTPHeaders({ Referer: referer }); } catch { /* ignore */ }
  }
  page.on('response', (res) => {
    try {
      const u = res.url();
      const ct = String((res.headers() || {})['content-type'] || '');
      if (!(/\.(m3u8|mp4)(\?|$)/i.test(u) || ct.includes('mpegurl') || ct.includes('application/x-mpegurl'))) return;
      if (/\.ts(\?|$)/i.test(u)) return; // segments, not playlists
      if (!streams.has(u)) {
        const h = res.request().headers() || {};
        streams.set(u, { url: u, referer: h.referer || '', origin: h.origin || '', userAgent: h['user-agent'] || UA });
      }
    } catch {
      /* ignore */
    }
  });
  try {
    // 'commit' resolves as soon as navigation starts — players load their
    // stream requests asynchronously long after, and waiting for
    // domcontentloaded from slow/datacenter IPs eats the whole budget.
    await page.goto(url, { waitUntil: 'commit', timeout: Math.min(Math.max(timeoutMs, 5000), 90000) });
  } catch {
    /* partial load is fine — players often keep fetching in background */
  }
  const clickPlay = async () => {
    try {
      await page.mouse.click(640, 360);
    } catch {
      /* no-op */
    }
    try {
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        await frame.mouse.click(640, 360).catch(() => {});
      }
    } catch {
      /* no-op */
    }
  };
  await clickPlay();
  // Poll until a direct stream shows up (players vary wildly in load
  // speed); return as soon as one is captured instead of always
  // waiting the full budget — keeps captures well inside caller timeouts.
  const deadline = Date.now() + Math.min(Math.max(waitMs, 1000), 25000) + 8000;
  while (Date.now() < deadline) {
    if (streams.size > 0) break;
    await new Promise((r) => setTimeout(r, 2000));
    await clickPlay();
  }
  let finalUrl = url;
  try {
    finalUrl = page.url();
  } catch {
    /* ignore */
  }
  await page.close().catch(() => {});
  return { streams: [...streams.values()].slice(0, 10), finalUrl };
}

async function captureHtmlInner(url, timeoutMs = 45000, waitMs = 6000, referer = '') {
  const b = await launch();
  const page = await b.newPage();
  await page.setUserAgent(UA);
  try {
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
  } catch { /* ignore */ }
  if (referer) {
    try { await page.setExtraHTTPHeaders({ Referer: referer }); } catch { /* ignore */ }
  }
  let status = 0;
  try {
    const r = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(Math.max(timeoutMs, 5000), 90000) });
    if (r) status = r.status();
  } catch { /* partial load still yields DOM below */ }
  await new Promise((res) => setTimeout(res, Math.min(Math.max(waitMs, 1000), 25000)));
  // Cloudflare-style JS challenges need a few seconds to solve + redirect.
  try {
    const t = await page.title();
    if (/just a moment|checking your browser|verify you are/i.test(t)) {
      await new Promise((res) => setTimeout(res, 8000));
    }
  } catch { /* ignore */ }
  try { await page.mouse.click(640, 360); } catch { /* no-op */ }
  await new Promise((res) => setTimeout(res, 2500));
  let html = '';
  let finalUrl = url;
  try {
    html = await page.content();
    finalUrl = page.url();
  } catch { /* ignore */ }
  await page.close().catch(() => {});
  return { html, finalUrl, status };
}

async function captureHtml(url, timeoutMs = 45000, waitMs = 6000, referer = '') {
  const startedAt = Date.now();
  await acquireSlot();
  try {
    const out = await captureHtmlInner(url, timeoutMs, waitMs, referer);
    console.log(`[sidecar] html ${String(out.finalUrl).slice(0, 80)} -> ${out.html.length} bytes in ${Date.now() - startedAt}ms`);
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

const server = http.createServer(async (req, res) => {
  const reply = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  try {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/api/health')) {
      return reply(200, { ok: true, browser: !!browser, busy: activeCaptures, concurrency: CONCURRENCY, queue: captureWaiters.length, capturesTotal, htmlTotal, lastCaptureMs });
    }
    if (req.method === 'POST' && req.url === '/html') {
      if (TOKEN && req.headers['x-sidecar-token'] !== TOKEN) {
        return reply(401, { ok: false, error: 'unauthorized' });
      }
      const body = await readJson(req);
      const url = String(body.url || '');
      if (!/^https?:\/\//i.test(url)) {
        return reply(400, { ok: false, error: 'url required (http/https)' });
      }
      const result = await captureHtml(url, body.timeoutMs || 45000, body.waitMs || 6000, String(body.referer || ''));
      return reply(200, { ok: true, ...result });
    }
    if (req.method === 'POST' && req.url === '/capture') {
      if (TOKEN && req.headers['x-sidecar-token'] !== TOKEN) {
        return reply(401, { ok: false, error: 'unauthorized' });
      }
      const body = await readJson(req);
      const url = String(body.url || '');
      if (!/^https?:\/\//i.test(url)) {
        return reply(400, { ok: false, error: 'url required (http/https)' });
      }
      const result = await capture(url, body.timeoutMs || 45000, body.waitMs || 9000, String(body.referer || ''));
      return reply(200, { ok: true, ...result });
    }
    return reply(404, { ok: false, error: 'not found' });
  } catch (e) {
    return reply(500, { ok: false, error: String((e && e.message) || e).slice(0, 300) });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`headless sidecar listening on 0.0.0.0:${PORT} token=${TOKEN ? 'set' : 'OFF'}`);
});
