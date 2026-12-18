// Acceptance (a) of the round-4 plan: response BODIES have no deadline, exactly
// as on base 31fb519, whose only timer is the request deadline up to the
// response headers (cleared there). Real stdio, real HTTP, the request
// deadline lowered to 300 ms (PAGEBOLT_MCP_REQUEST_TIMEOUT_MS) and every body
// finishing at 450 ms, i.e. after it. Each case asserts base's answer, base's
// requests and base's files. With PAGEBOLT_DIFF_BASE pointing at a 31fb519
// checkout (own node_modules) every case also runs on base (its deadline is
// the fixed 120 s, so the bodies at 450 ms are read there too) and the two
// must agree exactly.
//
// Reviewer cases (round 3, must-fix 1 and 2), scaled down: a slow ElevenLabs
// refusal must not become a timeout that falls back to a second (sync) POST;
// a slow 500 must keep base's single retry and POST count; slow polls, slow
// accepted POSTs, slow PDFs and paused downloads must deliver like base.
//
// PAGEBOLT_PARITY_REAL=1 runs the reviewer's real-time probes instead: the
// default 120 s request deadline (no override), every body finishing at
// 120.3 s, stdin closed right after the call is sent (the call must still be
// answered: EOF drains), all cases concurrently, base and HEAD in parallel.
// About 2.5 minutes; not part of npm test's defaults.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnServer, startStubApi, sleep } from './helpers/stdio-client.mjs';

const REAL = process.env.PAGEBOLT_PARITY_REAL === '1';
const BODY_AT_MS = REAL ? 120_300 : 450;
const CALL_TIMEOUT_MS = REAL ? 400_000 : 15_000;
const ENV = { ...(REAL ? {} : { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '300' }), PAGEBOLT_MCP_POLL_INTERVAL_MS: '20', ELEVENLABS_API_KEY: 'sk_' + 'a1b2c3d4'.repeat(6) };
const NAV = [{ action: 'navigate', url: 'https://example.com' }];
const EL_GUIDE = { enabled: true, provider: 'elevenlabs', script: '{{0}} Hello.', elevenlabs: { voiceId: '21m00Tcm4TlvDq8ikWAM' } };
const WARM_UP = '/api/v1/devices';
const BASE_DIR = process.env.PAGEBOLT_DIFF_BASE || '';
const BASE_ENTRY = BASE_DIR ? join(BASE_DIR, 'src/index.mjs') : null;

/** Send headers and the first byte now, the rest of `payload` at BODY_AT_MS. */
function late(res, status, payload, type = 'application/json') {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
  res.writeHead(status, { 'content-type': type });
  res.write(buf.subarray(0, 1));
  setTimeout(() => { if (!res.destroyed) res.end(buf.subarray(1)); }, BODY_AT_MS);
}
const now = (res, status, payload, type = 'application/json') => {
  res.writeHead(status, { 'content-type': type });
  res.end(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
};
const SYNC_VIDEO = { data: Buffer.from('SECOND-RENDER').toString('base64'), format: 'mp4', size_bytes: 13, duration_ms: 1 };
const JOB_DONE = (id, extra = {}) => ({ id, type: 'video', status: 'completed', output: { format: 'mp4', url: `https://pagebolt.dev/v/${id}`, duration_ms: 1000, ...extra } });

/**
 * Run one tool call on `entry` against a fresh stub; returns requests,
 * normalised result and files. `disturbed`: the client dropped a response
 * before the stub finished it. No correct run does that here (base never does:
 * its deadline is 120 s), so on HEAD it means the 300 ms request-to-headers
 * deadline fired under CPU load; the case is then run again (see below).
 */
async function runOn(entry, handler, call) {
  const state = {};
  let disturbed = false;
  let answered = false;
  const stub = await startStubApi((req, res, body) => {
    if (req.url === WARM_UP) return now(res, 200, { devices: [] });
    res.on('close', () => { if (!res.writableEnded) disturbed = true; });
    if (!REAL) req.socket.once('close', () => { if (!answered) disturbed = true; }); // aborted after the stub finished (with REAL, stdin EOF ends the process right after the answer)
    return handler(req, res, body, state);
  });
  const work = mkdtempSync(join(tmpdir(), 'pagebolt-parity-'));
  const srv = spawnServer({ entry, cwd: work, env: { PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: stub.url, ...ENV } });
  try {
    await srv.initialize();
    // Warm-up: the first fetch() in a process loads and compiles undici, which
    // can take a large part of the 300 ms header deadline on a loaded machine.
    await srv.request('tools/call', { name: 'list_devices', arguments: {} }, { timeoutMs: 15_000 });
    const pending = srv.request('tools/call', call, { timeoutMs: CALL_TIMEOUT_MS });
    if (REAL) srv.child.stdin.end(); // the reviewer's probes closed stdin at once
    const r = await pending;
    answered = true;
    await sleep(50);
    const norm = (v) => JSON.parse(JSON.stringify(v).split(stub.url).join('<STUB>').split(work).join('<CWD>'));
    return {
      requests: stub.requests.filter((q) => q.url !== WARM_UP).map((q) => `${q.method} ${q.url}`),
      result: r.result ? { content: norm(r.result.content), isError: r.result.isError === true } : norm(r),
      files: readdirSync(work).sort().map((f) => [f, createHash('sha256').update(readFileSync(join(work, f))).digest('hex').slice(0, 16)]),
      disturbed,
    };
  } finally {
    await srv.close();
    await stub.close();
    rmSync(work, { recursive: true, force: true });
  }
}

const CASES = [
  {
    name: 'delayed ElevenLabs 401 on the async enqueue: one POST and the refusal text (no sync fallback)',
    call: { name: 'record_video', arguments: { steps: NAV, audioGuide: EL_GUIDE } },
    handler: (req, res, body) => {
      if (req.method === 'POST' && JSON.parse(body).async === true) return late(res, 401, { error: 'ElevenLabs rejected your API key.', code: 'elevenlabs_invalid_key', provider: 'elevenlabs' });
      return now(res, 200, SYNC_VIDEO);
    },
    expect: {
      requests: ['POST /api/v1/video'],
      result: { content: [{ type: 'text', text: 'Video recording error: PageBolt API error (401): ElevenLabs rejected your API key. [elevenlabs_invalid_key]' }], isError: true },
      files: [],
    },
  },
  {
    name: 'delayed ElevenLabs 402 on the async enqueue: one POST and the refusal text (no sync fallback)',
    call: { name: 'record_video', arguments: { steps: NAV, audioGuide: EL_GUIDE } },
    handler: (req, res, body) => {
      if (req.method === 'POST' && JSON.parse(body).async === true) return late(res, 402, { error: 'Your ElevenLabs account is out of credits.', code: 'elevenlabs_quota_exceeded', provider: 'elevenlabs' });
      return now(res, 200, SYNC_VIDEO);
    },
    expect: {
      requests: ['POST /api/v1/video'],
      result: { content: [{ type: 'text', text: 'Video recording error: PageBolt API error (402): Your ElevenLabs account is out of credits. [elevenlabs_quota_exceeded]' }], isError: true },
      files: [],
    },
  },
  {
    name: 'delayed 500 on the async enqueue: base\'s single retry succeeds (2 POSTs, never a third)',
    call: { name: 'record_video', arguments: { steps: NAV } },
    handler: (req, res, body, st) => {
      if (req.method === 'POST') {
        const json = JSON.parse(body);
        if (json.async === true) {
          st.async = (st.async || 0) + 1;
          if (st.async === 1) return late(res, 500, { error: 'boom' });
          return now(res, 202, { job_id: 'job_p', status: 'queued' });
        }
        st.sync = (st.sync || 0) + 1;
        return st.sync === 1 ? now(res, 503, { error: 'busy' }) : now(res, 200, SYNC_VIDEO);
      }
      return now(res, 200, JOB_DONE('job_p'));
    },
    expect: {
      requests: ['POST /api/v1/video', 'POST /api/v1/video', 'GET /api/v1/jobs/job_p'],
      result: { content: [{ type: 'text', text: 'Video recorded successfully (hosted).\n  Job ID:   job_p\n  Format:   mp4\n  Duration: 1.0s\n  Watch:    https://pagebolt.dev/v/job_p\n' }], isError: false },
      files: [],
    },
  },
  {
    name: 'slow poll body: the completed job is delivered',
    call: { name: 'record_video', arguments: { steps: NAV } },
    handler: (req, res) => (req.method === 'POST' ? now(res, 202, { job_id: 'job_q', status: 'queued' }) : late(res, 200, JOB_DONE('job_q'))),
    expect: {
      requests: ['POST /api/v1/video', 'GET /api/v1/jobs/job_q'],
      result: { content: [{ type: 'text', text: 'Video recorded successfully (hosted).\n  Job ID:   job_q\n  Format:   mp4\n  Duration: 1.0s\n  Watch:    https://pagebolt.dev/v/job_q\n' }], isError: false },
      files: [],
    },
  },
  {
    name: 'slow accepted (202) enqueue body: polled once, never resubmitted',
    call: { name: 'record_video', arguments: { steps: NAV } },
    handler: (req, res) => (req.method === 'POST' ? late(res, 202, { job_id: 'job_r', status: 'queued' }) : now(res, 200, JOB_DONE('job_r'))),
    expect: {
      requests: ['POST /api/v1/video', 'GET /api/v1/jobs/job_r'],
      result: { content: [{ type: 'text', text: 'Video recorded successfully (hosted).\n  Job ID:   job_r\n  Format:   mp4\n  Duration: 1.0s\n  Watch:    https://pagebolt.dev/v/job_r\n' }], isError: false },
      files: [],
    },
  },
  {
    name: 'slow PDF body: output.pdf is written',
    call: { name: 'generate_pdf', arguments: { url: 'https://example.com' } },
    handler: (req, res) => late(res, 200, { data: Buffer.from('%PDF-1.4 slow').toString('base64'), size_bytes: 13, duration_ms: 5 }),
    expect: { requests: ['POST /api/v1/pdf'], files: [['output.pdf', createHash('sha256').update('%PDF-1.4 slow').digest('hex').slice(0, 16)]] },
  },
  {
    name: 'paused hosted-video download: v.mp4 is written',
    call: { name: 'record_video', arguments: { steps: NAV, async: true, saveTo: 'v.mp4' } },
    handler: (req, res) => {
      if (req.method === 'POST') return now(res, 202, { job_id: 'job_d', status: 'queued' });
      if (req.url === '/api/v1/jobs/job_d') return now(res, 200, JOB_DONE('job_d', { file_url: `http://${req.headers.host}/v/job_d/file` }));
      return late(res, 200, Buffer.from('FAKE-MP4-PAUSED'), 'video/mp4');
    },
    expect: { requests: ['POST /api/v1/video', 'GET /api/v1/jobs/job_d', 'GET /v/job_d/file'], files: [['v.mp4', createHash('sha256').update('FAKE-MP4-PAUSED').digest('hex').slice(0, 16)]] },
  },
];

async function runCase(c) {
  // A run where the 300 ms header deadline fired under load (disturbed) is
  // repeated, up to 3 runs; a body timer (the regression this file guards
  // against) disturbs every run and still fails below.
  const withBase = BASE_ENTRY && existsSync(BASE_ENTRY);
  let head;
  let base = null;
  for (let run = 0; run < 3; run++) {
    [head, base] = await Promise.all([
      runOn(undefined, c.handler, c.call),
      withBase && (REAL || run === 0) ? runOn(BASE_ENTRY, c.handler, c.call) : Promise.resolve(base),
    ]);
    if (!head.disturbed) break;
  }
  const trace = JSON.stringify(head).slice(0, 600);
  assert.equal(head.disturbed, false, `a response was dropped before it finished: ${trace}`);
  assert.deepEqual(head.requests, c.expect.requests, trace);
  if (c.expect.result) assert.deepEqual(head.result, c.expect.result, trace);
  else assert.equal(head.result.isError, false, trace);
  assert.deepEqual(head.files, c.expect.files, trace);
  if (base) assert.deepEqual(head, base, `HEAD differs from base 31fb519: base ${JSON.stringify(base).slice(0, 600)}`);
}

const label = REAL ? 'default 120 s deadline, body at 120.3 s, stdin closed' : `300 ms deadline, body at ${BODY_AT_MS} ms`;
if (REAL) {
  test(`slow body (${label}): all cases concurrently`, { concurrency: true, timeout: 900_000 }, async (t) => {
    await Promise.all(CASES.map((c) => t.test(c.name, () => runCase(c))));
  });
} else {
  for (const c of CASES) test(`slow body (${label}): ${c.name}`, () => runCase(c));
}
