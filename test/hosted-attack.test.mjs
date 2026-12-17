// P07 attack tests for the hosted profile (failing-first: run them against the
// stdio profile with PAGEBOLT_ATTACK_MODE=stdio to see each attack succeed on
// the pre-hosted behaviour; see .notes/PROGRESS-hosted.md for the red runs).
//
// A2. No filesystem: under `node --permission` with NO fs-write grant, every
//     hosted tool completes, no write is even attempted and no file appears
//     (the stdio profile writes ./output.pdf from generate_pdf).
// A3. Pinned upstream: the API answers 307 to a second host -> the second host
//     receives nothing; a job's file_url is never fetched (the stdio profile
//     follows the redirect and sends the key to the second host, and downloads
//     file_url with the key).
// A1. Strict schemas: a smuggled saveTo / session_id / async /
//     audioGuide.elevenlabs.apiKey is refused, and nothing is sent upstream.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPageboltServer } from '../src/server.mjs';
import { withServer, stubApi, HOSTED_CALLS, HOSTED_KEY, textOf } from './helpers/hosted.mjs';

const MODE = process.env.PAGEBOLT_ATTACK_MODE || 'hosted';
const SERVER_URL = pathToFileURL(fileURLToPath(new URL('../src/server.mjs', import.meta.url))).href;
const HELPERS_URL = pathToFileURL(fileURLToPath(new URL('./helpers/hosted.mjs', import.meta.url))).href;

// ─── A2: no filesystem under node --permission ───────────────────
test(`A2 [${MODE}]: under node --permission (no fs-write grant) every tool completes and nothing is written`, () => {
  const work = mkdtempSync(join(tmpdir(), 'pb-hosted-nofs-'));
  const scriptDir = mkdtempSync(join(tmpdir(), 'pb-hosted-nofs-script-'));
  const script = join(scriptDir, 'child.mjs');
  writeFileSync(script, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const attempts = [];
    const WRITERS = ['writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'createWriteStream', 'mkdirSync', 'mkdir', 'renameSync', 'rename', 'copyFileSync', 'copyFile', 'symlinkSync', 'linkSync', 'truncateSync', 'unlinkSync', 'rmSync'];
    for (const m of WRITERS) {
      const orig = fs[m];
      if (typeof orig !== 'function') continue;
      fs[m] = function (...a) { attempts.push(m + ' ' + String(a[0])); return orig.apply(this, a); };
    }
    for (const m of ['writeFile', 'appendFile', 'mkdir', 'rename', 'copyFile', 'open']) {
      const orig = fs.promises[m];
      fs.promises[m] = function (...a) {
        if (m !== 'open' || /[wa+]/.test(String(a[1] || 'r'))) attempts.push('promises.' + m + ' ' + String(a[0]));
        return orig.apply(this, a);
      };
    }
    syncBuiltinESMExports();
    const { createPageboltServer } = await import(${JSON.stringify(SERVER_URL)});
    const { stubApi, HOSTED_CALLS } = await import(${JSON.stringify(HELPERS_URL)});
    const { Client } = await import(${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/index.js'))});
    const { InMemoryTransport } = await import(${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/inMemory.js'))});
    const api = stubApi();
    const server = createPageboltServer({
      apiKey: 'pf_live_x', baseUrl: 'http://api.test:3000', mode: ${JSON.stringify(MODE)},
      fetch: async (url, init = {}) => api({ url: String(url), method: init.method || 'GET', headers: init.headers || {} }),
      requestContext: { elevenLabsKey: 'sk_el_test' },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const failed = [];
    for (const [name, args] of HOSTED_CALLS) {
      const a = ${JSON.stringify(MODE)} === 'stdio' ? Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'wait_s')) : args;
      const r = await client.callTool({ name, arguments: a });
      if (r.isError) failed.push(name + ': ' + JSON.stringify(r.content).slice(0, 200));
    }
    await client.close(); await server.close();
    process.stdout.write(JSON.stringify({ attempts, failed, permission: !!(process.permission && !process.permission.has('fs.write')) }));
  `);
  try {
    const r = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', script], {
      cwd: work, encoding: 'utf8', timeout: 60_000,
      env: { PATH: process.env.PATH, PAGEBOLT_MCP_POLL_INTERVAL_MS: '10', ELEVENLABS_API_KEY: 'sk_el_test' },
    });
    assert.equal(r.status, 0, r.stderr.slice(-2000));
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, true, 'the child must run without fs-write permission');
    assert.deepEqual(out.failed, [], 'every tool must complete');
    assert.deepEqual(out.attempts, [], 'no filesystem write may even be attempted');
    assert.deepEqual(readdirSync(work), [], 'no file may appear');
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(scriptDir, { recursive: true, force: true });
  }
});

// ─── A3: a redirect never takes the key to a second host ─────────
function listen(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, headers: req.headers, body });
        handler(req, res, body);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, requests, port: srv.address().port }));
  });
}

async function realServer({ mode, baseUrl }, fn) {
  const server = createPageboltServer({ apiKey: HOSTED_KEY, baseUrl, mode });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try { await fn(client); } finally { await client.close(); await server.close(); }
}

test(`A3 [${MODE}]: the API answers 307 to a second host -> the second host receives nothing`, async () => {
  const second = await listen((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"plan":"x","usage":{"current":0,"limit":1,"remaining":1}}'); });
  const api = await listen((req, res) => {
    res.writeHead(307, { location: `http://localhost:${second.port}${req.url}` });
    res.end();
  });
  try {
    const results = [];
    await realServer({ mode: MODE, baseUrl: `http://127.0.0.1:${api.port}` }, async (client) => {
      for (const [name, args] of [
        ['take_screenshot', { url: 'https://example.com' }],
        ['check_usage', {}],
        ['run_sequence', { steps: [{ action: 'navigate', url: 'https://example.com' }, { action: 'screenshot' }] }],
      ]) {
        try {
          results.push([name, await client.callTool({ name, arguments: args })]);
        } catch (err) {
          results.push([name, { thrown: String(err.message).slice(0, 120) }]);
        }
      }
    });
    assert.ok(api.requests.length >= 3, 'the API itself was called');
    assert.deepEqual(second.requests.map((q) => `${q.method} ${q.url} key=${q.headers['x-api-key'] === HOSTED_KEY ? 'SENT' : 'no'}`), [], 'the second host must receive nothing');
    for (const [name, r] of results) {
      assert.equal(r.isError, true, `${name}: a redirect must be an error (${JSON.stringify(r).slice(0, 200)})`);
      assert.match(textOf(r), /redirect/i, `${name}: ${textOf(r).slice(0, 200)}`);
    }
  } finally {
    api.srv.close();
    second.srv.close();
  }
});

test(`A3 [${MODE}]: a finished job's file_url (another host) is never fetched`, async () => {
  const second = await listen((req, res) => { res.writeHead(200, { 'content-type': 'video/mp4' }); res.end('FAKE'); });
  const api = await listen((req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url.startsWith('/api/v1/video')) return json(202, { job_id: 'job_f', status: 'queued' });
    if (req.url.startsWith('/api/v1/jobs/job_f')) {
      return json(200, { id: 'job_f', type: 'video', status: 'completed', output: { id: 'vid_f', format: 'mp4', url: 'https://pagebolt.dev/v/vid_f', file_url: `http://localhost:${second.port}/v/vid_f/file`, download_url: `http://localhost:${second.port}/v/vid_f/file?token=t`, download_expires_at: new Date(Date.now() + 3600_000).toISOString() } });
    }
    return json(404, { error: 'nope' });
  });
  const work = mkdtempSync(join(tmpdir(), 'pb-hosted-fileurl-'));
  const results = [];
  const prevCwd = process.cwd();
  process.chdir(work);
  const prevPoll = process.env.PAGEBOLT_MCP_POLL_INTERVAL_MS;
  process.env.PAGEBOLT_MCP_POLL_INTERVAL_MS = '10';
  try {
    await realServer({ mode: MODE, baseUrl: `http://127.0.0.1:${api.port}` }, async (client) => {
      const args = MODE === 'stdio'
        ? { steps: [{ action: 'navigate', url: 'https://example.com' }], async: true, saveTo: 'v.mp4' }
        : { steps: [{ action: 'navigate', url: 'https://example.com' }], wait_s: 1 };
      results.push(await client.callTool({ name: 'record_video', arguments: args }));
      results.push(await client.callTool({ name: 'get_job', arguments: { job_id: 'job_f' } }));
    });
    assert.deepEqual(second.requests.map((q) => `${q.method} ${q.url} key=${q.headers['x-api-key'] === HOSTED_KEY ? 'SENT' : 'no'}`), [], 'file_url / download_url must never be fetched by the server');
    for (const r of results) assert.notEqual(r.isError, true, textOf(r));
    assert.deepEqual(readdirSync(work), []);
  } finally {
    process.chdir(prevCwd);
    if (prevPoll === undefined) delete process.env.PAGEBOLT_MCP_POLL_INTERVAL_MS; else process.env.PAGEBOLT_MCP_POLL_INTERVAL_MS = prevPoll;
    rmSync(work, { recursive: true, force: true });
    api.srv.close();
    second.srv.close();
  }
});

// ─── A1: smuggled arguments are refused before any upstream call ──
for (const [label, name, args] of [
  ['saveTo on generate_pdf', 'generate_pdf', { url: 'https://example.com', saveTo: '../../etc/cron.d/x' }],
  ['saveTo on record_video', 'record_video', { steps: [{ action: 'navigate', url: 'https://example.com' }], saveTo: 'v.mp4' }],
  ['async:false (sync render) on record_video', 'record_video', { steps: [{ action: 'navigate', url: 'https://example.com' }], async: false }],
  ['session_id on take_screenshot', 'take_screenshot', { url: 'https://example.com', session_id: 'sess_1' }],
  ['audioGuide.elevenlabs.apiKey on record_video', 'record_video', { steps: [{ action: 'navigate', url: 'https://example.com' }], audioGuide: { enabled: true, provider: 'elevenlabs', elevenlabs: { voiceId: 'v1', apiKey: 'sk_el_smuggled' } } }],
]) {
  test(`A1 [${MODE}]: ${label} is refused and nothing is sent upstream`, async () => {
    await withServer({ mode: MODE, handler: stubApi(), requestContext: { elevenLabsKey: 'sk_el_ctx' } }, async (client, calls) => {
      const r = await client.callTool({ name, arguments: args });
      assert.equal(r.isError, true, `accepted: ${textOf(r).slice(0, 200)}`);
      assert.match(textOf(r), /Unrecognized key|Input validation error/);
      assert.deepEqual(calls.map((c) => c.url), [], 'no upstream request');
      assert.ok(!JSON.stringify(calls).includes('sk_el_smuggled'));
    });
  });
}

test(`A1 [${MODE}]: session tools are not offered`, async () => {
  await withServer({ mode: MODE, handler: stubApi() }, async (client) => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const t of ['create_session', 'list_sessions', 'destroy_session']) assert.ok(!names.includes(t), `${t} is listed`);
  });
});
