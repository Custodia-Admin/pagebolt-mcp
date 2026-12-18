// Review round 2, MUST 1, with REAL clients over Streamable HTTP on loopback:
// the official TypeScript SDK client always, the Python MCP SDK client
// (default settings: 1,048,576-byte SSE event limit) when PAGEBOLT_MCP_PYTHON
// names a python that has `mcp` installed. The host is either
//   - the sidecar's own transport (PAGEBOLT_SIDECAR_DIR = <pagebolt>/mcp-hosted:
//     its createApp, auth, guards and transport.mjs, with this branch's factory), or
//   - a stand-in with the sidecar's transport settings (stateless
//     StreamableHTTPServerTransport, SSE answers, one server per POST).
// The upstream is a loopback HTTP server answering the reviewer's cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createPageboltServer } from '../src/server.mjs';
// Spec values (not imported, so this file also runs against a tree without the budget):
// the default outgoing budget and the Python MCP SDK's default SSE event limit.
const DEFAULT_MESSAGE_BYTES = 900_000;
const SSE_EVENT_LIMIT_BYTES = 1_048_576;
import { stubApi } from './helpers/hosted.mjs';
import { caseAnswer } from './helpers/big-results.mjs';

const KEY = `pf_live_${'b'.repeat(64)}`;
const SIDECAR = process.env.PAGEBOLT_SIDECAR_DIR || '';
const PYTHON = process.env.PAGEBOLT_MCP_PYTHON || '';

/** The calls under test: [label, tool, args]; the case travels in the URL (?case=). */
const u = (c) => `https://example.com/?case=${c}`;
const CALLS = [
  ['screenshot787', 'take_screenshot', { url: u('screenshot787') }],
  ['sequence2x393', 'run_sequence', { steps: [{ action: 'navigate', url: u('sequence2x393') }, { action: 'screenshot' }, { action: 'screenshot' }] }],
  ['inspect525', 'inspect_page', { url: u('inspect525') }],
  ['screenshot393', 'take_screenshot', { url: u('screenshot393') }],
  ['inspect3mb', 'inspect_page', { url: u('inspect3mb') }],
];

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/** Loopback PageBolt API stand-in: the case named in the request's URL, else the small stub. */
async function startUpstream() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* not json */ }
      const target = body.url || (Array.isArray(body.steps) && body.steps[0] && body.steps[0].url) || '';
      const name = /[?&]case=([A-Za-z0-9]+)/.exec(target)?.[1];
      let answer = name ? caseAnswer(name, req.url) : null;
      if (!answer) {
        if (req.url.startsWith('/api/v1/usage')) answer = caseAnswer('none', req.url);
        else {
          const r = await stubApi()({ url: `http://x${req.url}`, method: req.method, body });
          answer = { status: r.status, body: await r.json() };
        }
      }
      const payload = Buffer.from(JSON.stringify(answer.body));
      res.writeHead(answer.status, { 'content-type': 'application/json', 'content-length': payload.length });
      res.end(payload);
    });
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}

/** Stand-in host: the sidecar's transport settings, one factory server + transport per POST. */
async function startStandIn(upstreamUrl) {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const ac = new AbortController();
    const mcp = createPageboltServer({ apiKey: KEY, baseUrl: upstreamUrl, mode: 'hosted', requestContext: { signal: ac.signal, clientIp: '127.0.0.1' } });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: false });
    res.once('close', () => { ac.abort(); transport.close().catch(() => {}); mcp.close().catch(() => {}); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, message);
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }), kind: 'stand-in (sidecar transport settings)' };
}

/** The real sidecar (createApp from PAGEBOLT_SIDECAR_DIR) with this branch's factory. */
async function startSidecar(upstreamUrl) {
  const { createApp } = await import(`${SIDECAR}/src/server.mjs`);
  const { loadConfig } = await import(`${SIDECAR}/src/config.mjs`);
  const cfg = loadConfig({}, { upstreamBaseUrl: upstreamUrl, trustProxyHops: 0, host: '127.0.0.1', port: 8080 });
  const app = createApp({ cfg, factory: createPageboltServer, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const addr = await app.listen(0, '127.0.0.1');
  return { url: `http://127.0.0.1:${addr.port}/mcp`, close: () => app.close(), kind: `sidecar ${SIDECAR}` };
}

const HOSTS = [['stand-in', startStandIn], ...(SIDECAR ? [['sidecar', startSidecar]] : [])];

/** One tools/call POST read raw: every SSE event's size as the Python SDK counts it (its lines' UTF-8 bytes). */
async function rawCall(url, name, args) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  const events = text.split(/\r?\n\r?\n/).filter((e) => e.trim()).map((e) => {
    const lines = e.split(/\r?\n/).filter((l) => l && !l.startsWith(':'));
    const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.replace(/^data: ?/, '')).join('\n');
    return { lineBytes: lines.reduce((n, l) => n + Buffer.byteLength(l, 'utf8'), 0), dataBytes: Buffer.byteLength(data, 'utf8'), data };
  });
  return { status: res.status, events };
}

for (const [hostName, start] of HOSTS) {
  test(`streamable http (${hostName}): every SSE event the reviewer's cases produce is within the budget and the 1 MiB client limit`, async () => {
    const upstream = await startUpstream();
    const host = await start(upstream.url);
    try {
      for (const [label, name, args] of CALLS) {
        const r = await rawCall(host.url, name, args);
        assert.equal(r.status, 200, label);
        const answer = r.events.find((e) => e.data.includes('"result"'));
        assert.ok(answer, `${label}: no result event`);
        for (const e of r.events) {
          assert.ok(e.lineBytes <= SSE_EVENT_LIMIT_BYTES, `${label}: SSE event of ${e.lineBytes} bytes`);
          assert.ok(e.dataBytes <= DEFAULT_MESSAGE_BYTES, `${label}: JSON-RPC message of ${e.dataBytes} bytes`);
        }
      }
    } finally {
      await host.close();
      await upstream.close();
    }
  });

  test(`streamable http (${hostName}): the TypeScript SDK client gets every result and a ping answers after each`, async () => {
    const upstream = await startUpstream();
    const host = await start(upstream.url);
    const client = new Client({ name: 'ts-real', version: '0' });
    const transport = new StreamableHTTPClientTransport(new URL(host.url), { requestInit: { headers: { authorization: `Bearer ${KEY}` } } });
    try {
      await client.connect(transport);
      const results = {};
      const log = [];
      for (const [label, name, args] of CALLS) {
        try {
          results[label] = await client.callTool({ name, arguments: args });
          log.push(`${label}=${results[label].isError ? 'error-result' : 'ok'}`);
        } catch (err) {
          log.push(`${label}=FAILED(${err.message})`);
          throw err;
        } finally {
          await client.ping();
          log.push('ping=ok');
        }
      }
      console.log(`# ts client (${host.kind}): ${log.join(' ')}`);
      const text = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      const imgs = (r) => r.content.filter((c) => c.type === 'image');
      assert.equal(results.screenshot787.isError, true);
      assert.match(text(results.screenshot787), /768\.7 KiB.*900,000 bytes/s);
      assert.equal(imgs(results.sequence2x393).length, 1);
      assert.match(text(results.sequence2x393), /was withheld/);
      assert.notEqual(results.inspect525.isError, true);
      assert.equal(results.inspect525.structuredContent.images[0].src, undefined);
      assert.equal(imgs(results.screenshot393).length, 1);
      assert.notEqual(results.screenshot393.isError, true);
      assert.match(text(results.inspect3mb), /Text truncated/);
    } finally {
      await client.close().catch(() => {});
      await host.close();
      await upstream.close();
    }
  });

  test(`streamable http (${hostName}): the Python MCP SDK client with default settings gets every result and a ping answers after each`, { skip: PYTHON ? false : 'set PAGEBOLT_MCP_PYTHON to a python with the mcp package' }, async () => {
    const upstream = await startUpstream();
    const host = await start(upstream.url);
    try {
      const script = fileURLToPath(new URL('./helpers/py_mcp_client.py', import.meta.url));
      const out = await new Promise((resolve, reject) => {
        const child = spawn(PYTHON, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => { stdout += c; });
        child.stderr.on('data', (c) => { stderr += c; });
        const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code !== 0) reject(new Error(`python exited ${code}: ${stderr.slice(-2000)}`));
          else resolve(JSON.parse(stdout));
        });
        child.stdin.end(JSON.stringify({ url: host.url, key: KEY, calls: CALLS.map(([, n, a]) => [n, a]) }));
      });
      const by = Object.fromEntries(CALLS.map(([label], i) => [label, out.calls[i]]));
      const verdict = (e) => (e.error ? `FAILED(${e.error})` : (e.result.isError ? 'error-result' : 'ok'));
      console.log(`# python client (${host.kind}): ${CALLS.map(([l]) => `${l}=${verdict(by[l])} ping=${by[l].ping === true ? 'ok' : by[l].ping}`).join('; ')}`);
      for (const [label] of CALLS) {
        assert.equal(by[label].error, undefined, `${label}: ${by[label].error}`);
        assert.equal(by[label].ping, true, `${label}: ping ${by[label].ping}`);
      }
      const text = (e) => e.result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      assert.equal(by.screenshot787.result.isError, true);
      assert.match(text(by.screenshot787), /900,000 bytes/);
      assert.deepEqual(by.sequence2x393.result.content.filter((c) => c.type === 'image').map((c) => c.bytes), [393_595]);
      assert.equal(by.inspect525.result.isError, false);
      assert.match(by.inspect525.result.withheld, /images\[0\]\.src/);
      assert.deepEqual(by.screenshot393.result.content.filter((c) => c.type === 'image').map((c) => c.bytes), [393_595]);
    } finally {
      await host.close();
      await upstream.close();
    }
  });
}
