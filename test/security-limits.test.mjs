// MCP-DIST-4 (audit 2026-12-17): size limits and base64 validation.
// Control: a request body over PageBolt's own express.json limit for the route
// (2 MB; 5 MB on /api/v1/og-image) or an injectJs/injectCss over the 50,000
// characters setupPage() enforces is refused locally (the API would answer 413 /
// an error anyway); a response body over PAGEBOLT_MCP_MAX_RESPONSE_MB (default
// 150) is refused while streaming, before it is buffered whole; a non-base64
// `data` field is never decoded to disk. Real HTTP stub on 127.0.0.1:39520.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 39520;
process.env.PAGEBOLT_MCP_NO_AUTOSTART = '1';
process.env.PAGEBOLT_API_KEY = 'pf_test_limits_key';
process.env.PAGEBOLT_BASE_URL = `http://127.0.0.1:${PORT}`;
const WORK = mkdtempSync(join(tmpdir(), 'pagebolt-limits-'));
process.chdir(WORK);

const { createSandboxServer } = await import('../src/index.mjs');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

const seen = [];
let route = (req, res) => json(res, {});
function json(res, obj, { length = true } = {}) {
  const s = JSON.stringify(obj);
  res.writeHead(200, { 'content-type': 'application/json', ...(length ? { 'content-length': Buffer.byteLength(s) } : {}) });
  if (length) return res.end(s);
  // chunked, no content-length
  const CH = 64 * 1024;
  for (let i = 0; i < s.length; i += CH) res.write(s.slice(i, i + CH));
  res.end();
}
const srv = http.createServer((req, res) => {
  let n = 0;
  req.on('data', (d) => { n += d.length; });
  req.on('end', () => { seen.push({ url: req.url, bytes: n }); route(req, res); });
});
await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));
test.after(() => { srv.closeAllConnections(); srv.close(); rmSync(WORK, { recursive: true, force: true }); });

async function call(name, args) {
  const server = createSandboxServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = await client.callTool({ name, arguments: args });
    return { isError: r.isError === true, text: (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n') };
  } finally { await client.close(); await server.close(); }
}
const MiB = 1024 * 1024;
const shot = { data: 'UE5H', size_bytes: 3, duration_ms: 1 };

test('request bodies over the API route limit are refused before sending; under it they go out unchanged', async () => {
  route = (req, res) => json(res, shot);
  seen.length = 0;
  const big = await call('take_screenshot', { html: 'x'.repeat(2 * MiB) });
  assert.equal(big.isError, true);
  assert.match(big.text, /accepts at most 2 MB/);
  assert.equal(seen.length, 0, 'nothing sent');
  const ok = await call('take_screenshot', { html: 'x'.repeat(2 * MiB - 200) });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(seen.length, 1);
  const og = await call('create_og_image', { html: 'x'.repeat(4 * MiB) });
  assert.equal(og.isError, false, 'og-image allows 5 MB');
  const ogBig = await call('create_og_image', { html: 'x'.repeat(5 * MiB) });
  assert.equal(ogBig.isError, true);
  assert.equal(seen.length, 2);
});

test('injectJs / injectCss over 50,000 characters are refused locally (screenshot, inspect, diff)', async () => {
  route = (req, res) => json(res, req.url === '/api/v1/diff' ? { diff_image: 'UE5H', changed_pct: 0, changed_pixels: 0, total_pixels: 1, duration_ms: 1 } : shot);
  seen.length = 0;
  for (const [tool, base] of [['take_screenshot', { url: 'https://example.com' }], ['inspect_page', { url: 'https://example.com' }], ['visual_diff', { url_a: 'https://a.test', url_b: 'https://b.test' }]]) {
    for (const field of ['injectJs', 'injectCss']) {
      const r = await call(tool, { ...base, [field]: 'x'.repeat(50_001) });
      assert.equal(r.isError, true, `${tool} ${field}`);
      assert.match(r.text, new RegExp(`${field} is longer than 50000 characters`));
    }
    const ok = await call(tool, { ...base, injectJs: 'x'.repeat(50_000) });
    assert.equal(ok.isError, false, `${tool}: 50,000 is allowed: ${ok.text}`);
  }
  assert.equal(seen.length, 3);
});

test('a response larger than PAGEBOLT_MCP_MAX_RESPONSE_MB is refused (with and without Content-Length)', async () => {
  process.env.PAGEBOLT_MCP_MAX_RESPONSE_MB = '1';
  try {
    const usage = (pad) => ({ plan: 'free', usage: { current: 1, limit: 10, remaining: 9 }, pad: 'y'.repeat(pad) });
    route = (req, res) => json(res, usage(2 * MiB));
    const a = await call('check_usage', {});
    assert.equal(a.isError, true);
    assert.match(a.text, /response is larger than 1 MB/);
    route = (req, res) => json(res, usage(2 * MiB), { length: false });
    const b = await call('check_usage', {});
    assert.equal(b.isError, true);
    assert.match(b.text, /response is larger than 1 MB/);
    route = (req, res) => json(res, usage(MiB / 2), { length: false });
    const c = await call('check_usage', {});
    assert.equal(c.isError, false, c.text);
    assert.match(c.text, /Plan: +free/);
  } finally { delete process.env.PAGEBOLT_MCP_MAX_RESPONSE_MB; }
});

test('non-base64 data from the API is not written to disk', async () => {
  route = (req, res) => json(res, req.url === '/api/v1/pdf'
    ? { data: '%%% not base64 at all !!!', size_bytes: 1, duration_ms: 1 }
    : { data: 'bad*data', format: 'mp4', size_bytes: 1, duration_ms: 1 });
  // The SDK client itself rejects a result whose blob is not base64; the server
  // must not have written the bytes to disk either way.
  const settle = (p) => p.then(() => 'returned', (e) => `client rejected: ${String(e.message).slice(0, 60)}`);
  await settle(call('generate_pdf', { html: '<p>x</p>', saveTo: 'garbage.pdf' }));
  assert.equal(existsSync(join(WORK, 'garbage.pdf')), false);
  await settle(call('record_video', { async: false, steps: [{ action: 'navigate', url: 'https://example.com' }], saveTo: 'garbage.mp4' }));
  assert.equal(existsSync(join(WORK, 'garbage.mp4')), false);
  route = (req, res) => json(res, { data: Buffer.from('%PDF-1.4 ok').toString('base64'), size_bytes: 11, duration_ms: 1 });
  const ok = await call('generate_pdf', { html: '<p>x</p>', saveTo: 'fine.pdf' });
  assert.match(ok.text, /File: .*fine\.pdf/);
});
