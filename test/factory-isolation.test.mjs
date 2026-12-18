// P06: side-effect-free factory (pagebolt-mcp/server).
//
// 1. Two servers built with keys A and B in ONE process send only their own
//    key, also when their calls interleave (the key used to be module-global:
//    src/index.mjs read PAGEBOLT_API_KEY once into a module constant and kept a
//    singleton server, so a second key in the same process was impossible).
// 2. Importing pagebolt-mcp/server reads no environment variable, connects no
//    transport, registers no process handlers and keeps nothing alive.
// 3. User agent and server version come from package.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPageboltServer, PKG_VERSION } from 'pagebolt-mcp/server';
import { jsonResponse } from './helpers/harness.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const ROOT = fileURLToPath(new URL('..', import.meta.url));

async function connect(server) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

const USAGE = { plan: 'starter', usage: { current: 1, limit: 100, remaining: 99 } };

/** A deferred: resolve it to release a parked fetch. */
function gate() {
  let open;
  const p = new Promise((r) => { open = r; });
  return { p, open };
}

for (const via of ['global fetch', 'fetch option']) {
  test(`factory (${via}): servers with keys A and B in one process each send only their own key under interleaved calls`, async () => {
    const seen = [];
    const parked = gate();
    const handler = async (url, init = {}) => {
      const key = init.headers['x-api-key'];
      seen.push({ key, url: String(url) });
      // Server A's first call is held until server B has made its call, so the
      // two calls are in flight at the same time.
      if (key === 'pf_key_A' && seen.filter((s) => s.key === 'pf_key_A').length === 1) await parked.p;
      return jsonResponse(USAGE);
    };
    const prevFetch = globalThis.fetch;
    if (via === 'global fetch') globalThis.fetch = handler;
    const opts = via === 'fetch option' ? { fetch: handler } : {};
    const a = await connect(createPageboltServer({ apiKey: 'pf_key_A', baseUrl: 'https://a.example', ...opts }));
    const b = await connect(createPageboltServer({ apiKey: 'pf_key_B', baseUrl: 'https://b.example', ...opts }));
    try {
      const callA1 = a.client.callTool({ name: 'check_usage', arguments: {} });
      while (seen.length < 1) await new Promise((r) => setImmediate(r));
      const rB1 = await b.client.callTool({ name: 'check_usage', arguments: {} });
      parked.open();
      const rA1 = await callA1;
      const [rA2, rB2] = await Promise.all([
        a.client.callTool({ name: 'list_jobs', arguments: {} }),
        b.client.callTool({ name: 'list_jobs', arguments: {} }),
      ]);
      for (const r of [rA1, rB1, rA2, rB2]) assert.notEqual(r.isError, true, JSON.stringify(r));
      assert.equal(seen.length, 4);
      for (const s of seen) {
        const expected = s.url.startsWith('https://a.example/') ? 'pf_key_A' : 'pf_key_B';
        assert.equal(s.key, expected, `${s.url} carried the other server's key`);
      }
      assert.deepEqual(seen.map((s) => s.key).sort(), ['pf_key_A', 'pf_key_A', 'pf_key_B', 'pf_key_B']);
    } finally {
      globalThis.fetch = prevFetch;
      await a.close();
      await b.close();
    }
  });
}

test('factory: importing pagebolt-mcp/server reads no env, connects nothing, registers no process handlers, keeps nothing alive', () => {
  const probe = `
    const reads = [];
    const realEnv = process.env;
    process.env = new Proxy(realEnv, {
      get(t, k) { if (typeof k === 'string') reads.push(k); return Reflect.get(t, k); },
      has(t, k) { if (typeof k === 'string') reads.push(k); return Reflect.has(t, k); },
      ownKeys(t) { reads.push('<ownKeys>'); return Reflect.ownKeys(t); },
      getOwnPropertyDescriptor(t, k) { if (typeof k === 'string') reads.push(k); return Reflect.getOwnPropertyDescriptor(t, k); },
    });
    const EVENTS = ['exit', 'beforeExit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'uncaughtException', 'unhandledRejection', 'warning', 'message', 'disconnect'];
    const before = EVENTS.map((e) => process.listenerCount(e));
    const handlesBefore = process.getActiveResourcesInfo().length;
    const mod = await import('pagebolt-mcp/server');
    // One more event-loop turn: Node 20 still lists the CloseReq of a file the
    // loader just closed (the SDK import alone shows it); it is gone on the next
    // turn. Anything that stays (timer, socket, stdin) is still counted.
    await new Promise((r) => setImmediate(r));
    const after = EVENTS.map((e) => process.listenerCount(e));
    process.env = realEnv;
    const out = {
      envReads: reads,
      listenersChanged: EVENTS.filter((e, i) => before[i] !== after[i]),
      exports: Object.keys(mod).sort(),
      newHandles: process.getActiveResourcesInfo().length - handlesBefore,
      // Control: the same measurement does see a handle that stays (a timer).
      probeSeesTimer: (() => { const t = setTimeout(() => {}, 60_000); const n = process.getActiveResourcesInfo().length - handlesBefore; clearTimeout(t); return n >= 1; })(),
      stdinListeners: process.stdin.listenerCount('data') + process.stdin.listenerCount('readable'),
    };
    process.stdout.write(JSON.stringify(out));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: ROOT, encoding: 'utf8', timeout: 20_000, input: '' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  // Node's own module loader consults these while it loads ANY module (not
  // this package's code): ignore exactly them, and nothing else.
  const NODE_LOADER = new Set(['WATCH_REPORT_DEPENDENCIES', 'NODE_V8_COVERAGE']);
  assert.deepEqual([...new Set(out.envReads.filter((k) => !NODE_LOADER.has(k)))], [], 'importing pagebolt-mcp/server read environment variables');
  assert.deepEqual(out.listenersChanged, [], 'importing pagebolt-mcp/server registered process handlers');
  assert.equal(out.stdinListeners, 0, 'importing pagebolt-mcp/server started reading stdin');
  assert.ok(out.newHandles <= 0, `importing pagebolt-mcp/server left ${out.newHandles} active handle(s)`);
  assert.equal(out.probeSeesTimer, true, 'the handle probe must detect a handle that stays');
  assert.ok(out.exports.includes('createPageboltServer'));
  // The process exited by itself (status 0 above, within the timeout): no transport, timer or socket was left open.
});

test('factory: user agent and server version come from package.json; userAgent and baseUrl options are honoured', async () => {
  assert.equal(PKG_VERSION, pkg.version);
  const seen = [];
  const fetch = async (url, init) => { seen.push({ url: String(url), ua: init.headers['user-agent'] }); return jsonResponse(USAGE); };
  const d = await connect(createPageboltServer({ apiKey: 'k1', fetch }));
  const c = await connect(createPageboltServer({ apiKey: 'k2', fetch, baseUrl: 'http://api.internal:3000/', userAgent: 'pagebolt-mcp-hosted/9' }));
  try {
    assert.equal(d.client.getServerVersion().version, pkg.version);
    assert.equal(d.client.getServerVersion().name, 'pagebolt');
    await d.client.callTool({ name: 'check_usage', arguments: {} });
    await c.client.callTool({ name: 'check_usage', arguments: {} });
    assert.deepEqual(seen, [
      { url: 'https://pagebolt.dev/api/v1/usage', ua: `pagebolt-mcp/${pkg.version}` },
      { url: 'http://api.internal:3000/api/v1/usage', ua: 'pagebolt-mcp-hosted/9' },
    ]);
  } finally {
    await d.close();
    await c.close();
  }
});

test('factory: the returned server is not connected, and each call builds a new one', () => {
  const s1 = createPageboltServer({ apiKey: 'k' });
  const s2 = createPageboltServer({ apiKey: 'k' });
  assert.notEqual(s1, s2);
  assert.equal(s1.isConnected(), false);
});

test('factory: stdio mode without a key answers with the CLI\'s PAGEBOLT_API_KEY error and sends nothing', async () => {
  let calls = 0;
  const s = await connect(createPageboltServer({ fetch: async () => { calls++; return jsonResponse(USAGE); } }));
  try {
    const r = await s.client.callTool({ name: 'check_usage', arguments: {} });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /PAGEBOLT_API_KEY environment variable is required/);
    assert.equal(calls, 0);
  } finally {
    await s.close();
  }
});

test('factory: bad options are refused', () => {
  assert.throws(() => createPageboltServer({ mode: 'sse' }), TypeError);
  assert.throws(() => createPageboltServer({ apiKey: 42 }), TypeError);
  assert.throws(() => createPageboltServer({ fetch: 'nope' }), TypeError);
  assert.throws(() => createPageboltServer(null), TypeError);
});
