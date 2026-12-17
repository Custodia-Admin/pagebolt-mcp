// Real-stdio lifecycle regressions: responses the server stops reading are
// disposed (their connection closed), so nothing keeps running after a cancel
// or a deadline, and the process exits after stdin EOF.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { withStdioServer, sleep, until } from './helpers/stdio-client.mjs';

/** Stub: every request gets a 503 whose JSON body never finishes. */
const stalled503 = (req, res) => {
  res.writeHead(503, { 'content-type': 'application/json' });
  res.write('{"error":"bu');
};

const exitsAfterEof = async (srv, ms) => {
  srv.child.stdin.end();
  await until(() => srv.exited() !== null, ms).catch(() => {});
  return srv.exited();
};

test('stdio: cancelling while a 503 body is stalled closes that response, and the process exits after stdin EOF', async () => {
  await withStdioServer(stalled503, async (srv, stub) => {
    srv.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'check_usage', arguments: {} } });
    await until(() => stub.requests.length === 1);
    await sleep(100); // the 503 headers are in; the call waits to retry
    srv.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9, reason: 'stop' } });
    await until(() => stub.requests[0].closed, 1500).catch(() => {});
    assert.equal(stub.requests[0].closed, true, 'the unread 503 response must be closed after the cancel');
    await sleep(1500); // past the retry delay
    assert.equal(stub.requests.length, 1, 'no retry after the cancel');
    assert.ok(await exitsAfterEof(srv, 3000), 'process exits after stdin EOF');
  });
});

test('stdio: after the deadline every stalled 503 response is closed, and the process exits after stdin EOF', async () => {
  await withStdioServer(stalled503, async (srv, stub) => {
    const r = await srv.request('tools/call', { name: 'check_usage', arguments: {} }, { timeoutMs: 8000 });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /timed out after 0\.3s/);
    assert.equal(stub.requests.length, 2, 'one retry, as on base');
    await sleep(200);
    assert.deepEqual(stub.requests.map((q) => q.closed), [true, true], 'no response is left connected');
    assert.ok(await exitsAfterEof(srv, 3000), 'process exits after stdin EOF');
  }, { env: { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '300' } });
});

test('stdio: stdin EOF stops active polling (no further request, no file) and the process exits', async () => {
  let polls = 0;
  await withStdioServer((req, res) => {
    res.writeHead(req.url === '/api/v1/video' ? 202 : 200, { 'content-type': 'application/json' });
    if (req.url === '/api/v1/video') return res.end(JSON.stringify({ job_id: 'job_e', status: 'queued' }));
    polls++;
    return res.end(JSON.stringify({ id: 'job_e', status: 'processing' }));
  }, async (srv, stub, work) => {
    srv.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'record_video', arguments: { steps: [{ action: 'navigate', url: 'https://example.com' }], async: true, saveTo: 'v.mp4' } } });
    await until(() => polls >= 1);
    srv.child.stdin.end();
    await until(() => srv.exited() !== null, 3000).catch(() => {});
    const at = polls;
    await sleep(300);
    assert.ok(srv.exited(), 'process exits after stdin EOF while polling');
    assert.equal(polls, at, 'no poll after the process exited');
    assert.ok(polls <= 3, `polling stopped promptly (got ${polls} polls)`);
    assert.deepEqual(readdirSync(work), []);
  }, { env: { PAGEBOLT_MCP_POLL_INTERVAL_MS: '20' } });
});

test('stdio: a closed stdout (EPIPE) does not crash the server', async () => {
  await withStdioServer(async (req, res) => {
    await sleep(200);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ plan: 'starter' }));
  }, async (srv, stub) => {
    srv.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'check_usage', arguments: {} } });
    await until(() => stub.requests.length === 1);
    srv.child.stdout.destroy(); // the client stops reading: the server's next write gets EPIPE
    await until(() => srv.exited() !== null, 3000).catch(() => {});
    const err = srv.stderr();
    assert.doesNotMatch(err, /Unhandled 'error' event|EPIPE[\s\S]*at /, `crashed: ${err.slice(-400)}`);
    assert.ok(srv.exited(), 'the process exits once its client is gone');
    assert.equal(srv.exited().code, 0, `exit code (stderr: ${err.slice(-300)})`);
  });
});

/** Stub: async enqueue + completed job whose file download answers with `download(req, res)`. */
const hostedVideo = (download) => (req, res) => {
  if (req.url === '/api/v1/video') {
    res.writeHead(202, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ job_id: 'job_h', status: 'queued' }));
  }
  if (req.url === '/api/v1/jobs/job_h') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: 'job_h', status: 'completed', output: { format: 'mp4', url: 'https://pagebolt.dev/v/job_h', file_url: `http://${req.headers.host}/v/job_h/file`, duration_ms: 1000 } }));
  }
  return download(req, res);
};
const ASYNC_SAVE = { name: 'record_video', arguments: { steps: [{ action: 'navigate', url: 'https://example.com' }], async: true, saveTo: 'v.mp4' } };

test('stdio: the hosted-video download is under the request deadline (stalled body -> hosted URL, no file, connection closed)', async () => {
  await withStdioServer(hostedVideo((req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.write('FAKE'); // the rest never comes
  }), async (srv, stub, work) => {
    const started = Date.now();
    const r = await srv.request('tools/call', ASYNC_SAVE, { timeoutMs: 6000 });
    assert.notEqual(r.result.isError, true);
    assert.match(r.result.content.map((c) => c.text || '').join('\n'), /https:\/\/pagebolt\.dev\/v\/job_h/);
    assert.ok(Date.now() - started < 4000, 'the download gave up at the request deadline');
    assert.deepEqual(readdirSync(work), []);
    await sleep(100);
    assert.deepEqual(stub.requests.filter((q) => !q.closed).map((q) => q.url), [], 'no response left connected');
  }, { env: { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '300', PAGEBOLT_MCP_POLL_INTERVAL_MS: '20' } });
});

test('stdio: a failed hosted-video download (503, body never finishes) is closed, and the process exits after stdin EOF', async () => {
  await withStdioServer(hostedVideo((req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.write('{"error":"bu');
  }), async (srv, stub, work) => {
    const r = await srv.request('tools/call', ASYNC_SAVE, { timeoutMs: 6000 });
    assert.notEqual(r.result.isError, true);
    assert.deepEqual(readdirSync(work), []);
    await sleep(100);
    assert.deepEqual(stub.requests.filter((q) => !q.closed).map((q) => q.url), [], 'the unread 503 download must be closed');
    assert.ok(await exitsAfterEof(srv, 3000), 'process exits after stdin EOF');
  }, { env: { PAGEBOLT_MCP_POLL_INTERVAL_MS: '20' } });
});

test('stdio: a hosted-video download that keeps sending data is not cut off by the deadline (it bounds inactivity)', async () => {
  await withStdioServer(hostedVideo(async (req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    for (let i = 0; i < 8; i++) { res.write('CHUNK'); await sleep(100); } // 800 ms in total, never idle for 300 ms
    res.end('END');
  }), async (srv, stub, work) => {
    const r = await srv.request('tools/call', ASYNC_SAVE, { timeoutMs: 6000 });
    assert.notEqual(r.result.isError, true);
    assert.deepEqual(readdirSync(work), ['v.mp4'], JSON.stringify(r.result.content).slice(0, 300));
  }, { env: { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '300', PAGEBOLT_MCP_POLL_INTERVAL_MS: '20' } });
});
