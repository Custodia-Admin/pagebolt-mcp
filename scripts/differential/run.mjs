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
//
// For every scenario both servers are spawned over REAL stdio (node <entry>),
// each against its own scripted local PageBolt stub on 127.0.0.1:39800-39899,
// with timers compressed by the same factor (timewarp.mjs, x100: the 120 s
// request deadline = 1.2 s real). The harness records per server: every HTTP
// request (method, path, sha256 of the body), the JSON-RPC outcome for the
// request id, the files written in its working directory, what happened after
// a cancel or stdin EOF, and whether the process exits after stdin EOF.
// stdin EOF drains (as on base): the in-flight call must finish exactly as
// with stdin open, so eof@* scenarios are compared like mode none.
//
// Then it classifies each scenario: SAME, DOCUMENTED (a difference listed in
// RULES below) or DIFF, and checks hard invariants on this tree (HEAD) only:
// never more POSTs than base, no HTTP request and no file after a cancel,
// no response after a cancel, an answer for the call in flight at stdin EOF,
// process exit after stdin EOF (promptly when idle, after draining otherwise).
//
// Options: --quick (ids 1 and '' only), --filter <regex on scenario name>,
//   --concurrency N (default 10), --sizes-only, --no-sizes,
//   --report <md path> (default .notes/differential-matrix.md),
//   --json <path> (default .notes/differential-results.json)
// Exit code 1 when any DIFF or HEAD invariant failure is found.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
const CONCURRENCY = Number(opt('--concurrency', 8));
const REPORT = resolve(ROOT, opt('--report', '.notes/differential-matrix.md'));
const JSON_OUT = resolve(ROOT, opt('--json', '.notes/differential-results.json'));
const SIZES_ONLY = flag('--sizes-only');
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
  if (version !== '1.26.0') {
    console.error(`base SDK is ${version}, expected 1.26.0`);
    process.exit(2);
  }
}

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
    case 'POST /api/v1/sequence': return ok({ outputs: [{ type: 'screenshot', name: 's', data: PNG, format: 'png', size_bytes: 7, step_index: 1 }], steps_completed: 2, total_steps: 2, total_duration_ms: 5, usage: { outputs_charged: 1, remaining: 99 } });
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
    case 'POST /api/v1/act': return ok({ status: 'success', goal: 'Find pricing', steps_taken: 1, final_url: 'https://example.com/pricing', trace: [{ step: 1, action: 'click', target: '#p', result: 'ok' }], usage: { act_cost: 3, remaining: 9 } });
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
// What the stub does with the TARGET request (all other requests: normal).
const BEHAVIOURS = ['normal', 'http400', 'http500', 'http500-always', 'http401-then-stalled-headers', 'http429', 'http429-retry-after', 'see-other-then-503', 'accepted-no-job-id', 'http503-stalled-body', 'stalled-body', 'slow-body', 'stalled-headers', 'reset', 'redirect'];
const HAS_BODY = new Set(['normal', 'http400', 'http500', 'http500-always', 'http401-then-stalled-headers', 'http429', 'http429-retry-after', 'accepted-no-job-id', 'http503-stalled-body', 'stalled-body', 'slow-body']);
// none | cancel/eof when the target request arrives (@request) | after its headers (@body)
const MODES = ['none', 'cancel@request', 'cancel@body', 'eof@request', 'eof@body'];
const LONG_ID = 'L'.repeat(512);
const IDS = QUICK ? [1, ''] : [0, '', 1, LONG_ID];
const idLabel = (id) => (id === LONG_ID ? 'long' : JSON.stringify(id));

function buildMatrix() {
  const out = [];
  for (const t of TOOLS) {
    for (const target of t.targets || [1]) {
      for (const behaviour of BEHAVIOURS) {
        for (const mode of MODES) {
          if (mode.endsWith('@body') && !HAS_BODY.has(behaviour)) continue;
          for (const id of IDS) {
            const name = `${t.tool}${t.variant ? `[${t.variant}]` : ''} req#${target} ${behaviour} ${mode} id=${idLabel(id)}`;
            if (FILTER && !FILTER.test(name)) continue;
            out.push({ name, tool: t.tool, args: t.args, target, behaviour, mode, id });
          }
        }
      }
    }
  }
  return out;
}

// ── stub server ──────────────────────────────────────────────────────────
let nextPort = 39800;
async function listen(server) {
  for (let tries = 0; tries < 100; tries++) {
    const port = nextPort;
    nextPort = nextPort >= 39899 ? 39800 : nextPort + 1;
    const ok = await new Promise((res) => {
      const onErr = () => res(false);
      server.once('error', onErr);
      server.listen(port, '127.0.0.1', () => { server.off('error', onErr); res(true); });
    });
    if (ok) return port;
  }
  throw new Error('no free port in 39800-39899');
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
    res.on('close', () => { entry.closed = true; });
    const isTarget = idx === scn.target;
    let behaviour = isTarget ? scn.behaviour : 'normal';
    // Behaviours that also shape the retry of the target request.
    if (scn.behaviour === 'http500-always' && idx >= scn.target) behaviour = 'http500';
    if (scn.behaviour === 'http401-then-stalled-headers') {
      if (idx === scn.target) behaviour = 'http401';
      else if (idx === scn.target + 1) behaviour = 'stalled-headers';
    }
    // 303 See Other on the target; the GET it leads to answers 503 + Retry-After.
    if (scn.behaviour === 'see-other-then-503' && req.url.startsWith('/see-other/')) behaviour = 'http503-retry-after';
    const phase = isTarget && scn.mode !== 'none' ? scn.mode.split('@')[1] : null;
    if (phase === 'request') await trigger();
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
    const bodyHook = phase === 'body' ? trigger : null;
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

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

// ── one server process ───────────────────────────────────────────────────
function spawnImpl(entry, stubUrl, cwd) {
  const child = spawn(process.execPath, ['--import', TIMEWARP_URL, entry], {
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
  const exited = new Promise((r) => child.on('exit', () => { exitedAt = Date.now(); r(); }));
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

const LIMIT_MS = 8000; // real; > HEAD's longest legitimate wait (600 s virtual)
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
  const trigger = async () => {
    if (triggeredAt == null) { triggeredAt = Date.now(); triggered(); }
    await go;
  };
  const stub = await startStub(scn, trigger);
  const srv = spawnImpl(IMPLS[implName], stub.url, cwd);
  const rec = { requests: [], outcome: { kind: 'none' }, files: [], afterTrigger: { requests: 0, files: [], messages: 0 }, exitMs: null, notes: [] };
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
        rec.notes.push('trigger point never reached');
        release();
        response = srv.messages.find(srv.isResponse(scn.id)) || null;
        rec.exitMs = await srv.eofAndWaitExit(EXIT_WAIT_MS);
      } else {
        const seenBefore = srv.messages.length;
        rec.triggerSentAt = Date.now();
        if (scn.mode.startsWith('cancel')) {
          srv.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: scn.id, reason: 'diff' } });
          await sleepReal(30);
          rec.releasedAt = Date.now();
          release();
          await sleepReal(SETTLE_MS);
          response = srv.messages.find(srv.isResponse(scn.id)) || null;
          rec.afterTrigger.messages = srv.messages.slice(seenBefore).length;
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
          rec.afterTrigger.messages = srv.messages.slice(seenBefore).length;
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
    if (triggeredAt != null) {
      rec.afterTrigger.requests = stub.requests.filter((r) => r.at > triggeredAt + 15).length;
      rec.afterTrigger.files = rec.files.filter((f) => f.mtime >= triggeredAt).map((f) => f.name);
    }
  } catch (err) {
    rec.notes.push(`harness error: ${err.message}`);
  } finally {
    release();
    await srv.kill();
    await stub.close();
    rec.stderr = srv.stderr().slice(0, 500);
    rmSync(cwd, { recursive: true, force: true });
  }
  return rec;
}

// ── classification ───────────────────────────────────────────────────────
const RULES = {
  GUIDANCE: 'HEAD appends one "How to fix:" item to PageBolt HTTP 401/402/403/429/500-599 errors (content[0] unchanged).',
  CANCEL: 'HEAD honours notifications/cancelled for every request id (incl. 0 and ""): it stops at once (no further HTTP request, no file); base ignores the cancel and keeps working. HEAD requests are a prefix of base requests.',
  BODY_DEADLINE: 'MCP-DIST-6: HEAD applies the 120 s request deadline to response bodies of GETs and error answers (and 600 s to the body of an accepted 2xx POST); base waits for the body (or for undici\'s own body timeout). HEAD requests are a prefix of base requests and HEAD never resubmits an accepted POST.',
  ACCEPTED_NO_RESUBMIT: 'Billing safety: after PageBolt accepted the async video enqueue (2xx) and its response body then failed (base: undici\'s 300 s body timeout) or carried no job id, base fell back to a synchronous render: a second POST and a second billable video. HEAD never resubmits an accepted request: one POST and a clear isError result naming the 2xx and that nothing was resent. HEAD requests are a prefix of base requests with fewer POSTs.',
  DOWNLOAD_IDLE: 'The hosted-video download (record_video async + saveTo) gives up when no bytes arrive for the request timeout (120 s): HEAD returns the hosted URLs with the "could not be downloaded" note and writes no file; base waited for undici\'s 300 s inactivity timeout. Same requests.',
  OVERSIZE: 'HEAD answers a stdio message above its 31 MiB limit with JSON-RPC -32600 (request id, or null when unrecoverable) and sends nothing to the API; base has no limit.',
};

const reqKey = (r) => `${r.method} ${r.path} ${r.hash}`;
const isGuidance = (it) => it && it.type === 'text' && typeof it.text === 'string' && it.text.startsWith('How to fix: ');
const GUIDED = /PageBolt API error \((401|402|403|429|5\d\d)\): /;

function classify(scn, b, h) {
  const out = { status: 'SAME', rules: [], why: [], invariants: [] };
  const bReq = b.requests.map(reqKey);
  const hReq = h.requests.map(reqKey);
  const sameReq = JSON.stringify(bReq) === JSON.stringify(hReq);
  const prefix = hReq.length <= bReq.length && hReq.every((k, i) => k === bReq[i]);
  const bOut = JSON.stringify(b.outcome);
  const hOut = JSON.stringify(h.outcome);
  const filesKey = (r) => JSON.stringify(r.files.map((f) => [f.name, f.hash]));

  // HEAD invariants (independent of base)
  const posts = (r) => r.requests.filter((q) => q.method === 'POST').length;
  if (posts(h) > posts(b)) out.invariants.push(`HEAD sent ${posts(h)} POSTs, base ${posts(b)}`);
  const eof = scn.mode.startsWith('eof');
  if (scn.mode.startsWith('cancel') && !h.notes.includes('trigger point never reached')) {
    if (h.afterTrigger.requests) out.invariants.push(`HEAD sent ${h.afterTrigger.requests} HTTP request(s) after the ${scn.mode.split('@')[0]}`);
    if (h.afterTrigger.files.length) out.invariants.push(`HEAD wrote ${h.afterTrigger.files.join(',')} after the ${scn.mode.split('@')[0]}`);
    if (h.outcome.kind !== 'none' && !h.answeredBeforeTrigger) out.invariants.push(`HEAD answered after the ${scn.mode.split('@')[0]}`);
  }
  if (eof && h.outcome.kind === 'none') out.invariants.push('HEAD did not answer the call in flight at stdin EOF');
  if (h.exitMs == null) out.invariants.push(eof ? `HEAD did not exit within ${LIMIT_MS / 1000} s of stdin EOF (drain)` : 'HEAD did not exit within 1.5 s of stdin EOF');
  if (h.openAfterAnswer && h.openAfterAnswer.length) out.invariants.push(`HEAD left ${h.openAfterAnswer.length} response(s) connected after answering: ${h.openAfterAnswer.join(', ')}`);
  if (h.notes.some((n) => n.startsWith('harness error'))) out.invariants.push(h.notes.join('; '));

  const sameAll = sameReq && bOut === hOut && filesKey(b) === filesKey(h);
  if (sameAll) return finish(out);

  // documented differences
  if (scn.mode.startsWith('cancel') && prefix && h.outcome.kind === 'none') {
    out.rules.push('CANCEL');
    return finish(out, 'DOCUMENTED');
  }
  // stdin EOF drains, so eof@* scenarios get exactly the rules of mode none.
  const noneLike = scn.mode === 'none' || eof;
  if (noneLike && sameReq && filesKey(b) === filesKey(h) && b.outcome.kind === 'result' && h.outcome.kind === 'result') {
    const bc = b.outcome.content || [];
    const hc = h.outcome.content || [];
    if (b.outcome.isError && h.outcome.isError && hc.length === bc.length + 1 && isGuidance(hc[hc.length - 1])
      && JSON.stringify(hc.slice(0, bc.length)) === JSON.stringify(bc) && GUIDED.test(String(bc[0] && bc[0].text))) {
      out.rules.push('GUIDANCE');
      return finish(out, 'DOCUMENTED');
    }
  }
  if (noneLike && prefix && posts(h) < posts(b) && h.outcome.kind === 'result' && h.outcome.isError
    && /accepted the request \(HTTP 2\d\d\)[\s\S]*not resent/.test(JSON.stringify(h.outcome.content))) {
    out.rules.push('ACCEPTED_NO_RESUBMIT');
    return finish(out, 'DOCUMENTED');
  }
  if (noneLike && scn.name.startsWith('record_video[async+download] req#3') && sameReq && !h.files.length
    && h.outcome.kind === 'result' && !h.outcome.isError && /could not be downloaded/.test(JSON.stringify(h.outcome.content))) {
    out.rules.push('DOWNLOAD_IDLE');
    return finish(out, 'DOCUMENTED');
  }
  if (noneLike && ['stalled-body', 'slow-body', 'http503-stalled-body'].includes(scn.behaviour) && prefix
    && h.outcome.kind === 'result' && h.outcome.isError
    && /request timed out after|response body did not arrive/.test(JSON.stringify(h.outcome.content))) {
    out.rules.push('BODY_DEADLINE');
    return finish(out, 'DOCUMENTED');
  }
  if (!sameReq) out.why.push(`requests: base [${bReq.map(shortReq).join(' | ')}] head [${hReq.map(shortReq).join(' | ')}]`);
  if (bOut !== hOut) out.why.push(`outcome: base ${bOut.slice(0, 300)} head ${hOut.slice(0, 300)}`);
  if (filesKey(b) !== filesKey(h)) out.why.push(`files: base ${filesKey(b)} head ${filesKey(h)}`);
  return finish(out, 'DIFF');
}
const shortReq = (k) => k.split(' ').slice(0, 2).join(' ');
function finish(out, status) {
  if (status) out.status = status;
  if (out.invariants.length) out.status = out.status === 'DIFF' ? 'DIFF+INVARIANT' : 'INVARIANT';
  return out;
}

// ── message-size scenarios (sequential: large buffers) ───────────────────
const MiB = 1024 * 1024;
function escapeAll(s) {
  let o = '';
  for (let i = 0; i < s.length; i++) o += `\\u${s.charCodeAt(i).toString(16).padStart(4, '0')}`;
  return o;
}
function ogLine({ id, html, escapeHtml = false, idKey = '"id"', idRaw }) {
  const h = escapeHtml ? `"${escapeAll(html)}"` : JSON.stringify(html);
  const idPart = idRaw !== undefined ? idRaw : JSON.stringify(id);
  return `{"jsonrpc":"2.0","method":"tools/call","params":{"name":"create_og_image","arguments":{"html":${h}}},${idKey}:${idPart}}`;
}
const SIZES = [
  { name: 'size 1 KB', line: () => ogLine({ id: 51, html: 'a'.repeat(1000) }), id: 51 },
  { name: 'size 9.9 MiB', line: () => ogLine({ id: 52, html: 'a'.repeat(Math.floor(9.9 * MiB) - 200) }), id: 52 },
  { name: 'size 18.9 MiB (3.1 MB body, every char \\u-escaped)', line: () => ogLine({ id: 53, html: 'a'.repeat(3_145_700), escapeHtml: true }), id: 53 },
  { name: 'size 30.9 MiB (5 MiB body, every char \\u-escaped)', line: () => ogLine({ id: 54, html: 'a'.repeat(5 * MiB - 40), escapeHtml: true }), id: 54 },
  { name: 'size over limit (32 MiB), id 55', line: () => ogLine({ id: 55, html: 'a'.repeat(32 * MiB) }), id: 55, over: true },
  { name: 'size over limit, 512-char string id last', line: () => ogLine({ id: LONG_ID, html: 'a'.repeat(32 * MiB) }), id: LONG_ID, over: true },
  { name: 'size over limit, escaped "id" key', line: () => ogLine({ id: 57, html: 'a'.repeat(32 * MiB), idKey: '"\\u0069d"' }), id: 57, over: true },
  { name: 'size over limit, id unrecoverable (object)', line: () => ogLine({ html: 'a'.repeat(32 * MiB), idRaw: '{"x":1}' }), id: null, over: true },
];

async function runSize(implName, sc) {
  const cwd = mkdtempSync(join(tmpdir(), `pb-diff-${implName}-`));
  const stub = await startStub({ target: 0, behaviour: 'normal', mode: 'none' }, async () => {});
  const srv = spawnImpl(IMPLS[implName], stub.url, cwd);
  const rec = { requests: [], outcome: { kind: 'none' }, ping: false, exitMs: null, notes: [] };
  try {
    await srv.init();
    srv.send(sc.line());
    const r = await srv.waitFor((m) => (sc.id === null ? (m.id === null && 'error' in m) : srv.isResponse(sc.id)(m)), 30_000);
    rec.outcome = normaliseOutcome(r, cwd, stub.url);
    srv.send({ jsonrpc: '2.0', id: 'ping', method: 'ping' });
    rec.ping = !!(await srv.waitFor(srv.isResponse('ping'), 5000));
    rec.requests = stub.requests.map((q) => ({ method: q.method, path: q.path, hash: q.hash, bytes: q.bytes }));
    rec.exitMs = await srv.eofAndWaitExit(EXIT_WAIT_MS);
  } catch (err) {
    rec.notes.push(`harness error: ${err.message}`);
  } finally {
    await srv.kill();
    await stub.close();
    rec.stderr = srv.stderr().slice(0, 300);
    rmSync(cwd, { recursive: true, force: true });
  }
  return rec;
}

function classifySize(sc, b, h) {
  const out = { status: 'SAME', rules: [], why: [], invariants: [] };
  if (!h.ping) out.invariants.push('HEAD stopped answering ping');
  if (h.exitMs == null) out.invariants.push('HEAD did not exit after stdin EOF');
  if (h.outcome.kind === 'none') out.invariants.push('HEAD sent no response (silence)');
  const same = JSON.stringify(b.requests.map(reqKey)) === JSON.stringify(h.requests.map(reqKey)) && JSON.stringify(b.outcome) === JSON.stringify(h.outcome);
  if (same) return finish(out);
  if (sc.over && h.requests.length === 0 && h.outcome.kind === 'error' && h.outcome.code === -32600) {
    out.rules.push('OVERSIZE');
    return finish(out, 'DOCUMENTED');
  }
  out.why.push(`base ${JSON.stringify(b.outcome).slice(0, 200)} (${b.requests.length} req); head ${JSON.stringify(h.outcome).slice(0, 200)} (${h.requests.length} req)`);
  return finish(out, 'DIFF');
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

function mdReport(rows, sizeRows, started, flaky = 0) {
  const all = [...rows, ...sizeRows];
  const count = (pred) => all.filter(pred).length;
  const lines = [];
  lines.push('# Differential matrix: base 31fb519 (SDK 1.26.0) vs HEAD over real stdio');
  lines.push('');
  lines.push(`Generated by \`npm run test:differential\` (scripts/differential/run.mjs) at HEAD ${process.env.PAGEBOLT_DIFF_HEAD || ''}; ${new Date(started).toISOString()}; ${((Date.now() - started) / 1000).toFixed(0)} s; timers x${K} in both servers.`);
  lines.push('');
  lines.push(`Scenarios: **${all.length}** (${rows.length} tool-call scenarios + ${sizeRows.length} message-size scenarios). SAME **${count((r) => r.c.status === 'SAME')}**, DOCUMENTED **${count((r) => r.c.status === 'DOCUMENTED')}**, DIFF **${count((r) => r.c.status.startsWith('DIFF'))}**, HEAD invariant failures **${count((r) => r.c.invariants.length > 0)}**. Findings are re-run twice at low concurrency and count only if every re-run reproduces them; ${flaky} first-pass findings did not reproduce (timing under load) and are classified by their re-run.`);
  lines.push('');
  lines.push('Dimensions: 21 tool variants (record_video async / sync / async+download) x target request (1st; for record_video async also the poll and the download) x behaviour {' + BEHAVIOURS.join(', ') + '} x mode {' + MODES.join(', ') + '} (@body only where the answer has a body) x request id {' + IDS.map(idLabel).join(', ') + '}; plus message sizes.');
  lines.push('');
  lines.push('## Documented differences');
  for (const [k, v] of Object.entries(RULES)) lines.push(`- **${k}** (${count((r) => r.c.rules.includes(k))} scenarios): ${v}`);
  lines.push('- stdin EOF (eof@request, eof@body): no rule of its own. HEAD drains like base: the call in flight finishes and is answered, its file is written, then the process exits; each eof scenario is compared with base exactly like mode none (same requests, answer and files; only the rules above apply).');
  lines.push('- Not compared: request headers (User-Agent is `pagebolt-mcp/<version>` on HEAD), `structuredContent` (HEAD only), progress notifications (no progressToken is sent).');
  lines.push('');
  lines.push('## By behaviour x mode (SAME / DOCUMENTED / DIFF / invariant failures)');
  lines.push('');
  lines.push(`| behaviour | ${MODES.join(' | ')} |`);
  lines.push(`|---|${MODES.map(() => '---').join('|')}|`);
  for (const b of BEHAVIOURS) {
    const cells = MODES.map((m) => {
      const rs = rows.filter((r) => r.s.behaviour === b && r.s.mode === m);
      if (!rs.length) return '-';
      const n = (p) => rs.filter(p).length;
      return `${n((r) => r.c.status === 'SAME')}/${n((r) => r.c.status === 'DOCUMENTED')}/${n((r) => r.c.status.startsWith('DIFF'))}/${n((r) => r.c.invariants.length > 0)}`;
    });
    lines.push(`| ${b} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  lines.push('## Message sizes');
  lines.push('');
  lines.push('| scenario | status | base | HEAD |');
  lines.push('|---|---|---|---|');
  for (const r of sizeRows) {
    const show = (x) => `${x.outcome.kind}${x.outcome.code ? ` ${x.outcome.code}` : ''}${x.outcome.isError ? ' (isError)' : ''}, ${x.requests.length} req${x.requests[0] ? ` (${x.requests[0].bytes} B)` : ''}, ping ${x.ping ? 'ok' : 'NO'}`;
    lines.push(`| ${r.s.name} | ${r.c.status}${r.c.rules.length ? ` (${r.c.rules.join(',')})` : ''} | ${show(r.b)} | ${show(r.h)} |`);
  }
  lines.push('');
  lines.push('## POST counts for the retry / redirect / acceptance cases (mode none, first id)');
  lines.push('');
  lines.push('Requested by the PR #11 review. Base behaviour is recorded as-is; HEAD must never send more POSTs than base.');
  lines.push('');
  lines.push('| scenario | base POSTs | HEAD POSTs | base requests | base outcome | HEAD outcome |');
  lines.push('|---|---|---|---|---|---|');
  const firstId = IDS[0];
  const focus = rows.filter((r) => r.s.mode === 'none' && r.s.id === firstId && (
    r.s.behaviour === 'see-other-then-503'
    || (r.s.tool === 'record_video' && r.s.target === 1 && /^(http429|http429-retry-after|accepted-no-job-id)$/.test(r.s.behaviour))
    || r.s.behaviour === 'http503-stalled-body'
    || (r.s.name.startsWith('record_video[async+download] req#3') && /^(stalled-body|slow-body|stalled-headers|http503-stalled-body)$/.test(r.s.behaviour))));
  const posts = (x) => x.requests.filter((q) => q.method === 'POST').length;
  const brief = (o) => (o.kind === 'result' ? `${o.isError ? 'error: ' : ''}${String((o.content && o.content[0] && o.content[0].text) || (o.content && o.content[0] && o.content[0].type) || '').split('\n')[0].slice(0, 90)}` : o.kind === 'error' ? `JSON-RPC ${o.code}` : 'no response');
  for (const r of focus) {
    lines.push(`| ${r.s.name} | ${posts(r.b)} | ${posts(r.h)}${posts(r.h) > posts(r.b) ? ' **MORE**' : ''} | ${r.b.requests.map((q) => `${q.method} ${q.path}`).join(', ').slice(0, 160)} | ${brief(r.b.outcome).replace(/\|/g, '/')} | ${brief(r.h.outcome).replace(/\|/g, '/')} |`);
  }
  const bad = all.filter((r) => r.c.status !== 'SAME' && r.c.status !== 'DOCUMENTED');
  lines.push('');
  lines.push(`## Undocumented differences and invariant failures (${bad.length})`);
  lines.push('');
  if (!bad.length) lines.push('None.');
  for (const r of bad.slice(0, 300)) {
    lines.push(`- \`${r.s.name}\` **${r.c.status}**: ${[...r.c.invariants, ...r.c.why].join(' ; ').replace(/\n/g, ' ').slice(0, 700)}`);
  }
  if (bad.length > 300) lines.push(`- ... ${bad.length - 300} more in ${JSON_OUT}`);
  return lines.join('\n') + '\n';
}

async function main() {
  checkBase();
  const started = Date.now();
  const matrix = SIZES_ONLY ? [] : buildMatrix();
  console.error(`differential: ${matrix.length} tool-call scenarios, concurrency ${CONCURRENCY}, base ${BASE_DIR}, head ${IMPLS.head}`);
  const runPair = async (s) => {
    const [b, h] = await Promise.all([runImpl('base', s), runImpl('head', s)]);
    return { s, b, h, c: classify(s, b, h) };
  };
  const rows = await pool(matrix, CONCURRENCY, runPair);
  // Confirmation: timing-sensitive scenarios can misfire under CPU load (timers
  // run x100). Re-run every DIFF/INVARIANT row at low concurrency, twice; a row
  // counts as a finding only if every re-run reproduces it.
  const isBad = (r) => r.c.status !== 'SAME' && r.c.status !== 'DOCUMENTED';
  let flaky = 0;
  for (let round = 0; round < 2; round++) {
    const idx = rows.map((r, i) => (isBad(r) && !r.confirmed ? i : -1)).filter((i) => i !== -1);
    if (!idx.length) break;
    console.error(`confirming ${idx.length} findings (round ${round + 1})`);
    const again = await pool(idx.map((i) => rows[i].s), Math.min(4, CONCURRENCY), runPair);
    idx.forEach((i, k) => {
      if (isBad(again[k])) { if (round === 1) rows[i].confirmed = true; rows[i] = { ...again[k], confirmed: rows[i].confirmed }; } else { flaky++; rows[i] = { ...again[k], flaky: true }; }
    });
  }
  const sizeRows = [];
  if (!NO_SIZES) {
    for (const sc of SIZES.filter((x) => !FILTER || FILTER.test(x.name))) {
      process.stderr.write(`  ${sc.name}\n`);
      const b = await runSize('base', sc);
      const h = await runSize('head', sc);
      sizeRows.push({ s: { name: sc.name }, b, h, c: classifySize(sc, b, h) });
    }
  }
  mkdirSync(dirname(REPORT), { recursive: true });
  writeFileSync(REPORT, mdReport(rows, sizeRows, started, flaky));
  writeFileSync(JSON_OUT, JSON.stringify([...rows, ...sizeRows].map((r) => ({ name: r.s.name, status: r.c.status, rules: r.c.rules, invariants: r.c.invariants, why: r.c.why, base: { requests: r.b.requests.map(reqKey), outcome: r.b.outcome, exitMs: r.b.exitMs, notes: r.b.notes }, head: { requests: r.h.requests.map(reqKey), outcome: r.h.outcome, exitMs: r.h.exitMs, notes: r.h.notes, stderr: r.h.stderr } })), null, 1));
  const all = [...rows, ...sizeRows];
  const bad = all.filter((r) => r.c.status !== 'SAME' && r.c.status !== 'DOCUMENTED');
  const summary = `differential: ${all.length} scenarios; SAME ${all.filter((r) => r.c.status === 'SAME').length}, DOCUMENTED ${all.filter((r) => r.c.status === 'DOCUMENTED').length}, DIFF/INVARIANT ${bad.length}. Report: ${REPORT}`;
  console.log(summary);
  process.exit(bad.length ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(2); });
