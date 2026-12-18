// Successful API answers must be read as successes whatever fetch
// implementation the process runs with (review #14, must-fix 1). The body
// guard used to replace json()/text()/arrayBuffer()/blob() on the Response
// itself: with node-fetch 3 (json() awaits this.text()) the inner read
// finished, its cleanup aborted the request, and the outer json() reported
// "Cancelled by the client" for a 200 that had arrived. A redirected (307 /
// 308) enqueue then fell back to a synchronous render: a second billable POST.
// A non-extensible Response made the assignment itself throw.
//
// Each case runs over real stdio against a synthetic loopback API, with no
// cancel sent, under: the native fetch, node-fetch 3.3.2 as the global fetch,
// and native fetch with non-extensible Responses. The request sequence, the
// answer and the file must be base's. With PAGEBOLT_DIFF_BASE set, base
// 31fb519 runs under the same fetch and must match exactly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withStdioServer, SERVER_ENTRY } from './helpers/stdio-client.mjs';

const BASE_ENTRY = process.env.PAGEBOLT_DIFF_BASE ? join(process.env.PAGEBOLT_DIFF_BASE, 'src', 'index.mjs') : null;
const haveBase = BASE_ENTRY && existsSync(BASE_ENTRY);
const preload = (name) => fileURLToPath(new URL(`./helpers/${name}`, import.meta.url));
const FETCHES = [
  ['native fetch', null],
  ['node-fetch 3.3.2 as global fetch', preload('fetch-node-fetch3.mjs')],
  ['native fetch, non-extensible Response', preload('fetch-non-extensible.mjs')],
];

const PDF = Buffer.from('%PDF-1.4 test');
const JOB = { id: 'j', status: 'completed', output: { format: 'mp4', url: 'https://pagebolt.dev/v/j', duration_ms: 4000 } };

function api(redirect) {
  return (req, res, body) => {
    const json = (status, obj, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
    const parsed = body.length ? JSON.parse(body.toString('utf8')) : {};
    if (req.method === 'POST' && req.url === '/api/v1/pdf') return json(200, { success: true, data: PDF.toString('base64'), size_bytes: PDF.length, duration_ms: 1 });
    if (req.method === 'POST' && req.url === '/api/v1/video' && parsed.async === true && redirect) {
      res.writeHead(redirect, { location: '/api/v1/video/' });
      return res.end();
    }
    if (req.method === 'POST' && (req.url === '/api/v1/video' || req.url === '/api/v1/video/') && parsed.async === true) return json(202, { job_id: 'j', status: 'queued' });
    if (req.method === 'POST' && req.url.startsWith('/api/v1/video')) return json(200, { data: Buffer.from('SYNC').toString('base64'), format: 'mp4', size_bytes: 4, duration_ms: 1 });
    if (req.method === 'GET' && req.url === '/api/v1/jobs/j') return json(200, JOB);
    return json(404, { error: 'no route' });
  };
}

async function run(entry, fetchPreload, scenario) {
  let out;
  const env = fetchPreload ? { NODE_OPTIONS: `--import ${fetchPreload}` } : {};
  await withStdioServer(api(scenario.redirect), async (srv, stub, work) => {
    const r = await srv.request('tools/call', { name: scenario.tool, arguments: scenario.args }, { timeoutMs: 30_000 });
    out = {
      requests: stub.requests.map((q) => `${q.method} ${q.url}`),
      result: r.result ? JSON.parse(JSON.stringify(r.result).split(work).join('<CWD>')) : { rpcError: r.error },
      file: scenario.file && existsSync(join(work, scenario.file)) ? readFileSync(join(work, scenario.file)).toString('base64') : null,
    };
  }, { entry, env });
  return out;
}

const NAV = [{ action: 'navigate', url: 'https://example.com' }];
const SCENARIOS = [
  {
    name: 'generate_pdf HTTP 200: success, output.pdf written',
    tool: 'generate_pdf', args: { url: 'https://example.com' }, file: 'output.pdf',
    requests: ['POST /api/v1/pdf'], text: /^PDF generated successfully\./, fileB64: PDF.toString('base64'),
  },
  {
    name: 'record_video async, direct 202 with a job id: polls, hosted success',
    tool: 'record_video', args: { steps: NAV, async: true },
    requests: ['POST /api/v1/video', 'GET /api/v1/jobs/j'], text: /Video recorded successfully/,
  },
  ...[307, 308].map((code) => ({
    name: `record_video async, enqueue redirected with ${code} to a 202 with a job id: POST, POST, GET (no sync fallback)`,
    tool: 'record_video', args: { steps: NAV, async: true }, redirect: code,
    requests: ['POST /api/v1/video', 'POST /api/v1/video/', 'GET /api/v1/jobs/j'], text: /Video recorded successfully/,
  })),
];

for (const [fetchName, fetchPreload] of FETCHES) {
  for (const s of SCENARIOS) {
    test(`${fetchName}: ${s.name}`, { timeout: 90_000 }, async () => {
      const head = await run(SERVER_ENTRY, fetchPreload, s);
      assert.deepEqual(head.requests, s.requests, `request sequence; answer: ${JSON.stringify(head.result).slice(0, 400)}`);
      assert.equal(head.result.rpcError, undefined, JSON.stringify(head.result));
      const texts = head.result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      assert.doesNotMatch(texts, /Cancelled by the client|accepted the request/, 'no false cancellation or acceptance refusal');
      assert.notEqual(head.result.isError, true, texts);
      assert.match(texts, s.text);
      if (s.fileB64) assert.equal(head.file, s.fileB64, `${s.file} written`);
      if (haveBase) assert.deepEqual(head, await run(BASE_ENTRY, fetchPreload, s), 'identical to base 31fb519 under the same fetch');
    });
  }
}
