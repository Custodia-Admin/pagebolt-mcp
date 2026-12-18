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
// Namespace import: this file also runs (red) against a tree without hostedAdmission.
import * as delivery from '../src/delivery/hosted.mjs';
// Spec values (not imported, so this file also runs against a tree without the budget):
// the default outgoing budget and the Python MCP SDK's default SSE event limit.
const DEFAULT_MESSAGE_BYTES = 900_000;
const SSE_EVENT_LIMIT_BYTES = 1_048_576;
import { stubApi } from './helpers/hosted.mjs';
import { caseAnswer } from './helpers/big-results.mjs';

// Review round 3 budgets: the policy floor, the default, the ceiling (1 MiB minus SSE framing).
const BUDGETS = [98_304, 900_000, 1_047_552];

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
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url.split('?')[0]}`);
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
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }),
    // Requests other than the sidecar's key check (GET /api/v1/usage).
    toolRequests: () => seen.filter((r) => !r.startsWith('GET /api/v1/usage')),
  };
}

/** Stand-in host: the sidecar's transport settings, one factory server + transport per POST. */
async function startStandIn(upstreamUrl, { maxMessageBytes, admission = true } = {}) {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    // The host's admission step (the sidecar follow-up): before handleRequest.
    if (admission) {
      const verdict = typeof delivery.hostedAdmission === 'function' ? delivery.hostedAdmission(message) : { ok: true };
      if (!verdict.ok) {
        res.writeHead(verdict.status, { 'content-type': 'application/json' }).end(JSON.stringify(verdict.body));
        return;
      }
    }
    const ac = new AbortController();
    const mcp = createPageboltServer({
      apiKey: KEY, baseUrl: upstreamUrl, mode: 'hosted', requestContext: { signal: ac.signal, clientIp: '127.0.0.1' },
      ...(maxMessageBytes ? { policy: { maxMessageBytes } } : {}),
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: false });
    res.once('close', () => { ac.abort(); transport.close().catch(() => {}); mcp.close().catch(() => {}); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, message);
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }), kind: `stand-in (sidecar transport settings${admission ? ', hostedAdmission' : ', no admission'})` };
}

/** The real sidecar (createApp from PAGEBOLT_SIDECAR_DIR) with this branch's factory. */
async function startSidecar(upstreamUrl, { maxMessageBytes } = {}) {
  const { createApp } = await import(`${SIDECAR}/src/server.mjs`);
  const { loadConfig } = await import(`${SIDECAR}/src/config.mjs`);
  const cfg = loadConfig({}, { upstreamBaseUrl: upstreamUrl, trustProxyHops: 0, host: '127.0.0.1', port: 8080 });
  // The sidecar passes only maxResponseBytes; a budget under test is added to its policy.
  const factory = maxMessageBytes
    ? (opts) => createPageboltServer({ ...opts, policy: { ...(opts.policy || {}), maxMessageBytes } })
    : createPageboltServer;
  const app = createApp({ cfg, factory, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const addr = await app.listen(0, '127.0.0.1');
  return { url: `http://127.0.0.1:${addr.port}/mcp`, close: () => app.close(), kind: `sidecar ${SIDECAR}` };
}

const HOSTS = [['stand-in', startStandIn], ...(SIDECAR ? [['sidecar', startSidecar]] : [])];

/** Run the Python MCP SDK client (default settings) against `url` with `calls`; resolves its JSON output. */
function runPython(url, calls) {
  const script = fileURLToPath(new URL('./helpers/py_mcp_client.py', import.meta.url));
  return new Promise((resolve, reject) => {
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
    child.stdin.end(JSON.stringify({ url, key: KEY, calls }));
  });
}

/** One tools/call POST read raw: every SSE event's size as the Python SDK counts it (its lines' UTF-8 bytes). */
async function rawCall(url, name, args, id = 7) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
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

  test(`streamable http (${hostName}): discovery fits at the minimum with room for a 256-byte id`, async () => {
    const upstream = await startUpstream();
    const host = await start(upstream.url, { maxMessageBytes: delivery.MIN_MESSAGE_BYTES });
    const client = new Client({ name: 'discovery', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(host.url), { requestInit: { headers: { authorization: `Bearer ${KEY}` } } }));
      const result = await client.listTools();
      assert.equal(result.tools.length, 16);
      assert.ok(delivery.messageBytes(result, 'x'.repeat(254)) <= delivery.MIN_MESSAGE_BYTES);
    } finally {
      await client.close();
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

// ─── Review round 3, repro A: a 402 whose guidance carries a multibyte billing URL ───
// The error text fills the budget and the guidance item (6,000+ bytes of URL in
// 2,000 characters) pushed the message over it: at 1,047,552 the Python client
// failed with "Server-sent event exceeded the 1048576 byte limit".
const BILLING_CALL = ['take_screenshot', { url: u('billing402') }];

for (const [hostName, start] of HOSTS) {
  test(`repro A (${hostName}): HTTP 402 with a multibyte billing URL stays within every budget (98,304 / 900,000 / 1,047,552), error text first`, async () => {
    for (const budget of BUDGETS) {
      const upstream = await startUpstream();
      const host = await start(upstream.url, { maxMessageBytes: budget });
      try {
        const r = await rawCall(host.url, ...BILLING_CALL);
        assert.equal(r.status, 200);
        const answer = r.events.find((e) => e.data.includes('"result"'));
        assert.ok(answer, `@${budget}: no result event`);
        for (const e of r.events) {
          assert.ok(e.dataBytes <= budget, `@${budget}: JSON-RPC message of ${e.dataBytes} bytes`);
          assert.ok(e.lineBytes <= SSE_EVENT_LIMIT_BYTES, `@${budget}: SSE event of ${e.lineBytes} bytes`);
        }
        const msg = JSON.parse(answer.data);
        assert.equal(msg.id, 7);
        assert.equal(msg.result.isError, true);
        assert.match(msg.result.content[0].text, /^Screenshot error: PageBolt API error \(402\): /);
        assert.equal(upstream.toolRequests().filter((x) => x.startsWith('POST')).length, 1, 'one POST');
        console.log(`# repro A ${host.kind} @${budget}: message ${answer.dataBytes} bytes, guidance ${/How to fix:/.test(answer.data) ? 'kept' : 'dropped'}`);
      } finally {
        await host.close();
        await upstream.close();
      }
    }
  });

  test(`repro A (${hostName}): the TypeScript SDK client at 1,047,552 gets the 402 error result and a ping answers`, async () => {
    const upstream = await startUpstream();
    const host = await start(upstream.url, { maxMessageBytes: 1_047_552 });
    const client = new Client({ name: 'ts-real', version: '0' });
    const transport = new StreamableHTTPClientTransport(new URL(host.url), { requestInit: { headers: { authorization: `Bearer ${KEY}` } } });
    try {
      await client.connect(transport);
      const r = await client.callTool({ name: BILLING_CALL[0], arguments: BILLING_CALL[1] });
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /^Screenshot error: PageBolt API error \(402\): /);
      await client.ping();
    } finally {
      await client.close().catch(() => {});
      await host.close();
      await upstream.close();
    }
  });

  test(`repro A (${hostName}): the Python MCP SDK client (default 1 MiB SSE limit) at 1,047,552 gets the 402 error result and a ping answers`, { skip: PYTHON ? false : 'set PAGEBOLT_MCP_PYTHON to a python with the mcp package' }, async () => {
    const upstream = await startUpstream();
    const host = await start(upstream.url, { maxMessageBytes: 1_047_552 });
    try {
      const out = await runPython(host.url, [BILLING_CALL]);
      const e = out.calls[0];
      console.log(`# repro A python client (${host.kind}) @1,047,552: ${e.error ? `FAILED(${e.error})` : (e.result.isError ? 'error-result' : 'ok')} ping=${e.ping === true ? 'ok' : e.ping}`);
      assert.equal(e.error, undefined, e.error);
      assert.equal(e.ping, true, String(e.ping));
      assert.equal(e.result.isError, true);
      assert.match(e.result.content[0].text, /^Screenshot error: PageBolt API error \(402\): /);
    } finally {
      await host.close();
      await upstream.close();
    }
  });
}

// ─── Review round 3, repro B: a 900,000-byte request id ───
// With the host's admission (hostedAdmission before handleRequest): HTTP 400,
// -32600, id null, zero upstream requests. With admission skipped (the
// sidecar as committed, or a host without it): the onmessage backstop never
// dispatches the call, nothing is sent, zero upstream requests.
const HUGE_ID = 'i'.repeat(900_000);
const B_HOSTS = [
  ['stand-in with hostedAdmission', (up) => startStandIn(up), 'refused'],
  ['stand-in without admission', (up) => startStandIn(up, { admission: false }), 'backstop'],
  ...(SIDECAR ? [['sidecar (no admission call)', (up) => startSidecar(up), 'backstop']] : []),
];
for (const [label, start, expect] of B_HOSTS) {
  test(`repro B (${label}): a 900,000-byte request id: ${expect === 'refused' ? 'HTTP 400, -32600, id null' : 'nothing sent'}, zero upstream requests; the next call works`, async () => {
    const upstream = await startUpstream();
    const host = await start(upstream.url);
    try {
      const res = await fetch(host.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${KEY}` },
        // A billable tool (POST /api/v1/screenshot): the request that must never leave.
        body: JSON.stringify({ jsonrpc: '2.0', id: HUGE_ID, method: 'tools/call', params: { name: 'take_screenshot', arguments: { url: 'https://example.com' } } }),
      });
      const text = await res.text();
      console.log(`# repro B ${host.kind}: HTTP ${res.status}, ${Buffer.byteLength(text)} bytes back, tool upstream requests ${upstream.toolRequests().length}`);
      if (expect === 'refused') {
        assert.equal(res.status, 400);
        const body = JSON.parse(text);
        assert.equal(body.id, null);
        assert.equal(body.error.code, -32600);
        assert.match(body.error.message, /longer than 256 bytes/);
      } else {
        assert.ok(!text.includes(HUGE_ID.slice(0, 1000)), 'the id is never echoed');
        assert.ok(Buffer.byteLength(text) < 4096, `${Buffer.byteLength(text)} bytes came back`);
        assert.ok(!/"result"/.test(text), 'no result was sent');
      }
      assert.deepEqual(upstream.toolRequests(), [], 'zero upstream requests');
      const after = await rawCall(host.url, 'check_usage', {});
      assert.equal(after.status, 200);
      assert.ok(after.events.some((e) => e.data.includes('"result"')), 'the next call is answered');
    } finally {
      await host.close();
      await upstream.close();
    }
  });
}
