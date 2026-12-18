// SSRF guards for user-submitted capture targets.
//
// validateTargetUrl():
//   - http/https only, no embedded credentials
//   - explicit ports restricted to SIDECAR_ALLOWED_PORTS (default 80,443,8080,8443)
//   - literal private/loopback/link-local IPs and intranet hostnames blocked
//   - DNS resolved up-front; if ANY address is private the target is rejected
//     (covers public names pointing at private addresses at validation time;
//     a redirect during navigation to a *new hostname* is filtered for
//     literal-private hosts via isBlockedLiteralUrl on captured streams —
//     full DNS pinning/redirect revalidation in Chromium is a known residual
//     documented in the audit report).
const dns = require('dns').promises;
const net = require('net');

function blocked(message) {
  const e = new Error(message);
  e.status = 400;
  e.code = 'EBADURL';
  return e;
}

function isPrivateIp(ip) {
  const h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([a, b].some((n) => n > 255)) return true;
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0)
      || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (h === '::1' || h === '::') return true;
  const firstHextet = parseInt(h.split(':')[0] || '0', 16);
  if (firstHextet >= 0xfe80 && firstHextet <= 0xfebf) return true; // fe80::/10 link-local
  if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  const mapped = h.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return isPrivateIp(mapped[1]);
  return false;
}

function isBlockedHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (net.isIP(h)) return isPrivateIp(h);
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')
    || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home')
    || h.endsWith('.corp') || h.endsWith('.intranet')) return true;
  if (!h.includes('.')) return true; // single-label intranet host
  return false;
}

function allowedPorts() {
  const raw = process.env.SIDECAR_ALLOWED_PORTS || '80,443,8080,8443';
  const ports = raw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0 && n <= 65535);
  return ports.length ? ports : [80, 443];
}

function parseTargetUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    throw blocked('url is required and must be a valid http(s) URL');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw blocked('url must use http or https');
  if (u.username || u.password) throw blocked('url must not contain embedded credentials');
  if (!u.hostname) throw blocked('url must contain a host');
  if (isBlockedHostname(u.hostname)) throw blocked('url host is blocked (private/local destination)');
  if (u.port) {
    if (!allowedPorts().includes(Number(u.port))) throw blocked(`url port ${u.port} is not allowed`);
  }
  return u;
}

async function validateTargetUrl(raw) {
  const u = parseTargetUrl(raw);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!net.isIP(host)) {
    let records;
    try {
      records = await dns.lookup(host, { all: true, verbatim: true });
    } catch {
      throw blocked('url host could not be resolved');
    }
    if (!records || !records.length) throw blocked('url host could not be resolved');
    for (const r of records) {
      if (isPrivateIp(r.address)) throw blocked('url host resolves to a private/local address');
    }
  }
  return u.href;
}

// Fast literal check for URLs the browser itself produced (redirects,
// subresources, captured streams): no DNS, blocks private literal hosts.
function isBlockedLiteralUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (!['http:', 'https:'].includes(u.protocol)) return true;
    if (u.username || u.password) return true;
    return isBlockedHostname(u.hostname);
  } catch {
    return true;
  }
}

module.exports = { isPrivateIp, isBlockedHostname, parseTargetUrl, validateTargetUrl, isBlockedLiteralUrl };
