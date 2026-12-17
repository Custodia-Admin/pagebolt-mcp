// Stdio-transport regression suite: spawns the real server (node src/index.mjs)
// and talks newline-delimited JSON-RPC to it, against a local stand-in for the
// PageBolt API on 127.0.0.1:39800-39899. The in-memory harness used by the other
// tests bypasses the stdio transport and the SDK's protocol layer quirks
// (omitted `arguments`, request id 0, read-buffer limits), so those are pinned
// here, against behaviour recorded from base commit 31fb519 (SDK 1.26.0).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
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

test('stdio: the request deadline covers a stalled HTTP body (MCP-DIST-6)', async () => {
  const never = new Promise(() => {});
  await withStdioServer(stalledBody({ plan: 'starter', usage: { current: 1, limit: 2, remaining: 1 } }, never), async (srv, stub) => {
    const started = Date.now();
    const r = await srv.request('tools/call', { name: 'check_usage', arguments: {} }, { timeoutMs: 5000 });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /request timed out after 0\.3s/);
    assert.ok(Date.now() - started < 3000);
    assert.equal(stub.requests.length, 1);
  }, { env: { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '300' } });
});

// ── Large stdio messages ─────────────────────────────────────────────────
// Base 31fb519 (SDK 1.26) read stdio messages of any size; SDK 1.32 closes the
// transport above 10 MiB. The largest JSON body the PageBolt API accepts on a
// route this server calls is 5 MiB (express.json limit on /api/v1/og-image;
// the other tool routes take 2 MiB). A client may send every character as a
// JSON \uXXXX escape: 6 bytes per byte. So every request the API could accept
// fits in 6 x 5 MiB + 1 MiB of envelope = 31 MiB, and must be handled.
const MiB = 1024 * 1024;

/** Escape EVERY character of `s` as \uXXXX (worst-case expansion: 6 bytes per ASCII byte). */
function escapeAll(s) {
  const parts = new Array(s.length);
  for (let i = 0; i < s.length; i++) parts[i] = `\\u${s.charCodeAt(i).toString(16).padStart(4, '0')}`;
  return parts.join('');
}

/**
 * A create_og_image call line with `id` LAST (the SDK client's key order) and
 * nested "id" keys before it. `idKey` / `idRaw` allow an escaped key or an
 * unusable id; `escape` sends the html fully \u-escaped.
 */
function ogCallLine({ id, html, escape = false, idKey = '"id"', idRaw }) {
  const h = escape ? `"${escapeAll(html)}"` : JSON.stringify(html);
  const idPart = idRaw !== undefined ? idRaw : JSON.stringify(id);
  return `{"method":"tools/call","params":{"name":"create_og_image","_meta":{"id":"nested"},"arguments":{"html":${h}}},"jsonrpc":"2.0",${idKey}:${idPart}}`;
}

const ogStub = (req, res, body) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data: Buffer.from(`og:${body.length}`).toString('base64'), size_bytes: body.length, duration_ms: 1 }));
};

for (const [label, htmlBytes, id] of [
  ['18.9 MB message (reviewer case: 3,145,700-char og-image html, every character \\u-escaped)', 3_145_700, 41],
  ['30.9 MiB message (5 MiB og-image body, the API maximum, every character \\u-escaped)', 5 * MiB - 64, 42],
]) {
  test(`stdio: a ${label} is handled like base, and the server keeps answering`, async () => {
    const line = ogCallLine({ id, html: 'a'.repeat(htmlBytes), escape: true });
    assert.ok(line.length > 18 * 1000 * 1000, `message must be large (is ${line.length})`);
    await withStdioServer(ogStub, async (srv, stub) => {
      srv.send(line); // not awaited: a server that stopped reading never drains the pipe
      const r = await srv.waitFor((m) => m.id === id, 30_000, `response to the ${line.length}-byte request`);
      assert.ok(r.result, JSON.stringify(r).slice(0, 300));
      assert.notEqual(r.result.isError, true, r.result.content && r.result.content[0].text);
      assert.equal(stub.requests.length, 1);
      assert.ok(stub.requests[0].bytes <= 5 * MiB, `forwarded body ${stub.requests[0].bytes} B fits the API's 5 MiB og-image limit`);
      assert.ok((await srv.request('ping', {}, { timeoutMs: 5000 })).result, 'server still answers ping');
    });
  });
}

test('stdio: messages above the limit always get a JSON-RPC error (their id, or null); the server stays alive and sends no HTTP request', async () => {
  const big = 'x'.repeat(32 * MiB);
  const longId = 'L'.repeat(512);
  await withStdioServer(okJson({}), async (srv, stub) => {
    const cases = [
      { line: ogCallLine({ id: 'big-1', html: big }), id: 'big-1' },
      { line: ogCallLine({ id: longId, html: big }), id: longId },
      { line: ogCallLine({ id: 57, html: big, idKey: '"\\u0069d"' }), id: 57 },
      { line: ogCallLine({ html: big, idRaw: '{"not":"an id"}' }), id: null },
    ];
    for (const c of cases) {
      const seen = srv.messages.length;
      srv.send(c.line); // not awaited: a server that stopped reading never drains the pipe
      const r = await srv.waitFor((m) => srv.messages.indexOf(m) >= seen && 'error' in m && m.id === c.id, 30_000, `error response with id ${JSON.stringify(c.id).slice(0, 20)}`);
      assert.equal(r.error.code, -32600, JSON.stringify(r).slice(0, 300));
      assert.match(r.error.message, /too large/i);
      assert.ok((await srv.request('ping', {}, { timeoutMs: 5000 })).result, 'server still answers ping');
    }
    // An oversized notification is dropped (JSON-RPC never answers one), then traffic continues.
    const seen = srv.messages.length;
    srv.send(`{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":1,"progress":1,"message":"${big}"}}`);
    assert.ok((await srv.request('ping', {}, { timeoutMs: 30_000 })).result, 'server still answers ping');
    assert.deepEqual(srv.messages.slice(seen).filter((m) => 'error' in m), []);
    const ok = await srv.request('tools/call', { name: 'list_jobs', arguments: {} });
    assert.notEqual(ok.result.isError, true);
    assert.deepEqual(stub.requests.map((q) => `${q.method} ${q.url}`), ['GET /api/v1/jobs']);
    assert.equal(srv.exited(), null);
  });
});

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
