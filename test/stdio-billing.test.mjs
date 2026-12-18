// Real-stdio regressions for record_video billing safety: once PageBolt has
// accepted a request with a 2xx answer, the server must never send it again,
// whatever happens while the response body arrives. Base 31fb519 kept reading
// the body of an accepted enqueue (no body deadline) and then polled the job:
// one POST, one hosted video. Reviewer case (round 2, must-fix 1), scaled down:
// request deadline 1 s, enqueue body completed after 1.5 s. Where base's body
// read FAILED (cut off, or undici's own 300 s body timeout), base re-sent the
// video synchronously: a second billable render. HEAD sends nothing more.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { withStdioServer } from './helpers/stdio-client.mjs';

const NAV = [{ action: 'navigate', url: 'https://example.com' }];
const ENV = { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '1000', PAGEBOLT_MCP_POLL_INTERVAL_MS: '20' };

/** Stub: async enqueue answers 202 at once and finishes its body after `bodyMs` (never if null). */
function slowEnqueue(bodyMs) {
  return (req, res, body) => {
    const json = body.length ? JSON.parse(body) : {};
    if (req.method === 'POST' && req.url === '/api/v1/video') {
      if (json.async !== true) { // a synchronous resubmission (must never happen)
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: Buffer.from('SECOND-RENDER').toString('base64'), format: 'mp4', size_bytes: 13, duration_ms: 1 }));
        return;
      }
      res.writeHead(202, { 'content-type': 'application/json' });
      res.write(' '); // headers + first byte now; JSON allows leading whitespace
      if (bodyMs != null) setTimeout(() => res.end(JSON.stringify({ job_id: 'job_s', status: 'queued', status_url: '/api/v1/jobs/job_s' })), bodyMs);
      return;
    }
    if (req.url === '/api/v1/jobs/job_s') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'job_s', type: 'video', status: 'completed', output: { format: 'mp4', url: 'https://pagebolt.dev/v/job_s', duration_ms: 1000 } }));
      return;
    }
    res.writeHead(404).end();
  };
}

test('stdio: an accepted (202) enqueue whose body completes after the request deadline is polled, never resubmitted', async () => {
  await withStdioServer(slowEnqueue(1500), async (srv, stub, work) => {
    const r = await srv.request('tools/call', { name: 'record_video', arguments: { steps: NAV } }, { timeoutMs: 8000 });
    assert.ok(r.result, JSON.stringify(r).slice(0, 300));
    const trace = `${JSON.stringify(stub.requests.map((q) => `${q.method} ${q.url}`))} -> ${JSON.stringify(r.result.content).slice(0, 300)}`;
    assert.deepEqual(stub.requests.map((q) => `${q.method} ${q.url}`), ['POST /api/v1/video', 'GET /api/v1/jobs/job_s'], `exactly one POST, then the job is polled (base behaviour); got ${trace}`);
    assert.notEqual(r.result.isError, true, r.result.content[0].text);
    assert.match(r.result.content[0].text, /Video recorded successfully \(hosted\)/);
    assert.equal(existsSync(join(work, 'recording.mp4')), false, 'no synchronous render was delivered');
  }, { env: ENV });
});

test('stdio: an accepted (202) enqueue whose body stalls past the request deadline and is then cut off fails clearly and is not resubmitted', async () => {
  await withStdioServer((req, res, body) => {
    if (JSON.parse(body).async !== true) { // a synchronous resubmission (must never happen)
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: Buffer.from('SECOND-RENDER').toString('base64'), format: 'mp4' }));
    }
    res.writeHead(202, { 'content-type': 'application/json' });
    res.write(' ');
    setTimeout(() => res.socket.destroy(), 1500); // like undici's body timeout ending it
  }, async (srv, stub, work) => {
    const r = await srv.request('tools/call', { name: 'record_video', arguments: { steps: NAV } }, { timeoutMs: 15000 });
    assert.ok(r.result, JSON.stringify(r).slice(0, 300));
    assert.equal(r.result.isError, true);
    assert.deepEqual(stub.requests.map((q) => `${q.method} ${q.url}`), ['POST /api/v1/video'], 'one POST only: the accepted job is never sent again');
    assert.match(r.result.content[0].text, /accepted the request \(HTTP 202\)/);
    assert.match(r.result.content[0].text, /not resent/);
    assert.deepEqual(readdirSync(work), []);
  }, { env: ENV });
});

test('stdio: an accepted (202) enqueue whose body is cut off (connection reset) fails clearly and is not resubmitted', async () => {
  await withStdioServer((req, res) => {
    res.writeHead(202, { 'content-type': 'application/json' });
    res.write('{"job_id":"jo');
    setTimeout(() => res.socket.destroy(), 50);
  }, async (srv, stub, work) => {
    const r = await srv.request('tools/call', { name: 'record_video', arguments: { steps: NAV } }, { timeoutMs: 8000 });
    assert.equal(r.result.isError, true);
    assert.deepEqual(stub.requests.map((q) => `${q.method} ${q.url}`), ['POST /api/v1/video'], 'one POST only');
    assert.match(r.result.content[0].text, /accepted the request \(HTTP 202\)/, r.result.content[0].text);
    assert.match(r.result.content[0].text, /not resent/);
    assert.deepEqual(readdirSync(work), []);
  }, { env: ENV });
});

test('stdio: an accepted (202) enqueue without a job id is not resubmitted synchronously', async () => {
  await withStdioServer((req, res, body) => {
    const json = JSON.parse(body);
    res.writeHead(json.async === true ? 202 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json.async === true ? { status: 'queued' } : { data: Buffer.from('SECOND-RENDER').toString('base64'), format: 'mp4' }));
  }, async (srv, stub, work) => {
    const r = await srv.request('tools/call', { name: 'record_video', arguments: { steps: NAV } }, { timeoutMs: 8000 });
    assert.deepEqual(stub.requests.map((q) => `${q.method} ${q.url}`), ['POST /api/v1/video'], 'one POST only: a 2xx enqueue is never sent again');
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /accepted the request \(HTTP 202\)[\s\S]*no job id[\s\S]*not resent/);
    assert.deepEqual(readdirSync(work), []);
  }, { env: ENV });
});
