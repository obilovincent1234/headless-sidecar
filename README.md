# Nexthour Headless Sidecar

Captures **direct stream URLs** (`.m3u8`/`.mp4`) from embed players that
plain HTTP clients cannot resolve — SmashyStream/AnyEmbed, Filmo (mint →
VOE), MultiEmbed/SuperEmbed, AutoEmbed. Only media playlist/file URLs the
player itself loads are returned — never ad/demo/embed **page** URLs.

It opens the player page in headless Chromium, watches network traffic,
clicks play (or a caller-specified selector/text), and returns the direct
stream URLs. The Node TMDB-Embed service calls it **only** for headless
providers and only when `HEADLESS_SIDECAR_URL` is configured — with no
sidecar configured, those providers return nothing.

## API

```
GET  /health
POST /capture   { "url": "https://…", "timeoutMs": 45000, "waitMs": 9000,
                  "referer": "https://…", "clickSelector": "…", "clickText": "…" }
Header: X-Sidecar-Token: <SIDECAR_TOKEN>   (required when SIDECAR_TOKEN set)
→ { "ok": true, "streams": [{"url": "...m3u8", "referer": "...", "origin": "...", "userAgent": "..."}],
    "finalUrl": "...", "title": "...", "frames": ["…"], "proxyUsed": true }
POST /html      { same fields } → { "html": "…", "finalUrl": "…", "status": 200, "frames": ["…"] }
```
`/health` also reports `version`, `proxyConfigured`, `proxyHost` (host:port
only — never credentials), `concurrency`, `capturesTotal`, `lastCaptureMs`.

## Residential proxy (the "buy a proxy, paste one env var" path)

Many player sites hard-block datacenter IPs (Cloudflare/Turnstile resets,
403s, geo/legal blocks). When you buy a residential proxy, **no code change
is needed** — set ONE env var on **this sidecar service only**
(Render dashboard → Environment), then restart/redeploy this service:

```
RESIDENTIAL_PROXY_URL=http://USER:PASS@GATE_HOST:PORT
# or:  socks5://USER:PASS@HOST:PORT
```

Every browser capture then egresses through that proxy (Chromium
`--proxy-server` + per-page proxy auth). `PROXY_URL` / `HTTPS_PROXY` are
accepted as fallbacks. Verify after setting it:

```
curl https://<your-sidecar>.onrender.com/health
# → { "proxyConfigured": true, "proxyHost": "gate…:port", ... }
```

Rules: never commit the proxy URL (it contains credentials), never paste it
in chat — set it only in the Render dashboard. Rotate it if it was ever
shared. The Node API service does **not** need the proxy value.

Optional persistence: `SIDECAR_PROFILE_DIR=/path` reuses a Chromium profile
(cookies / passed JS challenges survive between captures; needs a writable
persistent disk).

## Deploy to Render

1. Push this repo to GitHub (your account).
2. Render → New → Web Service → connect repo (Dockerfile detected, or use `render.yaml`).
3. **Plan: Standard (2GB) recommended.** Free/Starter (512MB) will likely OOM while Chromium runs — captures will fail safely (Node just gets no streams from these providers).
4. Set env `SIDECAR_TOKEN` to a long random token.
5. (When you buy one) set `RESIDENTIAL_PROXY_URL` as above.
6. On the **Node (TMDB-Embed) service** set:
   - `HEADLESS_SIDECAR_URL=https://<your-sidecar>.onrender.com`
   - `HEADLESS_SIDECAR_TOKEN=<same token>`
   (optional) `HEADLESS_TIMEOUT_MS=90000` (default), `PROVIDER_TIMEOUT_MS` unchanged for normal providers.
   (optional) `HEADLESS_AGGREGATE_PROVIDERS=smashystream,filmo` to also run
   Filmo inside aggregate responses (default: smashystream only — the rest
   are single-provider calls so aggregate latency stays bounded).

Direct-stream results depend on the target site not hard-blocking the
egress IP; these providers are best-effort by design and every failure
path returns no streams rather than an ad page. Capture is also
session-sensitive per site: a residential egress removes the IP-reputation
block, which is the part datacenter hosting cannot fix.

## Local dev

```
npm install
LOCAL_CHROMIUM_PATH=/usr/bin/google-chrome SIDECAR_TOKEN=test123 node server.js
curl -X POST localhost:8080/capture -H 'X-Sidecar-Token: test123' \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://player.smashystream.com/movie/603"}'
```

## Tuning & hosting notes

- `SIDECAR_CONCURRENCY` (default 2): parallel captures. Each capture is a
  browser page (~150-300MB). On 512MB plans keep 1-2; on 2GB+ use 3-4.
  `GET /health` reports `busy`, `queue`, `concurrency`, `capturesTotal`.
- **Oracle Cloud VPS:** great for capacity (free Ampere ARM tier fits
  several concurrent captures), but note `@sparticuz/chromium` is x86_64
  only — on ARM install the distro Chromium (`apt install chromium`) and
  set `LOCAL_CHROMIUM_PATH=/usr/bin/chromium`. Oracle IPs are still
  datacenter IPs: bot walls based on IP reputation (Turnstile, YouTube)
  will persist; a US region does avoid EU legal blocks (e.g. Smashy 451).
- Alternative to a paid proxy: run this sidecar on a home connection
  (home PC/VPS) and point Node at it via a tunnel — same code, residential
  egress by location instead of by proxy env.
- Render free (512MB) will likely OOM with concurrency >1; Standard (2GB)
  is the comfortable minimum for parallel captures.
