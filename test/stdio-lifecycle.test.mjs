// Real-stdio lifecycle regressions: responses the server stops reading are
// disposed (their connection closed), so nothing keeps running after a cancel
// or after the call ends, and the process exits after stdin EOF.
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

test('stdio: a 503 error body that arrives after the request deadline is read (base\'s answer); every response is closed', async () => {
  let n = 0;
  await withStdioServer((req, res) => {
    n++;
    res.writeHead(503, { 'content-type': 'application/json' });
    res.write('{"error":"bu');
    if (n === 2) setTimeout(() => res.end('sy"}'), 1500); // the final attempt's body, after the 1 s deadline
  }, async (srv, stub) => {
    const r = await srv.request('tools/call', { name: 'check_usage', arguments: {} }, { timeoutMs: 8000 });
    assert.equal(r.result.isError, true);
    assert.equal(r.result.content[0].text, 'Usage check error: PageBolt API error (503): busy');
    assert.equal(stub.requests.length, 2, 'one retry, as on base');
    await sleep(200);
    assert.deepEqual(stub.requests.map((q) => q.closed), [true, true], 'no response is left connected');
    assert.ok(await exitsAfterEof(srv, 3000), 'process exits after stdin EOF');
  }, { env: { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '1000' } });
});

test('stdio: a failed error-body read gives base\'s "PageBolt API error (S): HTTP S text", never a timeout', async () => {
  let n = 0;
  await withStdioServer((req, res) => {
    n++;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.write('{"error":"bo');
    setTimeout(() => res.socket.destroy(), 1500); // cut off after the 1 s deadline
  }, async (srv, stub) => {
    const r = await srv.request('tools/call', { name: 'check_usage', arguments: {} }, { timeoutMs: 8000 });
    assert.equal(r.result.isError, true);
    assert.equal(r.result.content[0].text, 'Usage check error: PageBolt API error (500): HTTP 500 Internal Server Error');
    assert.equal(stub.requests.length, 2, 'base retries after a 500 once');
  }, { env: { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '1000' } });
});

test('stdio: stdin EOF during polling drains: polling continues to completion, the file is written, the answer is sent, then the process exits 0', async () => {
  let polls = 0;
  await withStdioServer((req, res) => {
    if (req.url === '/api/v1/video') {
      res.writeHead(202, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ job_id: 'job_e', status: 'queued' }));
    }
    if (req.url === '/api/v1/jobs/job_e') {
      polls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (polls < 5) return res.end(JSON.stringify({ id: 'job_e', status: 'processing' }));
      return res.end(JSON.stringify({ id: 'job_e', status: 'completed', output: { format: 'mp4', url: 'https://pagebolt.dev/v/job_e', file_url: `http://${req.headers.host}/v/job_e/file`, duration_ms: 1000 } }));
    }
    res.writeHead(200, { 'content-type': 'video/mp4' });
    return res.end('FAKE-MP4');
  }, async (srv, stub, work) => {
    srv.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'record_video', arguments: { steps: [{ action: 'navigate', url: 'https://example.com' }], async: true, saveTo: 'v.mp4' } } });
    await until(() => polls >= 1);
    srv.child.stdin.end(); // the client closes stdin while the job is still processing
    await until(() => srv.exited() !== null, 5000).catch(() => {});
    assert.ok(srv.exited(), 'process exits once the in-flight call is answered');
    assert.equal(srv.exited().code, 0);
    assert.equal(polls, 5, 'polling continued after EOF until the job completed');
    const answer = srv.messages.find((m) => m.id === 3);
    assert.ok(answer && answer.result, 'the in-flight call is answered after stdin EOF');
    assert.notEqual(answer.result.isError, true, JSON.stringify(answer).slice(0, 300));
    assert.deepEqual(readdirSync(work), ['v.mp4']);
  }, { env: { PAGEBOLT_MCP_POLL_INTERVAL_MS: '20' } });
});

test('stdio: a request cancelled before stdin EOF is not waited for: the process exits promptly', async () => {
  await withStdioServer(stalled503, async (srv, stub) => {
    srv.send({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'check_usage', arguments: {} } });
    await until(() => stub.requests.length === 1);
    srv.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0, reason: 'stop' } });
    await sleep(50);
    assert.ok(await exitsAfterEof(srv, 1500), 'process exits promptly after stdin EOF');
    assert.equal(srv.exited().code, 0);
    assert.equal(srv.messages.find((m) => m.id === 0), undefined, 'a cancelled request is not answered');
  });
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

test('stdio: cancelling during a stalled hosted-video download closes it: no file, no answer, process exits after EOF', async () => {
  await withStdioServer(hostedVideo((req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.write('FAKE'); // the rest never comes
  }), async (srv, stub, work) => {
    srv.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: ASYNC_SAVE });
    await until(() => stub.requests.some((q) => q.url === '/v/job_h/file'));
    await sleep(100);
    srv.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5, reason: 'stop' } });
    await until(() => stub.requests.every((q) => q.closed), 2000).catch(() => {});
    assert.deepEqual(stub.requests.filter((q) => !q.closed).map((q) => q.url), [], 'the download is closed after the cancel');
    await sleep(200);
    assert.deepEqual(readdirSync(work), []);
    assert.equal(srv.messages.find((m) => m.id === 5), undefined, 'a cancelled request is not answered');
    assert.ok(await exitsAfterEof(srv, 3000), 'process exits after stdin EOF');
  }, { env: { PAGEBOLT_MCP_POLL_INTERVAL_MS: '20' } });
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

test('stdio: a hosted-video download that keeps sending data for longer than the request deadline is written (no download timer, as on base)', async () => {
  await withStdioServer(hostedVideo(async (req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    for (let i = 0; i < 16; i++) { res.write('CHUNK'); await sleep(100); } // 1.6 s in total: longer than the 1 s deadline
    res.end('END');
  }), async (srv, stub, work) => {
    const r = await srv.request('tools/call', ASYNC_SAVE, { timeoutMs: 6000 });
    assert.notEqual(r.result.isError, true);
    assert.deepEqual(readdirSync(work), ['v.mp4'], JSON.stringify(r.result.content).slice(0, 300));
  }, { env: { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '1000', PAGEBOLT_MCP_POLL_INTERVAL_MS: '20' } });
});
