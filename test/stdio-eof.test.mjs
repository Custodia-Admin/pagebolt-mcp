// stdin EOF drains, it does not cancel: one-shot scripts such as
//   printf '<initialize>\n<tools/call>\n' | npx pagebolt-mcp
// close stdin right after writing their requests and still get every answer
// (and every file), exactly as on base 31fb519 (SDK 1.26 StdioServerTransport
// never reacted to EOF; the process exited once its work was done).
// This also matches the MCP stdio shutdown sequence: the client closes stdin,
// waits for the server to exit, and only then signals it.
//
// With PAGEBOLT_DIFF_BASE=<checkout of 31fb519 with node_modules> the one-shot
// scenario is also run against base and must produce the same bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startStubApi, SERVER_ENTRY, sleep } from './helpers/stdio-client.mjs';

const PDF = Buffer.from('%PDF-1.4 one-shot');

/** Stub: generate_pdf answers after `delayMs` (so the EOF arrives while the call is in flight). */
const pdfStub = (delayMs) => async (req, res) => {
  await sleep(delayMs);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data: PDF.toString('base64'), size_bytes: PDF.length, duration_ms: 5 }));
};

const INIT = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'printf', version: '0' } } };
const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };
const PDF_CALL = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_pdf', arguments: { url: 'https://example.com', saveTo: 'out.pdf' } } };

/**
 * Run `entry` like `printf '<lines>' | node entry`: every line is written at
 * once and stdin is closed immediately (or kept open until the answer when
 * `keepOpen`). Resolves with the parsed stdout lines, exit code and files.
 */
async function oneShot(entry, { lines, delayMs = 300, keepOpen = false, exitWithinMs = 8000 }) {
  const stub = await startStubApi(pdfStub(delayMs));
  const cwd = mkdtempSync(join(tmpdir(), 'pagebolt-eof-'));
  const child = spawn(process.execPath, [entry], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: stub.url },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  let firstOutAt = null; // the server is up and has answered something
  child.stdout.on('data', (d) => { out += d; if (firstOutAt == null) firstOutAt = Date.now(); });
  child.stderr.on('data', (d) => { err += d; });
  child.stdin.on('error', () => {});
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal, at: Date.now() })));
  const started = Date.now();
  child.stdin.write(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  if (keepOpen) {
    const answered = () => out.split('\n').some((l) => { try { return JSON.parse(l).id === 1; } catch { return false; } });
    while (!answered() && Date.now() - started < exitWithinMs) await sleep(10);
    child.stdin.end();
  } else {
    child.stdin.end();
  }
  const exit = await Promise.race([exited, sleep(exitWithinMs).then(() => null)]);
  // Exit latency after the server's first answer (excludes node + SDK start-up).
  const exitMs = exit && firstOutAt != null ? exit.at - firstOutAt : null;
  if (!exit) { child.kill('SIGKILL'); await exited; }
  if (exit) delete exit.at;
  const files = Object.fromEntries(readdirSync(cwd).map((f) => [f, readFileSync(join(cwd, f)).toString('base64')]));
  await stub.close();
  rmSync(cwd, { recursive: true, force: true });
  const messages = out.split('\n').filter(Boolean).map((l) => JSON.parse(l.split(cwd).join('<CWD>')));
  return { exit, exitMs, messages, files, requests: stub.requests.map((q) => `${q.method} ${q.url}`), stderr: err };
}

/** The tools/call answer without HEAD-only fields (structuredContent is additive). */
const callAnswer = (r) => {
  const m = r.messages.find((x) => x.id === 1);
  if (!m) return null;
  const { structuredContent, ...result } = m.result || {};
  return { ...m, result };
};

test('stdin EOF: a one-shot script (initialize + tools/call, then EOF) gets its answer and its file, and the process exits 0', async () => {
  const r = await oneShot(SERVER_ENTRY, { lines: [INIT, INITIALIZED, PDF_CALL] });
  assert.ok(r.exit, `process exits after answering (stderr: ${r.stderr.slice(-300)})`);
  assert.equal(r.exit.code, 0);
  assert.deepEqual(r.requests, ['POST /api/v1/pdf']);
  const answer = callAnswer(r);
  assert.ok(answer, `the in-flight tools/call is answered after stdin EOF (got ids ${JSON.stringify(r.messages.map((m) => m.id))})`);
  assert.notEqual(answer.result.isError, true, JSON.stringify(answer).slice(0, 300));
  assert.deepEqual(r.files, { 'out.pdf': PDF.toString('base64') }, 'the file is written');

  // Same answer, same file as when stdin stays open until the answer arrives.
  const control = await oneShot(SERVER_ENTRY, { lines: [INIT, INITIALIZED, PDF_CALL], keepOpen: true });
  assert.deepEqual(answer, callAnswer(control));
  assert.deepEqual(r.files, control.files);
});

test('stdin EOF: a one-shot script produces the same answer bytes and file as base 31fb519', { skip: !process.env.PAGEBOLT_DIFF_BASE && 'set PAGEBOLT_DIFF_BASE to a 31fb519 checkout' }, async () => {
  const baseEntry = join(resolve(process.env.PAGEBOLT_DIFF_BASE), 'src/index.mjs');
  assert.ok(existsSync(baseEntry), baseEntry);
  const [h, b] = await Promise.all([
    oneShot(SERVER_ENTRY, { lines: [INIT, INITIALIZED, PDF_CALL] }),
    oneShot(baseEntry, { lines: [INIT, INITIALIZED, PDF_CALL] }),
  ]);
  assert.deepEqual(b.requests, h.requests);
  assert.deepEqual(callAnswer(h), callAnswer(b));
  assert.deepEqual(h.files, b.files);
  assert.equal(h.exit && h.exit.code, b.exit && b.exit.code);
});

test('stdin EOF with no request in flight: the process exits promptly with code 0', async () => {
  const r = await oneShot(SERVER_ENTRY, { lines: [INIT, INITIALIZED], exitWithinMs: 3000 });
  assert.ok(r.messages.find((m) => m.id === 0 && m.result), 'initialize answered');
  assert.ok(r.exit, 'process exits');
  assert.equal(r.exit.code, 0);
  assert.ok(r.exitMs < 1000, `exited ${r.exitMs} ms after answering initialize`);
  assert.deepEqual(r.requests, []);
});

test('stdin EOF: a message after the last newline is not read (as on base), and requests before it are answered', async () => {
  const stub = await startStubApi(pdfStub(0));
  const cwd = mkdtempSync(join(tmpdir(), 'pagebolt-eof-'));
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: stub.url },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  child.stdin.end(`${JSON.stringify(INIT)}\n${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}`); // no trailing newline
  const code = await Promise.race([exited, sleep(3000).then(() => 'timeout')]);
  if (code === 'timeout') child.kill('SIGKILL');
  await stub.close();
  rmSync(cwd, { recursive: true, force: true });
  assert.equal(code, 0);
  const ids = out.split('\n').filter(Boolean).map((l) => JSON.parse(l).id);
  assert.deepEqual(ids, [0]);
});
