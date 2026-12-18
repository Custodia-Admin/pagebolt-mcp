// Real-process test helpers: spawn the MCP server over stdio and run a local
// stand-in for the PageBolt API on 127.0.0.1 (ports 39800-39899). Used by
// test/stdio.test.mjs and scripts/probe-stdio.mjs (which also runs against a
// checkout of the base commit, so this file must not import from src/).
//
// Side-effect free: exports only (node --test also executes this file).

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

export const SERVER_ENTRY = fileURLToPath(new URL('../../src/index.mjs', import.meta.url));

const PORT_MIN = 39800;
const PORT_MAX = 39899;

/**
 * Start a local HTTP server. `handler(req, res, body)` gets the parsed request
 * body (Buffer). Every request is recorded in `requests` as
 * { method, url, bytes, headers }. Tries ports 39800-39899 in turn.
 */
export async function startStubApi(handler, { firstPort = PORT_MIN } = {}) {
  const requests = [];
  const open = new Set();
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const entry = { method: req.method, url: req.url, bytes: body.length, headers: req.headers, closed: false };
      requests.push(entry);
      // `closed`: the response's connection went away (finished, or the client dropped it).
      res.on('close', () => { entry.closed = true; });
      Promise.resolve(handler(req, res, body)).catch((err) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(err && err.message) }));
      });
    });
  });
  server.on('connection', (s) => { open.add(s); s.on('close', () => open.delete(s)); });
  for (let port = firstPort; port <= PORT_MAX; port++) {
    const ok = await new Promise((resolve) => {
      const onError = () => resolve(false);
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => { server.off('error', onError); resolve(true); });
    });
    if (ok) {
      return {
        port,
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((resolve) => {
          for (const s of open) s.destroy();
          server.close(() => resolve());
        }),
      };
    }
  }
  throw new Error(`no free port in ${firstPort}-${PORT_MAX}`);
}

/**
 * Spawn `node <entry>` with a stdio JSON-RPC client attached. Every message the
 * server writes is kept in `messages` (in order). `send` writes one raw line,
 * `request` sends a request and resolves with its response (or rejects after
 * `timeoutMs`), `waitFor` resolves with the first message matching a predicate.
 */
export function spawnServer({ entry = SERVER_ENTRY, env = {}, cwd } = {}) {
  const child = spawn(process.execPath, [entry], {
    cwd,
    env: { ...process.env, PAGEBOLT_MCP_NO_AUTOSTART: '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = [];
  const waiters = [];
  let stderr = '';
  let pending = '';
  let exited = null;
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    pending += d;
    let nl;
    while ((nl = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { msg = { unparsable: line }; }
      messages.push(msg);
      for (const w of [...waiters]) {
        if (w.pred(msg)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(msg); }
      }
    }
  });
  child.stdin.on('error', () => {});
  const exitedP = new Promise((resolve) => child.on('exit', (code, signal) => { exited = { code, signal }; resolve(exited); }));

  const send = (obj) => new Promise((resolve) => {
    const line = (typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n';
    if (child.stdin.write(line)) resolve(); else child.stdin.once('drain', resolve);
  });

  const waitFor = (pred, timeoutMs = 10_000, label = 'message') => {
    const found = messages.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      w.timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(w), 1);
        reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label}; exited=${JSON.stringify(exited)}; stderr=${stderr.slice(-500)}`));
      }, timeoutMs);
      waiters.push(w);
    });
  };

  let nextId = 1000;
  const request = async (method, params, { id = nextId++, timeoutMs = 10_000 } = {}) => {
    // Not awaiting the write: a server that stopped reading stdin never drains the
    // pipe, and the timeout below must still fire.
    send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    return waitFor((m) => m.id === id && ('result' in m || 'error' in m), timeoutMs, `response to ${method} id=${id}`);
  };

  const initialize = async () => {
    const r = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'stdio-test', version: '0' },
    }, { id: 'init' });
    await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return r;
  };

  const close = async () => {
    if (!exited) {
      child.stdin.end();
      child.kill('SIGTERM');
      const t = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 2000);
      await exitedP;
      clearTimeout(t);
    }
  };

  return { child, messages, send, request, waitFor, initialize, close, stderr: () => stderr, exited: () => exited };
}

/**
 * Spawn the server (cwd: a scratch dir) against a stub API running `handler`,
 * initialize, run `fn(srv, stub, workDir)`, then clean everything up.
 */
export async function withStdioServer(handler, fn, { env = {}, entry = SERVER_ENTRY } = {}) {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const stub = await startStubApi(handler);
  const work = mkdtempSync(join(tmpdir(), 'pagebolt-stdio-'));
  const srv = spawnServer({
    entry,
    cwd: work,
    env: { PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: stub.url, ELEVENLABS_API_KEY: '', ...env },
  });
  try {
    await srv.initialize();
    await fn(srv, stub, work);
  } finally {
    await srv.close();
    await stub.close();
    rmSync(work, { recursive: true, force: true });
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(cond, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(10);
  }
}
