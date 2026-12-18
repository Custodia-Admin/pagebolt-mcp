// pagebolt://api-docs (resources/read) under the stdio lifecycle (review #14,
// must-fix 2). Its fetch now uses the SDK handler's signal, so a cancel (also
// for request id 0) or a closed transport (EPIPE) stops it, and a non-success
// body nobody reads is closed. stdin EOF still DRAINS: a slow but healthy
// document is read to the end and answered (no new deadline). Each case checks
// that the process exits by itself (code 0) and that the stub saw its
// response connection closed.
//
// Real stdio, synthetic loopback service on an ephemeral port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SERVER_ENTRY } from './helpers/stdio-client.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startDocs(mode) {
  const responses = [];
  const sockets = new Set();
  const server = createServer((req, res) => {
    const entry = { url: req.url, chunks: 0, closed: false };
    responses.push(entry);
    res.on('close', () => { entry.closed = true; });
    if (mode === 'slow200') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('# PageBolt API\n');
      setTimeout(() => res.end('full docs, the end\n'), 1500);
      return;
    }
    res.writeHead(mode === 'endless503' ? 503 : 200, { 'content-type': 'text/plain' });
    const timer = setInterval(() => { entry.chunks++; res.write(`chunk ${entry.chunks}\n`); }, 50);
    res.on('close', () => clearInterval(timer));
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    responses,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

function startServer(docsUrl, work) {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: work,
    env: { ...process.env, PAGEBOLT_MCP_NO_AUTOSTART: '', PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: docsUrl, ELEVENLABS_API_KEY: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = [];
  let pending = '';
  child.stdout.on('data', (d) => {
    pending += d;
    let nl;
    while ((nl = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (line.trim()) messages.push(JSON.parse(line));
    }
  });
  child.stdout.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal, at: Date.now() })));
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const answer = async (id, ms = 10_000) => {
    const until = Date.now() + ms;
    for (;;) {
      const m = messages.find((x) => x.id === id && ('result' in x || 'error' in x));
      if (m) return m;
      if (Date.now() > until) return null;
      await sleep(20);
    }
  };
  return { child, messages, send, answer, exited };
}

async function withCase(mode, fn) {
  const docs = await startDocs(mode);
  const work = mkdtempSync(join(tmpdir(), 'pagebolt-resource-'));
  const srv = startServer(docs.url, work);
  try {
    srv.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.ok(await srv.answer('init'), 'initialize answered');
    srv.send({ method: 'notifications/initialized' });
    await fn(srv, docs);
  } finally {
    if (srv.child.exitCode === null && srv.child.signalCode === null) srv.child.kill('SIGKILL');
    await docs.close();
    rmSync(work, { recursive: true, force: true });
  }
}

const exitWithin = (srv, ms) => Promise.race([srv.exited, sleep(ms).then(() => null)]);
const waitFor = async (pred, ms) => { const until = Date.now() + ms; while (!pred()) { if (Date.now() > until) return false; await sleep(20); } return true; };

test('api-docs resource: EPIPE while its 200 body is still arriving: the read stops and the process exits 0', { timeout: 30_000 }, async () => {
  await withCase('endless200', async (srv, docs) => {
    srv.send({ id: 5, method: 'resources/read', params: { uri: 'pagebolt://api-docs' } });
    assert.ok(await waitFor(() => docs.responses[0] && docs.responses[0].chunks >= 3, 5000), 'the document is streaming');
    srv.child.stdout.destroy(); // the client stops reading
    srv.send({ id: 6, method: 'ping' }); // the next write gets EPIPE
    const exit = await exitWithin(srv, 5000);
    assert.ok(exit, `the process exits after EPIPE (still running after 5 s; ${docs.responses[0].chunks} chunks sent)`);
    assert.deepEqual([exit.code, exit.signal], [0, null]);
    assert.ok(await waitFor(() => docs.responses[0].closed, 2000), 'the document response was closed');
  });
});

for (const id of [0, '', 7]) {
  test(`api-docs resource: cancel (request id ${JSON.stringify(id)}) while its 200 body is still arriving stops the read; stdin EOF then exits 0`, { timeout: 30_000 }, async () => {
    await withCase('endless200', async (srv, docs) => {
      srv.send({ id, method: 'resources/read', params: { uri: 'pagebolt://api-docs' } });
      assert.ok(await waitFor(() => docs.responses[0] && docs.responses[0].chunks >= 3, 5000), 'the document is streaming');
      srv.send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'test' } });
      assert.ok(await waitFor(() => docs.responses[0].closed, 3000), `the cancelled read's response was closed (${docs.responses[0].chunks} chunks sent)`);
      srv.send({ id: 'p', method: 'ping' });
      assert.ok(await srv.answer('p'), 'still answering');
      srv.child.stdin.end();
      const exit = await exitWithin(srv, 5000);
      assert.ok(exit, 'the process exits after stdin EOF');
      assert.deepEqual([exit.code, exit.signal], [0, null]);
      assert.equal(srv.messages.filter((m) => m.id === id).length, 0, 'no answer for the cancelled read');
    });
  });
}

test('api-docs resource: HTTP 503 with a body that keeps arriving: fallback answer, the body is closed, stdin EOF exits 0', { timeout: 30_000 }, async () => {
  await withCase('endless503', async (srv, docs) => {
    srv.send({ id: 1, method: 'resources/read', params: { uri: 'pagebolt://api-docs' } });
    const a = await srv.answer(1);
    assert.ok(a && a.result, 'answered');
    assert.match(a.result.contents[0].text, /^Full API docs available at /);
    assert.ok(await waitFor(() => docs.responses[0].closed, 3000), 'the unread 503 body was closed');
    srv.child.stdin.end();
    const exit = await exitWithin(srv, 5000);
    assert.ok(exit, 'the process exits after stdin EOF');
    assert.deepEqual([exit.code, exit.signal], [0, null]);
  });
});

test('api-docs resource: stdin EOF still drains: a slow healthy document is read to the end and answered (no deadline), then exit 0', { timeout: 30_000 }, async () => {
  await withCase('slow200', async (srv) => {
    srv.send({ id: 2, method: 'resources/read', params: { uri: 'pagebolt://api-docs' } });
    await sleep(200);
    srv.child.stdin.end();
    const a = await srv.answer(2, 10_000);
    assert.ok(a && a.result, 'answered after EOF');
    assert.equal(a.result.contents[0].text, '# PageBolt API\nfull docs, the end\n');
    const exit = await exitWithin(srv, 5000);
    assert.ok(exit, 'the process exits once the read is answered');
    assert.deepEqual([exit.code, exit.signal], [0, null]);
  });
});
