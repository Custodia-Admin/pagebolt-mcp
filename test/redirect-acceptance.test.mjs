// Compare real stdio with the published client (PAGEBOLT_DIFF_BASE). Only
// acceptance suppresses its sync fallback; the redirect hop itself stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { withStdioServer, SERVER_ENTRY } from './helpers/stdio-client.mjs';

const BASE_ENTRY = process.env.PAGEBOLT_DIFF_BASE ? join(process.env.PAGEBOLT_DIFF_BASE, 'src', 'index.mjs') : null;
const VIDEO = { data: Buffer.from('SYNC-VIDEO').toString('base64'), format: 'mp4', size_bytes: 10, duration_ms: 4000, usage: { video_cost: 3, remaining: 100 } };

const ASYNC = 'POST /api/v1/video async';
const SYNC = 'POST /api/v1/video sync';
const HOP = 'POST /api/v1/video/ async';
const INFO = 'GET /info';
const scenarios = [
  { status: 202, trace: [ASYNC] },
  { redirect: 303, status: 202, trace: [ASYNC, INFO] },
  ...[307, 308].flatMap((redirect) => [
    { redirect, status: 202, trace: [ASYNC, HOP] },
    { redirect, status: 202, cut: true, trace: [ASYNC, HOP] },
  ]),
  { redirect: 303, status: 200, trace: [ASYNC, INFO, SYNC] },
  { redirect: 307, status: 200, trace: [ASYNC, HOP, SYNC] },
  { redirect: 307, status: 200, inline: true, trace: [ASYNC, HOP] },
  { redirect: 307, status: 503, trace: [ASYNC, HOP, ASYNC] },
  { redirect: 307, status: 400, trace: [ASYNC, HOP, ASYNC] },
];

async function run(entry, env, { redirect, status, cut, inline }) {
  const requests = [];
  function stub(req, res, body) {
    const mode = body.length ? (JSON.parse(body).async ? ' async' : ' sync') : '';
    requests.push(`${req.method} ${req.url}${mode}`);
    if (redirect && requests.length === 1) {
      res.writeHead(redirect, { location: redirect === 303 ? '/info' : '/api/v1/video/' });
      return res.end();
    }
    // A retry or sync fallback succeeds, so a duplicate send cannot hide behind an error.
    const final = requests.length === (redirect ? 2 : 1);
    res.writeHead(final ? status : 200, { 'content-type': 'application/json' });
    if (!final || inline) return res.end(JSON.stringify(VIDEO));
    if (cut) {
      res.write('{"job_id":"jo');
      setTimeout(() => res.destroy(), 100);
      return;
    }
    if (status >= 400) return res.end(JSON.stringify({ error: 'unavailable' }));
    res.end(JSON.stringify(status === 202 ? { status: 'queued' } : { async: false, status: 'not_supported' }));
  }
  let out;
  await withStdioServer(stub, async (srv, api, work) => {
    const r = await srv.request('tools/call', { name: 'record_video', arguments: { steps: [{ action: 'navigate', url: 'https://example.com' }], async: true, saveTo: 'v.mp4' } }, { timeoutMs: 20_000 });
    assert.deepEqual((await srv.request('ping')).result, {});
    out = {
      requests,
      isError: r.result ? r.result.isError === true : 'rpc-error',
      content: r.result ? JSON.stringify(r.result.content).split(work).join('<CWD>') : JSON.stringify(r.error),
      files: readdirSync(work),
      file: existsSync(join(work, 'v.mp4')) ? readFileSync(join(work, 'v.mp4'), 'utf8') : null,
    };
  }, { entry, env });
  return out;
}

function assertVideo(result, trace) {
  assert.deepEqual(result.requests, trace);
  assert.equal(result.isError, false, result.content);
  assert.doesNotMatch(result.content, /accepted the request/);
  assert.deepEqual(result.files, ['v.mp4']);
  assert.equal(result.file, 'SYNC-VIDEO');
}

const preload = new URL('./helpers/fetch-node-fetch3.mjs', import.meta.url).href;
for (const [name, env] of [['native', { NODE_OPTIONS: '' }], ['node-fetch', { NODE_OPTIONS: `--import=${preload}` }]]) {
  for (const s of scenarios) {
    test(`${name}: record_video ${s.redirect || 'direct'} -> ${s.status} ${s.cut ? 'cut off' : s.inline ? 'inline' : 'no id'}`, async () => {
      const head = await run(SERVER_ENTRY, env, s);
      const base = BASE_ENTRY && await run(BASE_ENTRY, env, s);
      if (s.status !== 202) {
        assertVideo(head, s.trace);
        if (base) assert.deepEqual(head, base);
        return;
      }
      if (base) assertVideo(base, [...s.trace, SYNC]);
      assert.deepEqual(head.requests, s.trace);
      assert.equal(head.isError, true, head.content);
      assert.match(head.content, /accepted the request \(HTTP 202\).*not resent.*list_jobs/);
      assert.match(head.content, s.cut ? /body could not be read/ : /no job id/);
      assert.deepEqual(head.files, []);
    });
  }
}
