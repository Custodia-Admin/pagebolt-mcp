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

for (const [label, args, file] of [
  ['generate_pdf', { name: 'generate_pdf', arguments: { url: 'https://example.com', saveTo: 'out.pdf' } }, 'out.pdf'],
  ['record_video (sync, saveTo)', { name: 'record_video', arguments: { steps: [{ action: 'navigate', url: 'https://example.com' }], saveTo: 'rec.mp4' } }, 'rec.mp4'],
]) {
  test(`stdio: cancelling ${label} while the HTTP body is still arriving writes no file and sends nothing more`, async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const payload = { data: Buffer.from('%PDF-1.4 fake').toString('base64'), format: 'mp4', size_bytes: 13, duration_ms: 5 };
    await withStdioServer(stalledBody(payload, gate), async (srv, stub, work) => {
      await srv.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { ...args, _meta: { progressToken: 'p7' } } });
      await until(() => stub.requests.length === 1);
      await sleep(100); // headers and half the body are in
      await srv.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'user pressed stop' } });
      await sleep(50);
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
