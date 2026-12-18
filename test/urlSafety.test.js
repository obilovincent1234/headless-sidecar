const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseTargetUrl, validateTargetUrl, isBlockedLiteralUrl, isPrivateIp } = require('../utils/urlSafety');

test('private / loopback / link-local literal IPs are blocked', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.0.9', '169.254.169.254', '0.0.0.0', '100.64.1.1']) {
    assert.equal(isPrivateIp(ip), true, ip);
    assert.throws(() => parseTargetUrl(`http://${ip}/`), /blocked/);
    await assert.rejects(() => validateTargetUrl(`http://${ip}/latest/meta-data`), /blocked/);
  }
  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('fe80::1'), true);
  assert.equal(isPrivateIp('fd00::1'), true);
});

test('intranet hostnames, credentials, bad schemes and ports are rejected', () => {
  for (const bad of [
    'http://localhost/admin',
    'http://router.local/',
    'http://nas.internal/',
    'http://service/',
    'ftp://example.com/file',
    'http://user:pass@example.com/',
    'https://example.com:22/',
    'https://example.com:2379/',
    'not-a-url',
    '',
  ]) {
    assert.throws(() => parseTargetUrl(bad), undefined, bad);
  }
});

test('public https URL on an allowed port parses', () => {
  const u = parseTargetUrl('https://example.com:443/watch?v=1');
  assert.equal(u.hostname, 'example.com');
  assert.equal(parseTargetUrl('https://example.com/watch').port, '');
});

test('isBlockedLiteralUrl flags private literals for captured streams', () => {
  assert.equal(isBlockedLiteralUrl('https://127.0.0.1/hls/index.m3u8'), true);
  assert.equal(isBlockedLiteralUrl('https://169.254.169.254/x.m3u8'), true);
  assert.equal(isBlockedLiteralUrl('https://cdn.example.com/hls/index.m3u8'), false);
});
