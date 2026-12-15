# Nexthour Headless Sidecar

Captures **direct stream URLs** (`.m3u8`/`.mp4`) from embed players that
plain HTTP clients cannot resolve — MultiEmbed/SuperEmbed (Cloudflare
Turnstile + obfuscated token player), AutoEmbed (minified bundle fetch),
Embed.su (ad-check JS gate), SmashyStream.

It opens the player page in headless Chromium (one capture at a time),
watches network traffic, clicks play, and returns the playlist/file URLs
the player actually loads. The Node TMDB-Embed service calls it **only**
for those providers and only when `HEADLESS_SIDECAR_URL` is configured —
with no sidecar configured, those providers return nothing (never an ad
player page).

## API

```
GET  /health
POST /capture   { "url": "https://…", "timeoutMs": 45000, "waitMs": 9000 }
Header: X-Sidecar-Token: <SIDECAR_TOKEN>   (required when SIDECAR_TOKEN set)
→ { "ok": true, "streams": [{"url": "...m3u8", "referer": "...", "origin": "...", "userAgent": "..."}], "finalUrl": "..." }
```

## Deploy to Render

1. Push this repo to GitHub (your account).
2. Render → New → Web Service → connect repo (Dockerfile detected, or use `render.yaml`).
3. **Plan: Standard (2GB) recommended.** Free/Starter (512MB) will likely OOM while Chromium runs — captures will fail safely (Node just gets no streams from these providers).
4. Set env `SIDECAR_TOKEN` to a long random token.
5. On the **Node (TMDB-Embed) service** set:
   - `HEADLESS_SIDECAR_URL=https://<your-sidecar>.onrender.com`
   - `HEADLESS_SIDECAR_TOKEN=<same token>`
   (optional) `HEADLESS_TIMEOUT_MS=90000` (default), `PROVIDER_TIMEOUT_MS` unchanged for normal providers.

Direct-stream results depend on the target site not hard-blocking the
hosting IP; these providers are best-effort by design and every failure
path returns no streams rather than an ad page.

## Local dev

```
npm install
LOCAL_CHROMIUM_PATH=/usr/bin/google-chrome SIDECAR_TOKEN=test123 node server.js
curl -X POST localhost:8080/capture -H 'X-Sidecar-Token: test123' \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://autoembed.me/movie/tmdb/603"}'
```
