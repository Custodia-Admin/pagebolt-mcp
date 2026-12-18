// Real-stdio lifecycle regressions that hold exactly as on base 31fb519: an
// error body that arrives after the request deadline is read, a failed
// error-body read keeps base's text, stdin EOF during polling drains (the call
// finishes, writes its file, answers, then the process exits 0), and a
// hosted-video download has no timer of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { withStdioServer, sleep, until } from './helpers/stdio-client.mjs';

test('stdio: a 503 error body that arrives after the request deadline is read (base\'s answer)', async () => {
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
