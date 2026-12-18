// End-to-end with the REAL MCP SDK client: Client + StdioClientTransport with
// their default settings, against the server spawned over stdio. The SDK
// client (1.30+) closes the connection once one message passes its read
// buffer (10,485,760 bytes incl. the newline), so every answer 1.17.1
// delivered to such a client must still fit: a 5.5 MB export_sequence, a
// near-limit generate_pdf and a near-limit error result (where the extra
// guidance item must be left out), each followed by a ping.
//
// Servers: this checkout always; base 31fb519 when PAGEBOLT_DIFF_BASE points
// at a checkout of it (with its node_modules); and any number of other
// installed servers from PAGEBOLT_EXTRA_BASES="label=dir,label=dir" (dir holds
// src/index.mjs and node_modules), e.g. the published npm 1.17.1 tarball
// (= eeeccbb) installed with SDK 1.26.0 and with 1.32.3.
// Clients: this repo's SDK, plus every SDK package root listed in
// PAGEBOLT_E2E_CLIENT_SDKS (comma-separated), e.g. a 1.32.3 install.
// Ephemeral loopback port, private working directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, statSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/sdk/shared/stdio.js';

const HEAD_ENTRY = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const BASE_ENTRY = process.env.PAGEBOLT_DIFF_BASE ? join(process.env.PAGEBOLT_DIFF_BASE, 'src', 'index.mjs') : null;
const LIMIT = STDIO_DEFAULT_MAX_BUFFER_SIZE; // 10,485,760
const NOTE_CHARS = 5_500_000;
const ERROR_PREFIX = 'Usage check error: PageBolt API error (500): ';

const sdkVersion = (root) => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const OWN_SDK_ROOT = fileURLToPath(new URL('../node_modules/@modelcontextprotocol/sdk/', import.meta.url));
const clients = [{ label: `client SDK ${sdkVersion(OWN_SDK_ROOT)}`, Client, StdioClientTransport }];
for (const root of (process.env.PAGEBOLT_E2E_CLIENT_SDKS || '').split(',').filter(Boolean)) {
  const mod = (rel) => import(pathToFileURL(join(root, 'dist', 'esm', rel)).href);
  const [{ Client: C }, { StdioClientTransport: T }, { STDIO_DEFAULT_MAX_BUFFER_SIZE: max }] = await Promise.all([mod('client/index.js'), mod('client/stdio.js'), mod('shared/stdio.js')]);
  assert.equal(max, LIMIT, `client SDK at ${root} has the same read limit`);
  clients.push({ label: `client SDK ${sdkVersion(root)}`, Client: C, StdioClientTransport: T });
}

/** Characters of error text that put base's error answer line `margin` bytes under the limit. */
function nearLimitErrorChars(margin = 96) {
  const line = JSON.stringify({ result: { content: [{ type: 'text', text: ERROR_PREFIX }], isError: true }, jsonrpc: '2.0', id: 2 });
  return LIMIT - margin - (Buffer.byteLength(line) + 1);
}

/** A stand-in for the PageBolt API on an ephemeral loopback port. */
async function startApi(handler) {
  const requests = [];
  const sockets = new Set();
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url });
      handler(req, res, Buffer.concat(chunks));
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
  };
}

/** Bytes of the JSON-RPC line base would write for generate_pdf with a `b64Len`-char blob. */
function pdfAnswerBytes(path, rawBytes, b64Len, id) {
  const line = JSON.stringify({
    result: {
      content: [
        { type: 'resource', resource: { uri: 'pagebolt://pdf/output.pdf', mimeType: 'application/pdf', blob: '' } },
        { type: 'text', text: `PDF generated successfully.\n  File: ${path}\n  Size: ${rawBytes} bytes\n  Duration: 1ms` },
      ],
    },
    jsonrpc: '2.0',
    id,
  });
  return Buffer.byteLength(line) + 1 + b64Len;
}

/** Largest PDF whose base answer line stays `margin` bytes under the client's limit. */
function nearLimitPdfBytes(path, margin = 96) {
  let b64Len = Math.floor((LIMIT - margin - pdfAnswerBytes(path, 9_999_999, 0, 99)) / 4) * 4;
  const raw = (b64Len / 4) * 3;
  b64Len = Math.ceil(raw / 3) * 4;
  return { raw, b64Len, answerBytes: pdfAnswerBytes(path, raw, b64Len, 99) };
}

async function runScenario(entry, which, client = clients[0]) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'pagebolt-sdk-e2e-')));
  const pdfPath = join(work, 'output.pdf');
  const pdf = nearLimitPdfBytes(pdfPath);
  const pdfB64 = Buffer.alloc(pdf.raw, 0x25).toString('base64');
  assert.equal(pdfB64.length, pdf.b64Len);
  const errorChars = nearLimitErrorChars();
  const api = await startApi((req, res) => {
    if (req.method === 'GET' && req.url === '/api/v1/usage') {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'e'.repeat(errorChars) }));
    }
    if (req.method === 'POST' && req.url === '/api/v1/pdf') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: pdfB64, size_bytes: pdf.raw, duration_ms: 1 }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  const transport = new client.StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: work,
    env: { PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: api.url, ELEVENLABS_API_KEY: '' },
    stderr: 'pipe',
  });
  const mcp = new client.Client({ name: 'pagebolt-sdk-e2e', version: '1.0.0' });
  const transportErrors = [];
  const out = { pdf, errorChars };
  try {
    await mcp.connect(transport);
    // Default transport callbacks are installed by connect(); record errors next to them.
    const sdkOnError = transport.onerror;
    transport.onerror = (err) => { transportErrors.push(String(err && err.message)); sdkOnError?.(err); };

    const listed = await mcp.listTools();
    out.tools = listed.tools.map((t) => t.name).sort();

    if (which === 'error') {
    const res = await mcp.callTool({ name: 'check_usage', arguments: {} }, undefined, { timeout: 120_000 });
    out.err = { isError: !!res.isError, items: res.content.length, text0: res.content[0] && res.content[0].text };
    out.ping3 = await mcp.ping().then(() => true, (e) => `ping failed: ${e.message}`);
    } else if (which === 'sequence') {
    const note = 'n'.repeat(NOTE_CHARS);
    const seq = await mcp.callTool({
      name: 'export_sequence',
      arguments: { name: 'S', save: false, steps: [{ action: 'navigate', url: 'https://example.com', note }] },
    }, undefined, { timeout: 120_000 });
    out.seq = { isError: !!seq.isError, textChars: seq.content.map((c) => (c.text || '').length).reduce((a, b) => a + b, 0), carriesNote: seq.content.some((c) => (c.text || '').includes(note)) };
    out.ping1 = await mcp.ping().then(() => true, (e) => `ping failed: ${e.message}`);
    } else {

    const res = await mcp.callTool({ name: 'generate_pdf', arguments: { url: 'https://example.com' } }, undefined, { timeout: 120_000 });
    const resource = res.content.find((c) => c.type === 'resource');
    out.pdfCall = {
      isError: !!res.isError,
      blobChars: resource ? resource.resource.blob.length : 0,
      text: (res.content.find((c) => c.type === 'text') || {}).text || '',
    };
    out.file = existsSync(pdfPath) ? statSync(pdfPath).size : null;
    out.ping2 = await mcp.ping().then(() => true, (e) => `ping failed: ${e.message}`);
    }
  } catch (err) {
    out.error = String(err && err.message);
  } finally {
    out.transportErrors = transportErrors;
    out.posts = api.requests.filter((r) => r.method !== 'GET').map((r) => r.url);
    out.gets = api.requests.filter((r) => r.method === 'GET').map((r) => r.url);
    await mcp.close().catch(() => {});
    await api.close();
    rmSync(work, { recursive: true, force: true });
  }
  return out;
}

const targets = [['this checkout', HEAD_ENTRY, 19]];
if (BASE_ENTRY && existsSync(BASE_ENTRY)) targets.push(['base 31fb519', BASE_ENTRY, 19]);
for (const pair of (process.env.PAGEBOLT_EXTRA_BASES || '').split(',').filter(Boolean)) {
  const [label, dir] = pair.split('=');
  const entry = join(dir, 'src', 'index.mjs');
  assert.ok(existsSync(entry), `PAGEBOLT_EXTRA_BASES: ${entry}`);
  targets.push([label, entry, null]);
}

function assertConnected(r, tools) {
  assert.equal(r.error, undefined, `call failed: ${r.error}; transport errors: ${JSON.stringify(r.transportErrors)}`);
  assert.deepEqual(r.transportErrors, [], 'no transport error (e.g. ReadBuffer exceeded maximum size)');
  if (tools) assert.equal(r.tools.length, tools, `listTools: all ${tools} tools`);
  else assert.ok(r.tools.includes('check_usage') && r.tools.includes('generate_pdf') && r.tools.includes('export_sequence'), 'listTools');
}

for (const [label, entry, tools] of targets) {
  for (const client of clients) {
  const tag = `${label}, ${client.label}`;
  test(`real SDK client (${tag}): listTools, export_sequence save:false with a 5,500,000-char note is answered, then ping`, { timeout: 300_000 }, async () => {
    const r = await runScenario(entry, 'sequence', client);
    assertConnected(r, tools);
    assert.equal(r.seq.isError, false);
    assert.ok(r.seq.carriesNote, 'the sequence answer carries the 5.5 MB note');
    assert.equal(r.ping1, true, 'the connection is still up after the sequence answer');
    assert.deepEqual(r.posts, [], 'no HTTP request');
  });

  test(`real SDK client (${tag}): listTools, generate_pdf with ~7.9 MB of PDF data (answer near the 10 MiB limit) is answered and written, then ping`, { timeout: 300_000 }, async () => {
    const r = await runScenario(entry, 'pdf', client);
    assertConnected(r, tools);
    assert.ok(r.pdf.answerBytes > LIMIT - 1024 && r.pdf.answerBytes <= LIMIT, `the PDF answer is near the client's limit (${r.pdf.answerBytes} of ${LIMIT} bytes)`);
    assert.ok(r.pdf.raw > 7_800_000, `about 7.9 MB of PDF data (${r.pdf.raw} bytes)`);
    assert.equal(r.pdfCall.isError, false);
    assert.equal(r.pdfCall.blobChars, r.pdf.b64Len, 'the embedded PDF arrives whole');
    assert.match(r.pdfCall.text, /^PDF generated successfully\./);
    assert.equal(r.file, r.pdf.raw, 'output.pdf written');
    assert.equal(r.ping2, true, 'the connection is still up after the PDF answer');
    assert.deepEqual(r.posts, ['/api/v1/pdf'], 'one POST, no other billable request');
  });

  test(`real SDK client (${tag}): check_usage HTTP 500 with a ${nearLimitErrorChars().toLocaleString('en-US')}-char error (answer 96 bytes under the limit) is answered without guidance, then ping`, { timeout: 300_000 }, async () => {
    const r = await runScenario(entry, 'error', client);
    assertConnected(r, tools);
    assert.equal(r.err.isError, true);
    assert.equal(r.err.items, 1, 'only the original error text: guidance would push the answer over the limit');
    assert.equal(r.err.text0, ERROR_PREFIX + 'e'.repeat(r.errorChars), 'the original error text, whole');
    assert.equal(r.ping3, true, 'the connection is still up after the error answer');
    assert.deepEqual(r.gets, ['/api/v1/usage', '/api/v1/usage'], 'the request and its one retry, as on 1.17.1');
    assert.deepEqual(r.posts, []);
  });
  }
}
