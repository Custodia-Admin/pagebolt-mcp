// Stdio-transport regression suite: spawns the real server (node src/index.mjs)
// and talks newline-delimited JSON-RPC to it, against a local stand-in for the
// PageBolt API on 127.0.0.1:39800-39899. The in-memory harness used by the other
// tests bypasses the stdio transport and the SDK's protocol layer quirks
// (omitted `arguments`, request id 0, read-buffer limits), so those are pinned
// here, against behaviour recorded from base commit 31fb519 (SDK 1.26.0).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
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
