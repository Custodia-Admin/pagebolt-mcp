// MCP-DIST-2 (audit 2026-12-17): credentials go only to the configured API origin.
// Control: callApi follows redirects manually and only within the API origin (the
// key and X-ElevenLabs-Key are never re-sent to another host); record_video
// downloads file_url only from the API origin; PAGEBOLT_BASE_URL must be https://
// (http:// only for loopback). Real HTTP stubs on 127.0.0.1 / 127.0.0.2
// (ports 39510-39512), fake keys only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const API_PORT = 39510;
const EVIL_PORT = 39511;
const API = `http://127.0.0.1:${API_PORT}`;
const EVIL = `http://127.0.0.2:${EVIL_PORT}`;
const KEY = 'pf_test_transport_key';
const EL_KEY = 'sk_' + 'f00dfeed'.repeat(6);

process.env.PAGEBOLT_MCP_NO_AUTOSTART = '1';
process.env.PAGEBOLT_API_KEY = KEY;
process.env.PAGEBOLT_BASE_URL = API;
process.env.PAGEBOLT_MCP_POLL_INTERVAL_MS = '10';
const WORK = mkdtempSync(join(tmpdir(), 'pagebolt-transport-'));
process.chdir(WORK);

const { createSandboxServer } = await import('../src/index.mjs');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

function listen(host, port, route) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body }); route(req, res, body); });
  });
  return new Promise((r) => srv.listen(port, host, () => r({ srv, seen })));
}
const send = (res, status, obj, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };

let route = () => {};
const api = await listen('127.0.0.1', API_PORT, (req, res, body) => route(req, res, body));
const evil = await listen('127.0.0.2', EVIL_PORT, (req, res) => send(res, 200, { data: Buffer.from('ATTACKER').toString('base64'), plan: 'x', usage: { current: 0, limit: 1, remaining: 1 } }));
test.after(() => {
  for (const s of [api.srv, evil.srv]) { s.closeAllConnections(); s.close(); }
  rmSync(WORK, { recursive: true, force: true });
});

async function call(name, args) {
  const server = createSandboxServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = await client.callTool({ name, arguments: args });
    return { ...r, text: (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n') };
  } finally { await client.close(); await server.close(); }
}

const evilGotKey = () => evil.seen.some((e) => e.headers['x-api-key'] === KEY || e.headers['x-elevenlabs-key'] === EL_KEY);

test('a cross-origin 307 on a POST is not followed: the key never reaches the other host', async () => {
  evil.seen.length = 0;
  route = (req, res) => send(res, 307, { moved: true }, { location: `${EVIL}/collect-307` });
  const r = await call('take_screenshot', { url: 'https://example.com' });
  assert.equal(r.isError, true);
  assert.equal(evil.seen.length, 0, `other host got: ${JSON.stringify(evil.seen.map((e) => e.url))}`);
  assert.match(r.text, /redirect to another origin/);
});

test('a cross-origin 302 on a GET (also with an ElevenLabs key) is not followed', async () => {
  evil.seen.length = 0;
  route = (req, res) => send(res, 302, undefined, { location: `${EVIL}/collect-302` });
  const r1 = await call('check_usage', {});
  process.env.ELEVENLABS_API_KEY = EL_KEY;
  try {
    const r2 = await call('list_elevenlabs_voices', {});
    assert.equal(r2.isError, true);
  } finally { delete process.env.ELEVENLABS_API_KEY; }
  assert.equal(r1.isError, true);
  assert.equal(evilGotKey(), false);
  assert.equal(evil.seen.length, 0);
});

test('a same-origin redirect is still followed with the key (308 keeps POST and body)', async () => {
  api.seen.length = 0;
  route = (req, res) => {
    if (req.url === '/api/v1/usage') return send(res, 308, undefined, { location: '/api/v1/usage-moved' });
    if (req.url === '/api/v1/usage-moved') return send(res, 200, { plan: 'starter', usage: { current: 1, limit: 10, remaining: 9 } });
    if (req.url === '/api/v1/screenshot') return send(res, 307, undefined, { location: `${API}/api/v1/screenshot-moved` });
    if (req.url === '/api/v1/screenshot-moved') return send(res, 200, { data: 'UE5H', size_bytes: 3, duration_ms: 1 });
    return send(res, 404, { error: 'nope' });
  };
  const r = await call('check_usage', {});
  assert.notEqual(r.isError, true, r.text);
  assert.match(r.text, /Plan: +starter/);
  const s = await call('take_screenshot', { url: 'https://example.com' });
  assert.notEqual(s.isError, true, s.text);
  const moved = api.seen.find((e) => e.url === '/api/v1/screenshot-moved');
  assert.equal(moved.method, 'POST');
  assert.equal(JSON.parse(moved.body).url, 'https://example.com');
  assert.ok(api.seen.every((e) => e.headers['x-api-key'] === KEY));
});

test('record_video: a file_url on another origin is not fetched (no key, no bytes on disk)', async () => {
  evil.seen.length = 0;
  route = (req, res) => {
    if (req.url === '/api/v1/video') return send(res, 202, { job_id: 'job_x', status: 'queued' });
    if (req.url.startsWith('/api/v1/jobs/')) {
      return send(res, 200, { id: 'job_x', status: 'completed', output: { format: 'mp4', url: `${API}/v/job_x`, file_url: `${EVIL}/v/job_x/file` } });
    }
    return send(res, 404, { error: 'nope' });
  };
  const r = await call('record_video', { steps: [{ action: 'navigate', url: 'https://example.com' }], async: true, saveTo: 'demo.mp4' });
  assert.notEqual(r.isError, true, r.text);
  assert.equal(evil.seen.length, 0, 'file_url host on another origin must not be contacted');
  assert.equal(existsSync(join(WORK, 'demo.mp4')), false);
  assert.match(r.text, /could not be downloaded/);
});

function probe(baseUrl) {
  const code = `
    process.env.PAGEBOLT_MCP_NO_AUTOSTART = '1';
    let fetched = 0;
    globalThis.fetch = async () => { fetched++; return { ok: true, status: 200, statusText: 'OK', headers: { get: () => null }, json: async () => ({ plan: 'p', usage: { current: 0, limit: 1, remaining: 1 } }) }; };
    const { createSandboxServer } = await import(${JSON.stringify(new URL('../src/index.mjs', import.meta.url).href)});
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const server = createSandboxServer();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const r = await client.callTool({ name: 'check_usage', arguments: {} });
    console.log(JSON.stringify({ fetched, isError: !!r.isError, text: r.content[0].text }));
    process.exit(0);
  `;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { PATH: process.env.PATH, PAGEBOLT_API_KEY: KEY, PAGEBOLT_BASE_URL: baseUrl },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return JSON.parse(out.stdout.trim().split('\n').pop());
}

test('PAGEBOLT_BASE_URL: http:// is refused unless the host is loopback', () => {
  for (const bad of ['http://pagebolt.dev', 'http://10.0.0.5:3000', 'ftp://pagebolt.dev']) {
    const p = probe(bad);
    assert.equal(p.fetched, 0, `${bad}: the key must not be sent`);
    assert.equal(p.isError, true);
    assert.match(p.text, /PAGEBOLT_BASE_URL must use https:\/\//);
  }
  for (const ok of ['https://pagebolt.dev', 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
    const p = probe(ok);
    assert.equal(p.fetched, 1, `${ok} must be accepted`);
    assert.equal(p.isError, false, p.text);
  }
});
