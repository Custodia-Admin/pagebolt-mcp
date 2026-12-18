// End-to-end with the REAL MCP SDK client: Client + StdioClientTransport with
// their default settings, against the server spawned over stdio. The SDK
// client closes the connection once one message passes its read buffer
// (10,485,760 bytes), so every answer 1.17.1 delivered to such a client must
// still fit: a 5.5 MB export_sequence and a near-limit generate_pdf, each
// followed by a ping on the same connection.
//
// Runs against this checkout always; also against base 31fb519 when
// PAGEBOLT_DIFF_BASE points at a checkout of it (with its node_modules).
// Ephemeral loopback port, private working directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, statSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/sdk/shared/stdio.js';

const HEAD_ENTRY = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const BASE_ENTRY = process.env.PAGEBOLT_DIFF_BASE ? join(process.env.PAGEBOLT_DIFF_BASE, 'src', 'index.mjs') : null;
const LIMIT = STDIO_DEFAULT_MAX_BUFFER_SIZE; // 10,485,760
const NOTE_CHARS = 5_500_000;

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

async function runScenario(entry, which) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'pagebolt-sdk-e2e-')));
  const pdfPath = join(work, 'output.pdf');
  const pdf = nearLimitPdfBytes(pdfPath);
  const pdfB64 = Buffer.alloc(pdf.raw, 0x25).toString('base64');
  assert.equal(pdfB64.length, pdf.b64Len);
  const api = await startApi((req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/pdf') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: pdfB64, size_bytes: pdf.raw, duration_ms: 1 }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: work,
    env: { PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: api.url, ELEVENLABS_API_KEY: '' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'pagebolt-sdk-e2e', version: '1.0.0' });
  const transportErrors = [];
  const out = { pdf };
  try {
    await client.connect(transport);
    // Default transport callbacks are installed by connect(); record errors next to them.
    const sdkOnError = transport.onerror;
    transport.onerror = (err) => { transportErrors.push(String(err && err.message)); sdkOnError?.(err); };

    const listed = await client.listTools();
    out.tools = listed.tools.map((t) => t.name).sort();

    if (which === 'sequence') {
    const note = 'n'.repeat(NOTE_CHARS);
    const seq = await client.callTool({
      name: 'export_sequence',
      arguments: { name: 'S', save: false, steps: [{ action: 'navigate', url: 'https://example.com', note }] },
    }, undefined, { timeout: 120_000 });
    out.seq = { isError: !!seq.isError, textChars: seq.content.map((c) => (c.text || '').length).reduce((a, b) => a + b, 0), carriesNote: seq.content.some((c) => (c.text || '').includes(note)) };
    out.ping1 = await client.ping().then(() => true, (e) => `ping failed: ${e.message}`);
    } else {

    const res = await client.callTool({ name: 'generate_pdf', arguments: { url: 'https://example.com' } }, undefined, { timeout: 120_000 });
    const resource = res.content.find((c) => c.type === 'resource');
    out.pdfCall = {
      isError: !!res.isError,
      blobChars: resource ? resource.resource.blob.length : 0,
      text: (res.content.find((c) => c.type === 'text') || {}).text || '',
    };
    out.file = existsSync(pdfPath) ? statSync(pdfPath).size : null;
    out.ping2 = await client.ping().then(() => true, (e) => `ping failed: ${e.message}`);
    }
  } catch (err) {
    out.error = String(err && err.message);
  } finally {
    out.transportErrors = transportErrors;
    out.posts = api.requests.filter((r) => r.method !== 'GET').map((r) => r.url);
    await client.close().catch(() => {});
    await api.close();
    rmSync(work, { recursive: true, force: true });
  }
  return out;
}

const targets = [['this checkout', HEAD_ENTRY]];
if (BASE_ENTRY && existsSync(BASE_ENTRY)) targets.push(['base 31fb519', BASE_ENTRY]);

function assertConnected(r) {
  assert.equal(r.error, undefined, `call failed: ${r.error}; transport errors: ${JSON.stringify(r.transportErrors)}`);
  assert.deepEqual(r.transportErrors, [], 'no transport error (e.g. ReadBuffer exceeded maximum size)');
  assert.equal(r.tools.length, 19, 'listTools: all 19 tools');
}

for (const [label, entry] of targets) {
  test(`real SDK client (${label}): listTools, export_sequence save:false with a 5,500,000-char note is answered, then ping`, { timeout: 300_000 }, async () => {
    const r = await runScenario(entry, 'sequence');
    assertConnected(r);
    assert.equal(r.seq.isError, false);
    assert.ok(r.seq.carriesNote, 'the sequence answer carries the 5.5 MB note');
    assert.equal(r.ping1, true, 'the connection is still up after the sequence answer');
    assert.deepEqual(r.posts, [], 'no HTTP request');
  });

  test(`real SDK client (${label}): listTools, generate_pdf with ~7.9 MB of PDF data (answer near the 10 MiB limit) is answered and written, then ping`, { timeout: 300_000 }, async () => {
    const r = await runScenario(entry, 'pdf');
    assertConnected(r);
    assert.ok(r.pdf.answerBytes > LIMIT - 1024 && r.pdf.answerBytes <= LIMIT, `the PDF answer is near the client's limit (${r.pdf.answerBytes} of ${LIMIT} bytes)`);
    assert.ok(r.pdf.raw > 7_800_000, `about 7.9 MB of PDF data (${r.pdf.raw} bytes)`);
    assert.equal(r.pdfCall.isError, false);
    assert.equal(r.pdfCall.blobChars, r.pdf.b64Len, 'the embedded PDF arrives whole');
    assert.match(r.pdfCall.text, /^PDF generated successfully\./);
    assert.equal(r.file, r.pdf.raw, 'output.pdf written');
    assert.equal(r.ping2, true, 'the connection is still up after the PDF answer');
    assert.deepEqual(r.posts, ['/api/v1/pdf'], 'one POST, no other billable request');
  });
}
