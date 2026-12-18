// Stdio-transport regression suite: spawns the real server (node src/index.mjs)
// and talks newline-delimited JSON-RPC to it, against a local stand-in for the
// PageBolt API on 127.0.0.1:39800-39899. The in-memory harness used by the other
// tests bypasses the stdio transport and the SDK's protocol layer quirks
// (omitted `arguments`, request id 0, read-buffer limits), so those are pinned
// here, against behaviour recorded from base commit 31fb519 (SDK 1.26.0).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnServer, startStubApi } from './helpers/stdio-client.mjs';

const golden = JSON.parse(readFileSync(new URL('./fixtures/golden-content.json', import.meta.url), 'utf8'));

/** Spawn the server against `handler` (stub API), initialize, run fn, clean up. */
async function withStdioServer(handler, fn, { env = {} } = {}) {
  const stub = await startStubApi(handler);
  const work = mkdtempSync(join(tmpdir(), 'pagebolt-stdio-'));
  const srv = spawnServer({
    cwd: work,
    env: { PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: stub.url, ELEVENLABS_API_KEY: '', ...env },
  });
  try {
    await srv.initialize();
    await fn(srv, stub, work);
  } finally {
    await srv.close();
    await stub.close();
    rmSync(work, { recursive: true, force: true });
  }
}

const okJson = (body) => (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

test('stdio: tools/call with `arguments` omitted returns the base (SDK 1.26) validation error and sends no HTTP request', async () => {
  const expected = golden['omitted arguments (every tool)'];
  assert.ok(expected, 'fixture must contain the omitted-arguments scenario recorded from 31fb519');
  await withStdioServer(okJson({}), async (srv, stub) => {
    const tools = (await srv.request('tools/list', {})).result.tools.map((t) => t.name).sort();
    assert.equal(tools.length, expected.length);
    for (const [i, name] of tools.entries()) {
      const before = stub.requests.length;
      const r = await srv.request('tools/call', { name });
      assert.ok(r.result, `${name}: expected a tool result, got ${JSON.stringify(r).slice(0, 300)}`);
      assert.deepEqual({ content: r.result.content, isError: r.result.isError === true }, expected[i], `${name}: omitted-arguments result differs from base`);
      assert.deepEqual(stub.requests.slice(before).map((q) => `${q.method} ${q.url}`), [], `${name}: no HTTP request may be sent`);
    }
    // Explicit {} is still a valid call, exactly as on base (list_jobs hits the API).
    const before = stub.requests.length;
    const r = await srv.request('tools/call', { name: 'list_jobs', arguments: {} });
    assert.notEqual(r.result.isError, true);
    assert.deepEqual(stub.requests.slice(before).map((q) => `${q.method} ${q.url}`), ['GET /api/v1/jobs']);
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, timeoutMs = 5000) => {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(10);
  }
};

/** Stub that sends the headers and the first half of a JSON body, then waits for `gate`. */
function stalledBody(body, gate) {
  return (req, res) => {
    const json = JSON.stringify(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write(json.slice(0, 10));
    gate.then(() => res.end(json.slice(10)));
  };
}

// Every valid JSON-RPC id, including the falsy ones (0 and '') that the SDK's
// own cancel handler ignores.
for (const [label, args, file, id] of [
  ['generate_pdf', { name: 'generate_pdf', arguments: { url: 'https://example.com', saveTo: 'out.pdf' } }, 'out.pdf', 7],
  ['generate_pdf (request id "")', { name: 'generate_pdf', arguments: { url: 'https://example.com' } }, 'output.pdf', ''],
  ['generate_pdf (request id 0)', { name: 'generate_pdf', arguments: { url: 'https://example.com' } }, 'output.pdf', 0],
  ['record_video (sync, saveTo)', { name: 'record_video', arguments: { steps: [{ action: 'navigate', url: 'https://example.com' }], saveTo: 'rec.mp4' } }, 'rec.mp4', 7],
]) {
  test(`stdio: cancelling ${label} while the HTTP body is still arriving writes no file and sends nothing more`, async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const payload = { data: Buffer.from('%PDF-1.4 fake').toString('base64'), format: 'mp4', size_bytes: 13, duration_ms: 5 };
    await withStdioServer(stalledBody(payload, gate), async (srv, stub, work) => {
      await srv.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { ...args, _meta: { progressToken: 'p7' } } });
      await until(() => stub.requests.length === 1);
      await sleep(100); // headers and half the body are in
      await srv.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'user pressed stop' } });
      await sleep(200); // let the server read the cancel before the body completes (CPU-loaded runs)
      const seen = srv.messages.length;
      release();
      await sleep(400); // the body finishes after the cancel; several heartbeat intervals
      assert.equal(existsSync(join(work, file)), false, `${file} must not be written after cancellation`);
      assert.deepEqual(srv.messages.slice(seen), [], 'no response or progress after cancellation');
      assert.equal(stub.requests.length, 1);
      assert.ok((await srv.request('ping', {})).result, 'server still answers');
    }, { env: { PAGEBOLT_MCP_PROGRESS_INTERVAL_MS: '50' } });
  });
}

test('stdio: a slow HTTP body is read to the end, as on base (the request deadline ends at the response headers)', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  await withStdioServer(stalledBody({ plan: 'starter', usage: { current: 1, limit: 2, remaining: 1 } }, gate), async (srv, stub) => {
    const pending = srv.request('tools/call', { name: 'check_usage', arguments: {} }, { timeoutMs: 8000 });
    await sleep(900); // three request deadlines: base never applied it to the body
    release();
    const r = await pending;
    assert.notEqual(r.result.isError, true, JSON.stringify(r.result.content));
    assert.equal(stub.requests.length, 1);
  }, { env: { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '300' } });
});

// ── Large stdio messages ─────────────────────────────────────────────────
// Base 31fb519 (SDK 1.26) read stdio messages of any size; SDK >= 1.27 closes
// the transport above 10 MiB. This server's transport reads messages of any
// size, like base: no limit and no -32600 refusal (an earlier 31 MiB limit
// refused valid calls that base served, e.g. an og-image call with extra _meta
// and an export_sequence that never contacts the API).
const MiB = 1024 * 1024;
const BASE_DIR = process.env.PAGEBOLT_DIFF_BASE || '';
const BASE_ENTRY = BASE_DIR ? join(BASE_DIR, 'src/index.mjs') : null;

/** Escape EVERY character of `s` as \\uXXXX (worst-case expansion: 6 bytes per ASCII byte). */
function escapeAll(s) {
  const parts = new Array(s.length);
  for (let i = 0; i < s.length; i++) parts[i] = `\\u${s.charCodeAt(i).toString(16).padStart(4, '0')}`;
  return parts.join('');
}

/**
 * A create_og_image call line with `id` LAST (the SDK client's key order) and
 * nested "id" keys before it; `escape` sends the html fully \\u-escaped, `meta`
 * pads params._meta.
 */
function ogCallLine({ id, html, escape = false, meta = '' }) {
  const h = escape ? `"${escapeAll(html)}"` : JSON.stringify(html);
  return `{"method":"tools/call","params":{"name":"create_og_image","_meta":{"id":"nested","pad":${JSON.stringify(meta)}},"arguments":{"html":${h}}},"jsonrpc":"2.0","id":${JSON.stringify(id)}}`;
}

const ogStub = (req, res, body) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data: Buffer.from(`og:${body.length}`).toString('base64'), size_bytes: body.length, duration_ms: 1 }));
};

const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);

/** Send one raw line to `entry`; returns the forwarded requests, a digest of the answer, and whether ping still works. */
async function bigCall(entry, line, id) {
  const stub = await startStubApi(ogStub);
  const work = mkdtempSync(join(tmpdir(), 'pagebolt-big-'));
  const srv = spawnServer({ entry, cwd: work, env: { PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: stub.url, ELEVENLABS_API_KEY: '' } });
  try {
    await srv.initialize();
    srv.send(line); // not awaited: a server that stopped reading never drains the pipe
    const r = await srv.waitFor((m) => m.id === id, 120_000, `response to the ${line.length}-byte request`);
    const ping = await srv.request('ping', {}, { timeoutMs: 30_000 });
    const answer = r.result ? { content: r.result.content, isError: r.result.isError === true } : r;
    return {
      requests: stub.requests.map((q) => `${q.method} ${q.url} ${q.bytes}`),
      kind: r.result ? 'result' : 'error',
      isError: !!(r.result && r.result.isError),
      answer: digest(answer),
      head: JSON.stringify(answer).slice(0, 200),
      ping: !!ping.result,
    };
  } finally {
    srv.messages.length = 0;
    await srv.close();
    await stub.close();
    rmSync(work, { recursive: true, force: true });
  }
}

const BIG = [
  {
    label: 'create_og_image, 5 MiB html every character \\u-escaped plus _meta: above the old 31 MiB limit (reviewer round 3)',
    line: () => ogCallLine({ id: 61, html: 'a'.repeat(5 * MiB - 64), escape: true, meta: 'm'.repeat(1_100_000) }),
    id: 61,
    min: 31 * MiB + 1,
    requests: 1,
  },
  {
    label: 'export_sequence save:false, 33 MB escaped message (no HTTP request on base)',
    line: () => `{"jsonrpc":"2.0","id":62,"method":"tools/call","params":{"name":"export_sequence","arguments":{"name":"S","save":false,"steps":[{"action":"navigate","url":"https://example.com","note":"${escapeAll('n'.repeat(5_500_000))}"}]}}}`,
    id: 62,
    min: 33_000_000,
    requests: 0,
  },
  {
    label: '64 MiB create_og_image message',
    line: () => ogCallLine({ id: 63, html: 'a'.repeat(64 * MiB) }),
    id: 63,
    min: 64 * MiB,
    requests: 1,
  },
];

for (const c of BIG) {
  test(`stdio: ${c.label} is handled like base, and the next ping is answered`, async () => {
    const line = c.line();
    assert.ok(Buffer.byteLength(line) >= c.min, `message must be large (is ${line.length})`);
    const head = await bigCall(undefined, line, c.id);
    assert.equal(head.kind, 'result', head.head);
    assert.equal(head.isError, false, head.head);
    assert.equal(head.requests.length, c.requests, JSON.stringify(head.requests));
    assert.equal(head.ping, true, 'the next ping is answered');
    if (BASE_ENTRY && existsSync(BASE_ENTRY)) {
      const base = await bigCall(BASE_ENTRY, line, c.id);
      assert.deepEqual({ ...head, head: undefined }, { ...base, head: undefined }, `HEAD differs from base 31fb519: base ${base.head}`);
    }
  });
}

for (const id of [0, '']) {
  test(`stdio: notifications/cancelled for request id ${JSON.stringify(id)} stops the call (no more polls, progress or response)`, async () => {
    let polls = 0;
    await withStdioServer((req, res) => {
      res.writeHead(req.url === '/api/v1/video' ? 202 : 200, { 'content-type': 'application/json' });
      if (req.url === '/api/v1/video') return res.end(JSON.stringify({ job_id: 'job_0', status: 'queued' }));
      polls++;
      return res.end(JSON.stringify({ id: 'job_0', status: 'processing' }));
    }, async (srv) => {
      await srv.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'record_video', arguments: { steps: [{ action: 'navigate', url: 'https://example.com' }] }, _meta: { progressToken: 'p0' } } });
      await until(() => polls >= 1);
      await srv.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'user pressed stop' } });
      await sleep(60); // one in-flight poll may still land
      const pollsAtCancel = polls;
      const seen = srv.messages.length;
      await sleep(400); // twenty poll intervals, eight heartbeat intervals
      assert.equal(polls, pollsAtCancel, `polling must stop after cancelling request ${JSON.stringify(id)}`);
      assert.deepEqual(srv.messages.slice(seen), [], `no progress notification or response after cancelling request ${JSON.stringify(id)}`);
      assert.ok(polls <= 2, `expected at most 2 polls, got ${polls}`);
      assert.ok((await srv.request('ping', {})).result);
    }, { env: { PAGEBOLT_MCP_POLL_INTERVAL_MS: '20', PAGEBOLT_MCP_PROGRESS_INTERVAL_MS: '50' } });
  });
}
