#!/usr/bin/env node
// Differential stdio harness: base 31fb519 (SDK 1.26.0) vs this tree.
//
//   PAGEBOLT_DIFF_BASE=/path/to/checkout-of-31fb519 npm run test:differential -- [options]
//   (BASE_DIR works too; HEAD_DIR=/path/to/other-checkout compares that checkout
//   instead of this tree, e.g. a stacked branch: it needs its own node_modules)
//
// The base checkout needs its own node_modules (SDK 1.26.0), e.g.
//   git worktree add --detach ../pagebolt-mcp-base 31fb519
//   (cd ../pagebolt-mcp-base && npm ci --omit=dev)
// The base may instead be the PUBLISHED package, recognised by the sha256 of
// its src/index.mjs (= eeeccbb), installed with any SDK, e.g.
//   npm pack pagebolt-mcp@1.17.1 && tar xzf pagebolt-mcp-1.17.1.tgz
//   (cd package && npm install --no-save @modelcontextprotocol/sdk@1.32.3 zod@3)
// It has no list_elevenlabs_voices: add --filter '^(?!list_elevenlabs_voices)'.
//
// For every scenario both servers are spawned over REAL stdio (node <entry>),
// each against its own scripted local PageBolt stub on 127.0.0.1 (ephemeral port),
// with timers compressed by the same factor (timewarp.mjs, x100: the 120 s
// request deadline = 1.2 s real). The harness records per server: every HTTP
// request (method, path, sha256 of the body), the JSON-RPC outcome for the
// request id, the files written in its working directory, what happened after
// a cancel or stdin EOF, and whether the process exits after stdin EOF.
// stdin EOF drains (as on base): the in-flight call must finish exactly as
// with stdin open, so eof@* scenarios are compared like mode none.
//
// Then classify.mjs (pure) decides SAME, DOCUMENTED (one EXACT row of the
// table in rules.mjs, which states the complete HEAD result), DIFF, INVARIANT
// (HEAD broke a rule no row waives: its non-GET requests must be a prefix of
// base's; after a cancel no request past the target, no file and no answer;
// at stdin EOF it answers the call in flight and exits with code 0, no
// signal; no response left connected) or INVALID (the scripted trigger never
// happened on base, so the scenario proved nothing). A cancelled target's
// answer is held until the server closes it (max 1 s real), so the CANCEL
// rule is exact. A first-pass failure is kept even if a re-run passes (the
// re-runs are reported as evidence only).
//
// Options: --quick (ids 1 and '' only), --filter <regex on scenario name>,
//   --concurrency N (default 8), --sizes-only, --no-sizes,
//   --report <md path> (default .notes/differential-matrix.md),
//   --json <path> (default .notes/differential-results.json),
//   --record-fixture <path> (write the full base/HEAD records of every row run,
//   e.g. for test/fixtures/differential-rows.json),
//   --preload <module> (or PAGEBOLT_DIFF_PRELOAD): one more `--import` for BOTH
//   servers, e.g. a module that installs node-fetch 3 as the global fetch)
// Exit code 1 when any DIFF, INVARIANT or INVALID is found.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { RULES, BEHAVIOURS, REDIRECT_202, MODES, ROLES, targetBodyAwaited } from './rules.mjs';
import { classify, classifySize, reqKey } from './classify.mjs';

const ALL_BEHAVIOURS = [...BEHAVIOURS, ...REDIRECT_202.keys()];

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const TIMEWARP_URL = pathToFileURL(join(HERE, 'timewarp.mjs')).href;
const K = 100; // virtual ms per real ms
const real = (virtualMs) => virtualMs / K;

// ── options ──────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i === -1 ? dflt : argv[i + 1]; };
const flag = (name) => argv.includes(name);
const BASE_DIR = resolve(opt('--base', process.env.PAGEBOLT_DIFF_BASE || process.env.BASE_DIR || ''));
const QUICK = flag('--quick');
const FILTER = opt('--filter', null) ? new RegExp(opt('--filter')) : null;
const PRELOAD = opt('--preload', process.env.PAGEBOLT_DIFF_PRELOAD || null);
const PRELOAD_ARGS = PRELOAD ? ['--import', pathToFileURL(resolve(PRELOAD)).href] : [];
const CONCURRENCY = Number(opt('--concurrency', 8));
const REPORT = resolve(ROOT, opt('--report', '.notes/differential-matrix.md'));
const JSON_OUT = resolve(ROOT, opt('--json', '.notes/differential-results.json'));
const SIZES_ONLY = flag('--sizes-only');
const FIXTURE_OUT = opt('--record-fixture', null) ? resolve(opt('--record-fixture')) : null;
const NO_SIZES = flag('--no-sizes');

const IMPLS = {
  base: join(BASE_DIR, 'src/index.mjs'),
  // --head <dir> or HEAD_DIR=<dir>: compare another checkout instead of this tree
  // (it needs its own node_modules). Default: the checkout this script lives in.
  head: join(resolve(opt('--head', process.env.HEAD_DIR || ROOT)), 'src/index.mjs'),
};

function checkBase() {
  if (!process.env.PAGEBOLT_DIFF_BASE && !process.env.BASE_DIR && !argv.includes('--base')) {
    console.error('Set PAGEBOLT_DIFF_BASE / BASE_DIR (or --base) to a checkout of 31fb519 with its own node_modules (SDK 1.26.0). See the header of this file.');
    process.exit(2);
  }
  const sdk = join(BASE_DIR, 'node_modules/@modelcontextprotocol/sdk/package.json');
  if (!existsSync(IMPLS.base) || !existsSync(sdk)) {
    console.error(`base checkout not usable: ${BASE_DIR} (need src/index.mjs and node_modules)`);
    process.exit(2);
  }
  const version = JSON.parse(readFileSync(sdk, 'utf8')).version;
  // Or the PUBLISHED package: npm pagebolt-mcp@1.17.1 (src = commit eeeccbb),
  // installed with whatever SDK its ^1.26.0 resolved to. It has 18 tools (no
  // list_elevenlabs_voices: filter those scenarios out).
  const baseHash = createHash('sha256').update(readFileSync(IMPLS.base)).digest('hex');
  if (baseHash === PUBLISHED_SRC_SHA256) {
    BASE_LABEL = `npm pagebolt-mcp@1.17.1 (eeeccbb) + SDK ${version}`;
    return;
  }
  if (version !== '1.26.0') {
    console.error(`base SDK is ${version}, expected 1.26.0`);
    process.exit(2);
  }
  // The base must BE 31fb519: its commit and the exact bytes of its server.
  let commit = '';
  try { commit = execFileSync('git', ['-C', BASE_DIR, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not a git checkout */ }
  if (commit !== BASE_COMMIT) {
    console.error(`base checkout is at ${commit || '(no git commit)'}, expected ${BASE_COMMIT}`);
    process.exit(2);
  }
  const srcHash = createHash('sha256').update(readFileSync(IMPLS.base)).digest('hex');
  if (srcHash !== BASE_SRC_SHA256) {
    console.error(`base src/index.mjs sha256 ${srcHash}, expected ${BASE_SRC_SHA256} (git show 31fb519:src/index.mjs)`);
    process.exit(2);
  }
}
const BASE_COMMIT = '31fb519ba1e2d6a7186bdb4f1e30d4498e94bc72';
const BASE_SRC_SHA256 = 'eefc53e4961213dc1f4dccab8e45a0455a72796827826b70d43962166b2f4325';
// src/index.mjs of the npm tarball pagebolt-mcp-1.17.1.tgz (= git show eeeccbb:src/index.mjs).
const PUBLISHED_SRC_SHA256 = '918404640ef0a14fa3cc00e2fdb44b601210a41b2f26c548919a6b086eb2edf7';
let BASE_LABEL = 'base 31fb519 (SDK 1.26.0)';

// ── canned PageBolt API ──────────────────────────────────────────────────
const sha = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16);
const PNG = Buffer.from('PNGDATA').toString('base64');
const PDF = Buffer.from('%PDF-1.4 fake').toString('base64');
const VIDEO = { data: Buffer.from('SYNC-VIDEO').toString('base64'), format: 'mp4', size_bytes: 10, duration_ms: 4000, frames: 120, steps_completed: 1, total_steps: 1, usage: { video_cost: 3, remaining: 100 } };

function normalResponse(method, path, body, stubUrl) {
  const p = path.replace(/^\/r(?=\/)/, '').split('?')[0];
  let json;
  try { json = body.length ? JSON.parse(body.toString('utf8')) : {}; } catch { json = {}; }
  const ok = (j, status = 200) => ({ status, json: j });
  switch (`${method} ${p}`) {
    case 'POST /api/v1/screenshot': return ok({ data: PNG, size_bytes: 7, duration_ms: 5 });
    case 'POST /api/v1/pdf': return ok({ data: PDF, size_bytes: 13, duration_ms: 5 });
    case 'POST /api/v1/og-image': return ok({ data: PNG, size_bytes: body.length, duration_ms: 5 });
    case 'POST /api/v1/sequence': return ok({ outputs: [{ type: 'screenshot', name: 's', data: PNG, content_type: 'image/png', format: 'png', size_bytes: 7, step_index: 1 }], step_results: [{ step_index: 0, action: 'navigate', status: 'ok' }, { step_index: 1, action: 'screenshot', status: 'ok' }], steps_completed: 2, total_steps: 2, total_duration_ms: 5, usage: { outputs_charged: 1, remaining: 99 } });
    case 'POST /api/v1/video':
      return json.async === true
        ? ok({ job_id: 'job_d', status: 'queued', status_url: '/api/v1/jobs/job_d' }, 202)
        : ok(VIDEO);
    case 'GET /api/v1/jobs/job_d':
      return ok({ id: 'job_d', type: 'video', status: 'completed', created_at: 't0', completed_at: 't1', output: { format: 'mp4', size_bytes: 8, duration_ms: 1000, url: 'https://pagebolt.dev/v/job_d', file_url: `${stubUrl}/v/job_d/file`, visibility: 'private' } });
    case 'GET /v/job_d/file': return { status: 200, bytes: Buffer.from('FAKE-MP4') };
    case 'POST /api/v1/inspect': return ok({ url: 'https://example.com', title: 'Example', elements: [{ tag: 'button', text: 'Go', selector: '#go' }], duration_ms: 5 });
    case 'POST /api/v1/observe': return ok({ url: 'https://example.com', title: 'Example', pageType: 'generic', elements: [{ id: 'e1', role: 'button', name: 'Go', selector: '#go' }], stats: { elementCount: 1, estimatedTokens: 9 }, duration_ms: 5 });
    case 'POST /api/v1/sequences': return ok({ id: 'seq_1', name: json.name }, 201);
    case 'POST /api/v1/sequences/import': return ok({ steps: [{ action: 'navigate', url: 'https://example.com' }], step_count: 1, saved: false });
    case 'POST /api/v1/act': return ok({ status: 'success', goal: 'Find pricing', steps_taken: 1, final_url: 'https://example.com/pricing', trace: [{ step: 1, action: 'click', target: '#p', result: 'ok' }], usage: { inputTokens: 77, outputTokens: 22, turns: 2, toolCalls: 1, requestsCharged: 3, act_cost: 3, remaining: 9 } });
    case 'POST /api/v1/diff': return ok({ diff_image: PNG, changed_pct: 1.5, changed_pixels: 15, total_pixels: 1000, url_a: 'https://a.example.com', url_b: 'https://b.example.com', duration_ms: 5 });
    case 'GET /api/v1/devices': return ok({ devices: [{ id: 'iphone_14_pro', name: 'iPhone 14 Pro', width: 393, height: 852, deviceScaleFactor: 3, mobile: true }] });
    case 'GET /api/v1/elevenlabs/voices': return ok({ provider: 'elevenlabs', voices: [{ voice_id: 'v1', name: 'Rachel', category: 'premade' }], has_more: false });
    case 'GET /api/v1/usage': return ok({ plan: 'starter', usage: { current: 42, limit: 5000, remaining: 4958 } });
    case 'GET /api/v1/jobs': return ok({ jobs: [{ id: 'job_1', type: 'video', status: 'completed', output: { url: 'https://pagebolt.dev/v/job_1' } }] });
    case 'GET /api/v1/jobs/job_1': return ok({ id: 'job_1', type: 'video', status: 'completed', output: { url: 'https://pagebolt.dev/v/job_1' } });
    case 'POST /api/v1/sessions': return ok({ session_id: 'ses_1', expires_at: 'e1' }, 201);
    case 'GET /api/v1/sessions': return ok({ sessions: [{ session_id: 'ses_1', expires_at: 'e1', created_at: 'c1' }] });
    case 'DELETE /api/v1/sessions/ses_1': return ok({ ok: true });
    default: return { status: 404, json: { error: `stub: no route for ${method} ${p}` } };
  }
}

// ── scenario matrix ──────────────────────────────────────────────────────
const NAV = [{ action: 'navigate', url: 'https://example.com' }];
const TOOLS = [
  { tool: 'take_screenshot', args: { url: 'https://example.com' } },
  { tool: 'generate_pdf', args: { url: 'https://example.com' } },
  { tool: 'create_og_image', args: { title: 'Hello' } },
  { tool: 'run_sequence', args: { steps: [...NAV, { action: 'screenshot', name: 's' }] } },
  { tool: 'record_video', variant: 'async', args: { steps: NAV }, targets: [1, 2] },
  { tool: 'record_video', variant: 'sync', args: { steps: NAV, saveTo: 'rec.mp4' } },
  { tool: 'record_video', variant: 'async+download', args: { steps: NAV, async: true, saveTo: 'dl.mp4' }, targets: [1, 2, 3] },
  { tool: 'inspect_page', args: { url: 'https://example.com' } },
  { tool: 'observe_page', args: { url: 'https://example.com' } },
  { tool: 'export_sequence', args: { name: 'S', save: true, steps: NAV } },
  { tool: 'import_agent_trace', args: { trace: [{ action: 'navigate', url: 'https://example.com' }], save: false } },
  { tool: 'act_on_page', args: { url: 'https://example.com', goal: 'Find pricing' } },
  { tool: 'visual_diff', args: { url_a: 'https://a.example.com', url_b: 'https://b.example.com' } },
  { tool: 'list_devices', args: {} },
  { tool: 'list_elevenlabs_voices', args: {} },
  { tool: 'check_usage', args: {} },
  { tool: 'list_jobs', args: {} },
  { tool: 'get_job', args: { job_id: 'job_1' } },
  { tool: 'create_session', args: {} },
  { tool: 'list_sessions', args: {} },
  { tool: 'destroy_session', args: { session_id: 'ses_1' } },
];
// What the stub does with the TARGET request (all other requests: normal):
// BEHAVIOURS in rules.mjs. Modes: none | cancel/eof when the target request
// arrives (@request) | after its headers (@body), @body only where the tool
// waits for that body (rules.mjs targetBodyAwaited).
const LONG_ID = 'L'.repeat(512);
const IDS = QUICK ? [1, ''] : [0, '', 1, LONG_ID];
const idLabel = (id) => (id === LONG_ID ? 'long' : JSON.stringify(id));

function buildMatrix() {
  const out = [];
  for (const t of TOOLS) {
    for (const target of t.targets || [1]) {
      const role = ROLES[`${t.tool}${t.variant ? `[${t.variant}]` : ''}`][target];
      for (const behaviour of ALL_BEHAVIOURS) {
        for (const mode of MODES) {
          if (REDIRECT_202.has(behaviour) && (role !== 'enqueue POST' || mode !== 'none')) continue;
          if (mode.endsWith('@body') && !targetBodyAwaited(role, behaviour)) continue;
          for (const id of IDS) {
            const name = `${t.tool}${t.variant ? `[${t.variant}]` : ''} req#${target} ${behaviour} ${mode} id=${idLabel(id)}`;
            if (FILTER && !FILTER.test(name)) continue;
            out.push({ name, tool: t.tool, variant: t.variant || null, args: t.args, target, behaviour, mode, id });
          }
        }
      }
    }
  }
  return out;
}

// ── stub server ──────────────────────────────────────────────────────────
// An ephemeral port from the kernel: a fixed range collides with another
// harness run on the same machine (seen on cat-bed: a concurrent review run).
async function listen(server) {
  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => { server.off('error', rej); res(); });
  });
  return server.address().port;
}

/**
 * Scripted stub. `trigger()` is awaited at the scenario's trigger point
 * (target request arrived / its headers sent); the harness resolves it after
 * sending the cancel or EOF.
 */
async function startStub(scn, trigger) {
  const requests = [];
  const sockets = new Set();
  const t0 = Date.now();
  let stubUrl;
  const server = createServer(async (req, res) => {
    const arrived = Date.now();
    const chunks = [];
    try { for await (const c of req) chunks.push(c); } catch { return; }
    const body = Buffer.concat(chunks);
    const idx = requests.length + 1;
    const entry = { i: idx, method: req.method, path: req.url, hash: sha(body), bytes: body.length, t: arrived - t0, at: arrived, closed: false };
    requests.push(entry);
    let onClosed;
    entry.closedP = new Promise((r) => { onClosed = r; });
    res.on('close', () => { entry.closed = true; onClosed(); });
    const isTarget = idx === scn.target;
    let behaviour = isTarget ? scn.behaviour : 'normal';
    // Behaviours that also shape the retry of the target request.
    if (scn.behaviour === 'http500-always' && idx >= scn.target) behaviour = 'http500';
    if (scn.behaviour === 'http401-then-stalled-headers') {
      if (idx === scn.target) behaviour = 'http401';
      else if (idx === scn.target + 1) behaviour = 'stalled-headers';
    }
    const redirect = REDIRECT_202.get(scn.behaviour);
    if (redirect && isTarget) {
      res.writeHead(redirect, { location: '/api/v1/video/' });
      res.end();
      return;
    }
    if (redirect && req.url === '/api/v1/video/') behaviour = 'accepted-no-job-id';
    // 303 See Other on the target; the GET it leads to answers 503 + Retry-After.
    if (scn.behaviour === 'see-other-then-503' && req.url.startsWith('/see-other/')) behaviour = 'http503-retry-after';
    // 303 See Other on the target; the GET it leads to answers 200 with a JSON
    // body that is NOT the answer to the POST (no job id, no data): the POST
    // itself was never accepted (review round 4, must-fix 2).
    if (scn.behaviour === 'see-other-then-200' && req.url.startsWith('/see-other-ok/')) behaviour = 'json200-unrelated';
    const phase = isTarget && scn.mode !== 'none' ? scn.mode.split('@')[1] : null;
    if (phase === 'request') await trigger(entry);
    const send = (status, headers, payload, { hook, stall, slowMs } = {}) => {
      res.writeHead(status, headers);
      const half = Math.max(1, Math.floor(payload.length / 2));
      res.write(payload.subarray(0, half));
      (async () => {
        if (hook) { await sleepReal(20); await hook(); }
        if (stall) return;
        if (slowMs) await sleepReal(slowMs);
        if (!res.destroyed) res.end(payload.subarray(half));
      })();
    };
    const bodyHook = phase === 'body' ? () => trigger(entry) : null;
    const normal = normalResponse(req.method, req.url, body, stubUrl);
    const asPayload = (r) => (r.bytes ? r.bytes : Buffer.from(JSON.stringify(r.json)));
    const ctype = (r) => ({ 'content-type': r.bytes ? 'application/octet-stream' : 'application/json' });
    switch (behaviour) {
      case 'normal': return send(normal.status, ctype(normal), asPayload(normal), { hook: bodyHook });
      case 'http400': return send(400, { 'content-type': 'application/json' }, Buffer.from(JSON.stringify({ error: 'Bad request' })), { hook: bodyHook });
      case 'http401': return send(401, { 'content-type': 'application/json' }, Buffer.from(JSON.stringify({ error: 'Invalid API key.' })), { hook: bodyHook });
      case 'http500': return send(500, { 'content-type': 'application/json' }, Buffer.from(JSON.stringify({ error: 'boom' })), { hook: bodyHook });
      case 'http429': return send(429, { 'content-type': 'application/json' }, Buffer.from(JSON.stringify({ error: 'Rate limit exceeded.', limit: 60, retryAfterMs: 1500 })), { hook: bodyHook });
      case 'http429-retry-after': return send(429, { 'content-type': 'application/json', 'retry-after': '2' }, Buffer.from(JSON.stringify({ error: 'Rate limit exceeded.', limit: 60 })), { hook: bodyHook });
      case 'http503-retry-after': return send(503, { 'content-type': 'application/json', 'retry-after': '1' }, Buffer.from(JSON.stringify({ error: 'busy' })), {});
      case 'see-other-then-503': res.writeHead(303, { location: `/see-other${req.url}` }); res.end(); return undefined;
      case 'see-other-then-200': res.writeHead(303, { location: `/see-other-ok${req.url}` }); res.end(); return undefined;
      case 'json200-unrelated': return send(200, { 'content-type': 'application/json' }, Buffer.from(JSON.stringify({ async: false, status: 'not_supported' })), {});
      case 'accepted-no-job-id': return send(202, { 'content-type': 'application/json' }, Buffer.from(JSON.stringify({ status: 'queued' })), { hook: bodyHook });
      case 'http503-stalled-body': return send(503, { 'content-type': 'application/json' }, Buffer.from(JSON.stringify({ error: 'busy' })), { hook: bodyHook, stall: true });
      case 'stalled-body': return send(normal.status, ctype(normal), asPayload(normal), { hook: bodyHook, stall: true });
      case 'slow-body': return send(normal.status, ctype(normal), asPayload(normal), { hook: bodyHook, slowMs: real(150_000) });
      case 'stalled-headers': return undefined; // never answers; destroyed at the end
      case 'reset': req.socket.destroy(); return undefined;
      case 'redirect': res.writeHead(307, { location: `/r${req.url}` }); res.end(); return undefined;
      default: throw new Error(behaviour);
    }
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  const port = await listen(server);
  stubUrl = `http://127.0.0.1:${port}`;
  return {
    url: stubUrl,
    requests,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

// How long a held target response waits for the server to close it after a
// cancel: 500 ms real = 50 s virtual. The request's 120 s deadline (1.2 s
// real) started before the trigger, so the hold must end well before it,
// also on a loaded machine, or a server that ignores the cancel times out on
// one side only (a timing finding, not a behaviour difference). A server that
// honours the cancel closes the response within milliseconds.
const CANCEL_HOLD_MS = 500;
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

// ── one server process ───────────────────────────────────────────────────
function spawnImpl(entry, stubUrl, cwd) {
  const child = spawn(process.execPath, ['--import', TIMEWARP_URL, ...PRELOAD_ARGS, entry], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PAGEBOLT_API_KEY: 'pf_test_key',
      PAGEBOLT_BASE_URL: stubUrl,
      ELEVENLABS_API_KEY: 'sk_' + 'a1b2c3d4'.repeat(6),
      PAGEBOLT_DIFF_TIMEWARP: String(K),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = [];
  const waiters = [];
  let buf = '';
  let stderr = '';
  let exitedAt = null;
  let exit = null;
  child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch { m = { unparsable: line.slice(0, 200) }; }
      m.__at = Date.now();
      messages.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
    }
  });
  child.stdin.on('error', () => {});
  const exited = new Promise((r) => child.on('exit', (code, signal) => { exitedAt = Date.now(); exit = { code, signal }; r(); }));
  const send = (obj) => { child.stdin.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n'); };
  const waitFor = (pred, ms) => new Promise((resolve) => {
    const found = messages.find(pred);
    if (found) return resolve(found);
    const w = { pred, resolve };
    waiters.push(w);
    setTimeout(() => { const i = waiters.indexOf(w); if (i !== -1) { waiters.splice(i, 1); resolve(null); } }, ms);
  });
  const isResponse = (id) => (m) => m.id === id && ('result' in m || 'error' in m);
  return {
    child, messages, send, waitFor, isResponse, exited,
    exitedAt: () => exitedAt,
    exit: () => exit,
    stderr: () => stderr,
    async init() {
      send({ jsonrpc: '2.0', id: '__init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'diff', version: '0' } } });
      const r = await waitFor(isResponse('__init'), 10_000);
      if (!r) throw new Error(`initialize timed out: ${stderr}`);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    },
    async eofAndWaitExit(ms) {
      const at = Date.now();
      child.stdin.end();
      await Promise.race([exited, sleepReal(ms)]);
      return exitedAt ? exitedAt - at : null;
    },
    kill() { if (!exitedAt) child.kill('SIGKILL'); return exited; },
  };
}

const LIMIT_MS = 8000; // real; > the longest legitimate wait (undici's 300 s body timeout = 3 s real)
const SETTLE_MS = 800; // real, after a cancel/EOF (80 s virtual)
const EXIT_WAIT_MS = 1500; // real

function normaliseOutcome(msg, cwd, stubUrl) {
  if (!msg) return { kind: 'none' };
  const s = (v) => JSON.parse(JSON.stringify(v).split(cwd).join('<CWD>').split(stubUrl).join('<STUB>'));
  if ('error' in msg) return { kind: 'error', code: msg.error.code, message: s(msg.error.message) };
  return { kind: 'result', isError: msg.result.isError === true, content: s(msg.result.content || null) };
}

function listFiles(cwd) {
  return readdirSync(cwd).sort().map((f) => {
    const p = join(cwd, f);
    return { name: f, hash: sha(readFileSync(p)), mtime: statSync(p).mtimeMs };
  });
}

async function runImpl(implName, scn) {
  const cwd = mkdtempSync(join(tmpdir(), `pb-diff-${implName}-`));
  let release;
  let triggeredAt = null;
  let triggered;
  const triggeredP = new Promise((r) => { triggered = r; });
  const go = new Promise((r) => { release = r; });
  let held = null; // the stub entry whose response is held at the trigger
  const trigger = async (entry) => {
    if (triggeredAt == null) { triggeredAt = Date.now(); held = entry; triggered(); }
    await go;
  };
  const stub = await startStub(scn, trigger);
  const srv = spawnImpl(IMPLS[implName], stub.url, cwd);
  const rec = { requests: [], outcome: { kind: 'none' }, files: [], triggeredAt: null, exit: null, exitMs: null, notes: [], messagesAfterTrigger: 0 };
  try {
    await srv.init();
    srv.send({ jsonrpc: '2.0', id: scn.id, method: 'tools/call', params: { name: scn.tool, arguments: scn.args } });
    let response = null;
    if (scn.mode === 'none') {
      response = await srv.waitFor(srv.isResponse(scn.id), LIMIT_MS);
      await sleepReal(150);
      // Responses still connected after the server answered (a discarded or
      // abandoned body nobody closed).
      if (response) rec.openAfterAnswer = stub.requests.filter((q) => !q.closed).map((q) => `${q.method} ${q.path}`);
      rec.exitMs = await srv.eofAndWaitExit(EXIT_WAIT_MS);
    } else {
      const fired = await Promise.race([triggeredP.then(() => true), srv.waitFor(srv.isResponse(scn.id), LIMIT_MS).then(() => false)]);
      if (!fired) {
        // Answered before the trigger point: no cancel / EOF was sent.
        rec.notes.push('answered before the trigger point');
        rec.answeredBeforeTrigger = true;
        release();
        response = srv.messages.find(srv.isResponse(scn.id)) || null;
        rec.exitMs = await srv.eofAndWaitExit(EXIT_WAIT_MS);
      } else {
        const seenBefore = srv.messages.length;
        rec.triggerSentAt = Date.now();
        if (scn.mode.startsWith('cancel')) {
          srv.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: scn.id, reason: 'diff' } });
          // The held response is released only once the server closed it (it
          // acted on the cancel) or after CANCEL_HOLD_MS (it did not): so a
          // server that honours cancels can never see the held answer, and its
          // request count at the cancel is exactly the target (no grace window).
          await Promise.race([held ? held.closedP : Promise.resolve(), sleepReal(CANCEL_HOLD_MS)]);
          rec.heldClosedByServer = !!(held && held.closed);
          rec.releasedAt = Date.now();
          release();
          await sleepReal(SETTLE_MS);
          response = srv.messages.find(srv.isResponse(scn.id)) || null;
          rec.messagesAfterTrigger = srv.messages.slice(seenBefore).length;
          rec.exitMs = await srv.eofAndWaitExit(EXIT_WAIT_MS);
        } else {
          // stdin EOF drains: the call in flight finishes (bounded by its own
          // deadlines, <= LIMIT_MS real) and is answered, then the process exits.
          const at = Date.now();
          srv.child.stdin.end();
          await sleepReal(30);
          rec.releasedAt = Date.now();
          release();
          await Promise.race([srv.exited, sleepReal(LIMIT_MS)]);
          rec.exitMs = srv.exitedAt() ? srv.exitedAt() - at : null;
          await sleepReal(100);
          response = srv.messages.find(srv.isResponse(scn.id)) || null;
          rec.messagesAfterTrigger = srv.messages.slice(seenBefore).length;
        }
      }
    }
    rec.outcome = normaliseOutcome(response, cwd, stub.url);
    // An answer that did not wait for the rest of the held-back response (it
    // arrived before the stub released it, e.g. a tool that does not read the
    // body) raced the cancel/EOF legitimately: MCP allows a response to cross
    // a cancel. Any HTTP request or file after the trigger is still checked.
    rec.answeredBeforeTrigger = !!(response && rec.releasedAt && response.__at <= rec.releasedAt);
    rec.requests = stub.requests.map((r) => ({ method: r.method, path: r.path.replace(stub.url, ''), hash: r.hash, t: r.t, at: r.at }));
    rec.files = listFiles(cwd);
    rec.triggeredAt = triggeredAt;
  } catch (err) {
    rec.notes.push(`harness error: ${err.message}`);
  } finally {
    release();
    rec.exit = srv.exit(); // before kill(): only an exit of its own counts
    await srv.kill();
    await stub.close();
    rec.stderr = srv.stderr().slice(0, 500);
    rmSync(cwd, { recursive: true, force: true });
  }
  return rec;
}

// ── message-size scenarios (sequential: large buffers) ───────────────────
// No size limit on either side any more: every row must be SAME.
const MiB = 1024 * 1024;
function escapeAll(s) {
  const parts = new Array(s.length);
  for (let i = 0; i < s.length; i++) parts[i] = `\\u${s.charCodeAt(i).toString(16).padStart(4, '0')}`;
  return parts.join('');
}
function ogLine({ id, html, escapeHtml = false, meta = null }) {
  const h = escapeHtml ? `"${escapeAll(html)}"` : JSON.stringify(html);
  const m = meta == null ? '' : `,"_meta":{"pad":${JSON.stringify(meta)}}`;
  return `{"jsonrpc":"2.0","method":"tools/call","params":{"name":"create_og_image"${m},"arguments":{"html":${h}}},"id":${JSON.stringify(id)}}`;
}
const SIZES = [
  { name: 'size 1 KB', line: () => ogLine({ id: 51, html: 'a'.repeat(1000) }), id: 51 },
  { name: 'size 9.9 MiB', line: () => ogLine({ id: 52, html: 'a'.repeat(Math.floor(9.9 * MiB) - 200) }), id: 52 },
  { name: 'size 18.9 MiB (3.1 MB body, every char \\u-escaped)', line: () => ogLine({ id: 53, html: 'a'.repeat(3_145_700), escapeHtml: true }), id: 53 },
  { name: 'size 30.9 MiB (5 MiB body, every char \\u-escaped)', line: () => ogLine({ id: 54, html: 'a'.repeat(5 * MiB - 40), escapeHtml: true }), id: 54 },
  { name: 'size 32.6 MB (5 MiB body \\u-escaped + _meta; reviewer round 3)', line: () => ogLine({ id: 55, html: 'a'.repeat(5 * MiB - 64), escapeHtml: true, meta: 'm'.repeat(1_100_000) }), id: 55 },
  { name: 'size 33 MB export_sequence save:false (\\u-escaped note; no HTTP request)', line: () => `{"jsonrpc":"2.0","id":56,"method":"tools/call","params":{"name":"export_sequence","arguments":{"name":"S","save":false,"steps":[{"action":"navigate","url":"https://example.com","note":"${escapeAll('n'.repeat(5_500_000))}"}]}}}`, id: 56 },
  { name: 'size 64 MiB', line: () => ogLine({ id: LONG_ID, html: 'a'.repeat(64 * MiB) }), id: LONG_ID },
];

async function runSize(implName, sc) {
  const cwd = mkdtempSync(join(tmpdir(), `pb-diff-${implName}-`));
  const stub = await startStub({ target: 0, behaviour: 'normal', mode: 'none' }, async () => {});
  const srv = spawnImpl(IMPLS[implName], stub.url, cwd);
  const rec = { requests: [], outcome: { kind: 'none' }, ping: false, exit: null, exitMs: null, notes: [] };
  try {
    await srv.init();
    srv.send(sc.line());
    const r = await srv.waitFor(srv.isResponse(sc.id), 240_000);
    // Compared by digest: an export_sequence answer echoes megabytes.
    const o = normaliseOutcome(r, cwd, stub.url);
    rec.outcome = { kind: o.kind, isError: o.isError, code: o.code, digest: sha(Buffer.from(JSON.stringify(o))), head: JSON.stringify(o).slice(0, 160) };
    srv.send({ jsonrpc: '2.0', id: 'ping', method: 'ping' });
    rec.ping = !!(await srv.waitFor(srv.isResponse('ping'), 30_000));
    rec.requests = stub.requests.map((q) => ({ method: q.method, path: q.path, hash: q.hash, bytes: q.bytes }));
    rec.exitMs = await srv.eofAndWaitExit(EXIT_WAIT_MS);
  } catch (err) {
    rec.notes.push(`harness error: ${err.message}`);
  } finally {
    rec.exit = srv.exit();
    await srv.kill();
    await stub.close();
    rec.stderr = srv.stderr().slice(0, 300);
    rmSync(cwd, { recursive: true, force: true });
  }
  return rec;
}

// ── runner ───────────────────────────────────────────────────────────────
async function pool(items, n, fn) {
  const results = new Array(items.length);
  let next = 0;
  let done = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
      done++;
      if (done % 50 === 0 || done === items.length) process.stderr.write(`  ${done}/${items.length}\n`);
    }
  }));
  return results;
}

const isBad = (r) => r.c.status !== 'SAME' && r.c.status !== 'DOCUMENTED';

function mdReport(rows, sizeRows, started) {
  const all = [...rows, ...sizeRows];
  const count = (pred) => all.filter(pred).length;
  const lines = [];
  lines.push(`# Differential matrix: ${BASE_LABEL} vs HEAD over real stdio`);
  if (PRELOAD) lines.push('', `Both servers preloaded with \`${PRELOAD}\`.`);
  lines.push('');
  lines.push(`Generated by \`npm run test:differential\` (scripts/differential/run.mjs) at HEAD ${process.env.PAGEBOLT_DIFF_HEAD || ''}; ${new Date(started).toISOString()}; ${((Date.now() - started) / 1000).toFixed(0)} s; timers x${K} in both servers. Base verified: ${BASE_LABEL.startsWith('npm') ? `src/index.mjs sha256 ${PUBLISHED_SRC_SHA256.slice(0, 16)}... (npm tarball 1.17.1)` : `commit ${BASE_COMMIT}, src/index.mjs sha256 ${BASE_SRC_SHA256.slice(0, 16)}..., SDK 1.26.0`}.`);
  lines.push('');
  lines.push(`Scenarios: **${all.length}** (${rows.length} tool-call scenarios + ${sizeRows.length} message-size scenarios). SAME **${count((r) => r.c.status === 'SAME')}**, DOCUMENTED **${count((r) => r.c.status === 'DOCUMENTED')}**, DIFF **${count((r) => r.c.status.startsWith('DIFF'))}**, INVARIANT **${count((r) => r.c.status === 'INVARIANT' || r.c.status === 'DIFF+INVARIANT')}**, INVALID **${count((r) => r.c.status === 'INVALID')}**. Every first-pass failure counts, even when a re-run passes (re-runs are listed as evidence).`);
  lines.push('');
  lines.push('Dimensions: 21 tool variants (record_video async / sync / async+download) x target request (1st; for record_video async also the poll and the download) x behaviour {' + BEHAVIOURS.join(', ') + '} x mode {' + MODES.join(', ') + '} (@body only where the answer has a body) x request id {' + IDS.map(idLabel).join(', ') + '}; plus async enqueue redirects ending in 202 without a job ID (mode none) and message sizes.');
  lines.push('');
  lines.push('## Documented differences (exact rows: scripts/differential/rules.mjs)');
  for (const [k, v] of Object.entries(RULES)) lines.push(`- **${k}** (${count((r) => r.c.rules.includes(k))} scenarios): ${v}`);
  lines.push('- stdin EOF (eof@request, eof@body): no rule of its own. HEAD drains like base; the table lists eof modes only where it lists mode none.');
  lines.push('- Not compared: request headers (User-Agent is `pagebolt-mcp/<version>` on HEAD), `structuredContent` (HEAD only), progress notifications (no progressToken is sent).');
  lines.push('');
  lines.push('## Base success -> HEAD error');
  lines.push('');
  const flips = rows.filter((r) => r.b.outcome.kind === 'result' && !r.b.outcome.isError && (r.h.outcome.kind !== 'result' || r.h.outcome.isError));
  const byRule = {};
  for (const r of flips) { const k = r.c.rules.join(',') || r.c.status; byRule[k] = (byRule[k] || 0) + 1; }
  lines.push(Object.keys(byRule).length ? Object.entries(byRule).map(([k, n]) => `- ${k}: ${n}`).join('\n') : 'None.');
  lines.push('');
  lines.push('## By behaviour x mode (SAME / DOCUMENTED / DIFF / INVARIANT / INVALID)');
  lines.push('');
  lines.push(`| behaviour | ${MODES.join(' | ')} |`);
  lines.push(`|---|${MODES.map(() => '---').join('|')}|`);
  for (const b of ALL_BEHAVIOURS) {
    const cells = MODES.map((m) => {
      const rs = rows.filter((r) => r.s.behaviour === b && r.s.mode === m);
      if (!rs.length) return '-';
      const n = (p) => rs.filter(p).length;
      return `${n((r) => r.c.status === 'SAME')}/${n((r) => r.c.status === 'DOCUMENTED')}/${n((r) => r.c.status === 'DIFF')}/${n((r) => r.c.status.includes('INVARIANT'))}/${n((r) => r.c.status === 'INVALID')}`;
    });
    lines.push(`| ${b} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  lines.push('## Message sizes');
  lines.push('');
  lines.push('| scenario | status | base | HEAD |');
  lines.push('|---|---|---|---|');
  for (const r of sizeRows) {
    const show = (x) => `${x.outcome.kind}${x.outcome.code ? ` ${x.outcome.code}` : ''}${x.outcome.isError ? ' (isError)' : ''} ${x.outcome.digest || ''}, ${x.requests.length} req${x.requests[0] ? ` (${x.requests[0].bytes} B)` : ''}, ping ${x.ping ? 'ok' : 'NO'}`;
    lines.push(`| ${r.s.name} | ${r.c.status} | ${show(r.b)} | ${show(r.h)} |`);
  }
  lines.push('');
  lines.push('## POST counts for the retry / redirect / acceptance cases (mode none, first id)');
  lines.push('');
  lines.push('Base behaviour is recorded as-is; HEAD\'s non-GET requests must be a prefix of base\'s.');
  lines.push('');
  lines.push('| scenario | base POSTs | HEAD POSTs | base requests | base outcome | HEAD outcome |');
  lines.push('|---|---|---|---|---|---|');
  const firstId = IDS[0];
  const focus = rows.filter((r) => r.s.mode === 'none' && r.s.id === firstId && (
    REDIRECT_202.has(r.s.behaviour) || r.s.behaviour === 'see-other-then-503' || r.s.behaviour === 'see-other-then-200'
    || (r.s.tool === 'record_video' && r.s.target === 1 && /^(http429|http429-retry-after|accepted-no-job-id|stalled-body|slow-body|http500-always)$/.test(r.s.behaviour))
    || r.s.behaviour === 'http503-stalled-body'
    || (r.s.name.startsWith('record_video[async+download] req#3') && /^(stalled-body|slow-body|stalled-headers|http503-stalled-body)$/.test(r.s.behaviour))));
  const posts = (x) => x.requests.filter((q) => q.method === 'POST').length;
  const brief = (o) => (o.kind === 'result' ? `${o.isError ? 'error: ' : ''}${String((o.content && o.content[0] && o.content[0].text) || (o.content && o.content[0] && o.content[0].type) || '').split('\n')[0].slice(0, 90)}` : o.kind === 'error' ? `JSON-RPC ${o.code}` : 'no response');
  for (const r of focus) {
    lines.push(`| ${r.s.name} | ${posts(r.b)} | ${posts(r.h)}${posts(r.h) > posts(r.b) ? ' **MORE**' : ''} | ${r.b.requests.map((q) => `${q.method} ${q.path}`).join(', ').slice(0, 160)} | ${brief(r.b.outcome).replace(/\|/g, '/')} | ${brief(r.h.outcome).replace(/\|/g, '/')} |`);
  }
  const bad = all.filter(isBad);
  lines.push('');
  lines.push(`## Undocumented differences, invariant failures and invalid scenarios (${bad.length})`);
  lines.push('');
  if (!bad.length) lines.push('None.');
  for (const r of bad.slice(0, 300)) {
    const reruns = r.reruns ? ` (re-runs: ${r.reruns.join(', ')})` : '';
    lines.push(`- \`${r.s.name}\` **${r.c.status}**${reruns}: ${[...r.c.invariants, ...r.c.why].join(' ; ').replace(/\n/g, ' ').slice(0, 700)}`);
  }
  if (bad.length > 300) lines.push(`- ... ${bad.length - 300} more in ${JSON_OUT}`);
  return lines.join('\n') + '\n';
}

const slim = (x) => ({ requests: x.requests.map(reqKey), outcome: x.outcome, files: (x.files || []).map((f) => `${f.name} ${f.hash}`), exit: x.exit, exitMs: x.exitMs, notes: x.notes, ...(x.stderr ? { stderr: x.stderr } : {}) });

async function main() {
  checkBase();
  const started = Date.now();
  const matrix = SIZES_ONLY ? [] : buildMatrix();
  console.error(`differential: ${matrix.length} tool-call scenarios, concurrency ${CONCURRENCY}, base ${BASE_DIR}, head ${IMPLS.head}${PRELOAD ? `, preload ${PRELOAD}` : ''}`);
  const runPair = async (s) => {
    const [b, h] = await Promise.all([runImpl('base', s), runImpl('head', s)]);
    return { s, b, h, c: classify(s, b, h, { limitMs: LIMIT_MS }) };
  };
  const rows = await pool(matrix, CONCURRENCY, runPair);
  // Evidence only: every failing row is re-run twice at low concurrency and
  // the re-run statuses are reported, but the FIRST failure stands.
  const idx = rows.map((r, i) => (isBad(r) ? i : -1)).filter((i) => i !== -1);
  if (idx.length) {
    console.error(`re-running ${idx.length} failing rows twice (evidence; the first failure is kept)`);
    for (let round = 0; round < 2; round++) {
      const again = await pool(idx.map((i) => rows[i].s), Math.min(4, CONCURRENCY), runPair);
      idx.forEach((i, k) => { (rows[i].reruns = rows[i].reruns || []).push(again[k].c.status); });
    }
  }
  const sizeRows = [];
  if (!NO_SIZES) {
    for (const sc of SIZES.filter((x) => !FILTER || FILTER.test(x.name))) {
      process.stderr.write(`  ${sc.name}\n`);
      const b = await runSize('base', sc);
      const h = await runSize('head', sc);
      sizeRows.push({ s: { name: sc.name }, b, h, c: classifySize(b, h) });
    }
  }
  mkdirSync(dirname(REPORT), { recursive: true });
  writeFileSync(REPORT, mdReport(rows, sizeRows, started));
  writeFileSync(JSON_OUT, JSON.stringify([...rows, ...sizeRows].map((r) => ({ name: r.s.name, status: r.c.status, rules: r.c.rules, invariants: r.c.invariants, why: r.c.why, reruns: r.reruns, base: slim(r.b), head: slim(r.h) })), null, 1));
  if (FIXTURE_OUT) writeFileSync(FIXTURE_OUT, JSON.stringify(rows.map((r) => ({ s: r.s, b: r.b, h: r.h, status: r.c.status, rules: r.c.rules })), null, 1) + '\n');
  const all = [...rows, ...sizeRows];
  const bad = all.filter(isBad);
  const n = (st) => all.filter((r) => r.c.status === st).length;
  const summary = `differential: ${all.length} scenarios; SAME ${n('SAME')}, DOCUMENTED ${n('DOCUMENTED')} (${Object.keys(RULES).map((k) => `${k} ${all.filter((r) => r.c.rules.includes(k)).length}`).join(', ')}), DIFF ${n('DIFF')}, INVARIANT ${n('INVARIANT') + n('DIFF+INVARIANT')}, INVALID ${n('INVALID')}. Report: ${REPORT}`;
  console.log(summary);
  process.exit(bad.length ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(2); });
