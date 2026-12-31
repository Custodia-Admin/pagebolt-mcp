// One act_on_page call puts at most one complete POST on the wire, whatever the
// server, a proxy or a redirect answers. Counted where it matters: complete
// request bodies received by two real loopback servers, not calls to fetch.
// (fetch itself repeats a request after HTTP 421 and follows 307/308.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnServer } from './helpers/stdio-client.mjs';

const ARGS = { url: 'https://example.com', goal: 'Find pricing' };
const OK = { status: 'succeeded', goal: ARGS.goal, steps_taken: 1, summary: 'Done.' };
const UNKNOWN = 'This run may have started and may be charged. Do not call act_on_page again automatically. Check the target and billing, then ask the user before starting another run.';

const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
const redirect = (status, where, always) => (_req, res, n, other) => {
  if (n > 0 && !always) return json(res, 200, OK);
  res.writeHead(status, { location: where === 'other' ? `${other}/api/v1/act` : '/api/v1/act' });
  res.end();
};
const first = (status, then) => (_req, res, n) => (n === 0 ? json(res, status, { error: 'first' }) : json(res, then, then === 200 ? OK : { error: 'gateway timeout' }));

// [name, answer(req, res, request number, other origin), { onHeaders, bodies }]
const CASES = [
  ['421, then 200', first(421, 200)],
  ['421, then 504', first(421, 504)],
  ['421 every time', first(421, 421)],
  ...[301, 302, 303, 307, 308].flatMap((s) => [
    [`${s} to the same host`, redirect(s, 'same')],
    [`${s} to another host`, redirect(s, 'other')],
  ]),
  ['307 in a loop', redirect(307, 'same', true)],
  ['308 in a loop', redirect(308, 'same', true)],
  ['401 with a challenge', (_req, res) => json(res, 401, { error: 'who?', code: 'x' }, { 'www-authenticate': 'Basic realm=x' })],
  ['407', (_req, res) => json(res, 407, { error: 'proxy' }, { 'proxy-authenticate': 'Basic realm=x' })],
  ['408', (_req, res) => json(res, 408, { error: 'timeout' }, { connection: 'close' })],
  ['425', (_req, res) => json(res, 425, { error: 'early' })],
  ['503 with Retry-After', (_req, res) => json(res, 503, { error: 'busy' }, { 'retry-after': '1' })],
  ['dropped at the request headers', (req) => req.socket.destroy(), { onHeaders: true, bodies: 0 }],
  ['dropped after the request', (req) => req.socket.destroy()],
  ['reset after the request', (req) => req.socket.resetAndDestroy()],
  ['dropped inside the answer', (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"status":'); setTimeout(() => res.destroy(), 20); }],
];

/** Two servers (127.0.0.1 and 127.0.0.2) that record every request and answer with `api.answer`. */
async function twoHosts(fn) {
  const api = { answer: null, onHeaders: false, seen: [] };
  const sockets = new Set();
  const origins = [];
  const servers = [];
  for (const host of ['127.0.0.1', '127.0.0.2']) {
    const server = createServer((req, res) => {
      const entry = { host, method: req.method, complete: false, body: '' };
      const n = api.seen.push(entry) - 1;
      if (api.onHeaders) return api.answer(req, res, n);
      req.on('error', () => {});
      req.on('data', (d) => { entry.body += d; });
      req.on('end', () => { entry.complete = true; api.answer(req, res, n, origins[1]); });
    });
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); });
    await new Promise((resolve) => server.listen(0, host, resolve));
    servers.push(server);
    origins.push(`http://${host}:${server.address().port}`);
  }
  try {
    await fn(api, origins[0]);
  } finally {
    for (const s of sockets) s.destroy();
    for (const s of servers) await new Promise((resolve) => s.close(resolve));
  }
}

/** Each mode: `fn(call)` where call(args) returns the tool result. */
const MODES = {
  'stdio process': async (origin, fn) => {
    const srv = spawnServer({ env: { PAGEBOLT_API_KEY: 'k', PAGEBOLT_BASE_URL: origin } });
    try {
      await srv.initialize();
      await fn(async (args) => (await srv.request('tools/call', { name: 'act_on_page', arguments: args }, { timeoutMs: 15_000 })).result);
    } finally { await srv.close(); }
  },
};
const { createPageboltServer } = await import('../src/server.mjs').catch(() => ({}));
if (createPageboltServer) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const hosted = (fetch) => async (origin, fn) => {
    const server = createPageboltServer({ apiKey: 'k', baseUrl: origin, mode: 'hosted', fetch });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try { await fn((args) => client.callTool({ name: 'act_on_page', arguments: args })); } finally { await client.close(); await server.close(); }
  };
  MODES.hosted = hosted(undefined);
  // The sidecar (pagebolt mcp-hosted/src/upstream.mjs) hands over its own fetch: same init, headers rebuilt.
  MODES['hosted, through the sidecar fetch'] = hosted((url, init) => fetch(String(url), { ...init, headers: new Headers(init.headers), redirect: 'manual', signal: AbortSignal.any ? AbortSignal.any([init.signal]) : init.signal }));
}

for (const [mode, open] of Object.entries(MODES)) {
  test(`${mode}: at most one complete Act POST per call`, { timeout: 120_000 }, async (t) => {
    await twoHosts(async (api, origin) => open(origin, async (call) => {
      for (const [name, answer, { onHeaders = false, bodies = 1 } = {}] of CASES) {
        await t.test(name, async () => {
          Object.assign(api, { answer, onHeaders, seen: [] });
          const r = await call(ARGS);
          const seen = api.seen.map((e) => `${e.method} ${e.host}`);
          assert.deepEqual(seen, ['POST 127.0.0.1'], 'requests on the wire');
          assert.equal(api.seen.filter((e) => e.complete).length, bodies, 'complete bodies');
          if (bodies) assert.deepEqual(JSON.parse(api.seen[0].body), ARGS);
          assert.equal(r.isError, true, JSON.stringify(r));
          assert.equal(r.content.at(-1).text, UNKNOWN);
          assert.equal(r.content.length, 2);
          if (/^30\d /.test(name)) assert.match(r.content[0].text, /^Act error: PageBolt API error \(30\d\): the API answered with a redirect, which act_on_page never follows/);
        });
      }
      await t.test('cut inside a large upload', async () => {
        Object.assign(api, { answer: (req) => req.once('data', () => req.socket.destroy()), onHeaders: true, seen: [] });
        const r = await call({ ...ARGS, goal: 'x'.repeat(900_000) });
        assert.deepEqual(api.seen.map((e) => e.method), ['POST']);
        assert.equal(r.content.at(-1).text, UNKNOWN);
      });
      await t.test('a kept connection dropped on the next call, then a new call succeeds', async () => {
        const good = { answer: (_req, res) => json(res, 200, OK), onHeaders: false };
        for (const step of [good, good, { answer: (req) => req.socket.destroy(), onHeaders: false }, good]) {
          Object.assign(api, step, { seen: [] });
          const r = await call(ARGS);
          assert.deepEqual(api.seen.map((e) => `${e.method} ${e.complete}`), ['POST true']);
          assert.equal(!r.isError, step === good, JSON.stringify(r));
        }
      });
    }));
  });
}
