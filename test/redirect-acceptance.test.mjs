// A billable POST answered with a redirect: the 2xx that fetch finally gets
// belongs to the request the redirect led to (a GET after 303), not to the
// POST. Review round 4, must-fix 2: POST /api/v1/video {async:true} -> 303 ->
// GET 200 {"async":false,...} (no job id; nothing was enqueued). Base 31fb519
// falls back to a synchronous render (a second POST) and writes the file; so
// must this server. With PAGEBOLT_DIFF_BASE set, base is run too and both
// must match exactly (requests, content, file).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { withStdioServer, SERVER_ENTRY } from './helpers/stdio-client.mjs';

const BASE_ENTRY = process.env.PAGEBOLT_DIFF_BASE ? join(process.env.PAGEBOLT_DIFF_BASE, 'src', 'index.mjs') : null;
const VIDEO = { data: Buffer.from('SYNC-VIDEO').toString('base64'), format: 'mp4', size_bytes: 10, duration_ms: 4000, usage: { video_cost: 3, remaining: 100 } };

function stub(req, res, body) {
  const json = body.length ? JSON.parse(body.toString('utf8')) : {};
  if (req.method === 'POST' && req.url === '/api/v1/video' && json.async === true) {
    res.writeHead(303, { location: '/info' });
    return res.end();
  }
  if (req.method === 'GET' && req.url === '/info') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ async: false, status: 'not_supported' }));
  }
  if (req.method === 'POST' && req.url === '/api/v1/video') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(VIDEO));
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  return res.end(JSON.stringify({ error: 'no route' }));
}

async function run(entry) {
  let out;
  await withStdioServer(stub, async (srv, api, work) => {
    const r = await srv.request('tools/call', { name: 'record_video', arguments: { steps: [{ action: 'navigate', url: 'https://example.com' }], async: true, saveTo: 'v.mp4' } }, { timeoutMs: 20_000 });
    out = {
      requests: api.requests.map((q) => `${q.method} ${q.url}`),
      isError: r.result ? r.result.isError === true : 'rpc-error',
      content: r.result ? JSON.stringify(r.result.content).split(work).join('<CWD>') : JSON.stringify(r.error),
      files: readdirSync(work),
      file: existsSync(join(work, 'v.mp4')) ? readFileSync(join(work, 'v.mp4'), 'utf8') : null,
    };
  }, { entry });
  return out;
}

test('record_video async: POST -> 303 -> GET 200 without a job id is not an acceptance: falls back to sync like base, writes v.mp4', async () => {
  const head = await run(SERVER_ENTRY);
  assert.deepEqual(head.requests, ['POST /api/v1/video', 'GET /info', 'POST /api/v1/video'], 'async POST, the redirect\'s GET, then the sync POST (base\'s fallback)');
  assert.equal(head.isError, false, head.content);
  assert.doesNotMatch(head.content, /accepted the request/, 'no claim that PageBolt accepted anything');
  assert.deepEqual(head.files, ['v.mp4']);
  assert.equal(head.file, 'SYNC-VIDEO');
  if (BASE_ENTRY && existsSync(BASE_ENTRY)) assert.deepEqual(head, await run(BASE_ENTRY), 'identical to base 31fb519');
});
