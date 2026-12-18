// Review round 2, MUST 1: one hosted answer is ONE JSON-RPC message in ONE
// SSE event, and the Python MCP SDK refuses an event above 1,048,576 bytes.
// Every hosted result is held to an outgoing budget (default 900,000 bytes)
// measured on the serialized message the server actually sends (content,
// structuredContent, base64, JSON escaping, request id). These tests measure
// the message at the server transport. The real-client tests over Streamable
// HTTP (TypeScript and Python SDKs) are in hosted-streamable-http.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPageboltServer } from '../src/server.mjs';
import { formatBytes } from '../src/delivery/hosted.mjs';

// Spec values, not imported (this file must also load against a tree without the budget):
const SSE_EVENT_LIMIT_BYTES = 1_048_576; // Python MCP SDK default SSE event limit
const MAX_MESSAGE_BYTES_CEILING = SSE_EVENT_LIMIT_BYTES - 1024; // 1 MiB minus framing
const MIN_MESSAGE_BYTES = 96 * 1024;
const DEFAULT_MESSAGE_BYTES = 900_000;
/** Upper bound before the actual envelope is measured. */
const inlineCapacityBytes = (budget) => Math.floor(budget / 4) * 3;
import { stubApi, reply, textOf, HOSTED_CALLS } from './helpers/hosted.mjs';
import { CASES, caseApi, inspectBody, BILLING_URL_MULTIBYTE } from './helpers/big-results.mjs';

/**
 * A hosted server whose transport records the serialized size of every
 * response it sends (exactly the JSON the Streamable HTTP transport writes
 * into its SSE event). `fn(client, sizes, calls, raw)`; raw(message) sends a
 * hand-made JSON-RPC request and resolves with its response.
 */
async function measured({ handler, policy }, fn) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    let body;
    if (init.body) { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    const call = { url: String(url), method: init.method || 'GET', body, headers: init.headers || {}, signal: init.signal };
    calls.push(call);
    return handler(call);
  };
  const server = createPageboltServer({ apiKey: 'pf_live_budget', baseUrl: 'http://api.test', mode: 'hosted', fetch, policy });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const sizes = [];
  const send = st.send.bind(st);
  st.send = async (message, opts) => {
    if (message && ('result' in message || 'error' in message)) sizes.push({ id: message.id, bytes: Buffer.byteLength(JSON.stringify(message), 'utf8') });
    return send(message, opts);
  };
  const client = new Client({ name: 'budget', version: '0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const raw = async (message) => {
    const pending = new Promise((resolve) => {
      const prev = ct.onmessage;
      ct.onmessage = (m) => { if (m.id === message.id) { ct.onmessage = prev; resolve(m); } else if (prev) prev(m); };
    });
    await ct.send(message);
    return pending;
  };
  try {
    await fn(client, sizes, calls, raw);
  } finally {
    await client.close();
    await server.close();
  }
}

const lastSize = (sizes) => sizes[sizes.length - 1].bytes;
const images = (r) => r.content.filter((c) => c.type === 'image');

// ─── The reviewer's three reproductions (Python default limit) ─────
test('budget: take_screenshot of a 787,127-byte PNG is a bounded, truthful result (no image, says why, what to ask for)', async () => {
  await measured({ handler: caseApi('screenshot787') }, async (client, sizes, calls) => {
    const r = await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
    assert.ok(lastSize(sizes) <= DEFAULT_MESSAGE_BYTES, `message is ${lastSize(sizes)} bytes`);
    assert.equal(images(r).length, 0);
    assert.equal(r.isError, true, 'the product (the image) is not in the result');
    assert.match(textOf(r), /768\.7 KiB/);
    assert.match(textOf(r), /900,000 bytes/);
    assert.match(textOf(r), /jpeg|webp/);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
  });
});

test('budget: run_sequence with two 393,595-byte PNGs returns the first, withholds the second with a note, is not an error', async () => {
  await measured({ handler: caseApi('sequence2x393') }, async (client, sizes) => {
    const r = await client.callTool({ name: 'run_sequence', arguments: CASES.sequence2x393.args });
    assert.ok(lastSize(sizes) <= DEFAULT_MESSAGE_BYTES, `message is ${lastSize(sizes)} bytes`);
    assert.notEqual(r.isError, true);
    assert.equal(images(r).length, 1);
    assert.equal(Buffer.from(images(r)[0].data, 'base64').length, 393_595);
    assert.match(textOf(r), /An image output of 384\.4 KiB was withheld/);
    assert.match(textOf(r), /Sequence complete: 3\/3 steps, 2 outputs/);
  });
});

test('budget: inspect_page with a 524,950-byte answer fits, and the data URI is not repeated in structuredContent', async () => {
  await measured({ handler: caseApi('inspect525') }, async (client, sizes) => {
    const r = await client.callTool({ name: 'inspect_page', arguments: { url: 'https://example.com' } });
    const size = lastSize(sizes);
    assert.ok(size <= DEFAULT_MESSAGE_BYTES, `message is ${size} bytes`);
    assert.ok(size < 600_000, `the URI is sent once (message ${size} bytes)`);
    assert.notEqual(r.isError, true);
    const uri = inspectBody(524_950).images[0].src;
    assert.ok(textOf(r).includes(uri), 'the text carries the data URI');
    assert.equal(r.structuredContent.images[0].src, undefined, 'structuredContent does not repeat it');
    assert.equal(r.structuredContent.images[0].selector, 'img.hero');
    assert.match(r.structuredContent.withheld, /images\[0\]\.src/);
    assert.match(r.structuredContent.withheld, /text content carries/);
  });
});

// ─── Shapes the reviewer did not try ────────────────────────────
test('budget: a 3 MB page inventory is cut inside its untrusted block, which stays closed by its own END marker', async () => {
  await measured({ handler: caseApi('inspect3mb') }, async (client, sizes) => {
    const r = await client.callTool({ name: 'inspect_page', arguments: { url: 'https://example.com' } });
    assert.ok(lastSize(sizes) <= DEFAULT_MESSAGE_BYTES, `message is ${lastSize(sizes)} bytes`);
    const t = textOf(r);
    const begin = /----- BEGIN UNTRUSTED PAGE CONTENT (pbu_[0-9a-f]+) -----/.exec(t);
    assert.ok(begin);
    const endAt = t.indexOf(`----- END UNTRUSTED PAGE CONTENT ${begin[1]} -----`);
    assert.ok(endAt > begin.index, 'the block is closed');
    const note = t.indexOf('(Text truncated:');
    assert.ok(note > endAt, 'the truncation note is outside (after) the block');
    assert.match(t.slice(note), /characters were withheld so that the whole result fits in 900,000 bytes.*maxElements/s);
    assert.ok(r.structuredContent.withheld, 'structuredContent says what it left out');
  });
});

test('budget: a 3 MB API error body becomes a bounded error whose framed API text stays closed (guidance item included)', async () => {
  await measured({ handler: caseApi('error3mb') }, async (client, sizes, calls) => {
    const r = await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
    assert.ok(lastSize(sizes) <= DEFAULT_MESSAGE_BYTES, `message is ${lastSize(sizes)} bytes`);
    assert.equal(r.isError, true);
    const t = textOf(r);
    const open = /\[UNTRUSTED API TEXT (pbu_[0-9a-f]+)\]/.exec(t);
    assert.ok(open);
    assert.ok(t.indexOf(`[END UNTRUSTED API TEXT ${open[1]}]`) > open.index, 'the inline frame is closed');
    assert.match(t, /How to fix: PageBolt had a server-side error \(HTTP 500\)/, 'runTool guidance still appended');
    assert.equal(calls.length, 1, 'the POST is not resent');
  });
});

test('budget: guidance that fits stays (long base URL); guidance that does not fit is dropped by the seal, never the error text', async () => {
  const bigBody = (extra) => ({ error: `Quota: ${'q'.repeat(2_000_000)}`, ...extra });
  for (const [label, status, extra, kept] of [
    ['429, 3,000-char base URL', 429, {}, true],
    ['402, 100,000-char billing URL', 402, { upgrade_url: `https://pagebolt.dev/upgrade?${'u'.repeat(100_000)}` }, false],
    ['402, multibyte billing URL (2,000 chars, 6,000+ bytes)', 402, { upgrade_url: BILLING_URL_MULTIBYTE }, false],
  ]) {
    const server = createPageboltServer({ apiKey: 'k', mode: 'hosted', baseUrl: `http://api.test/${'p'.repeat(3000)}`, fetch: async () => reply(bigBody(extra), { status }) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const sizes = [];
    const send = st.send.bind(st);
    st.send = async (m, o) => { if (m && 'result' in m) sizes.push(Buffer.byteLength(JSON.stringify(m), 'utf8')); return send(m, o); };
    const client = new Client({ name: 'g', version: '0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const r = await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, new RegExp(`^Screenshot error: PageBolt API error \\(${status}\\): `), `${label}: the error text comes first, unchanged`);
      assert.equal(/How to fix:/.test(textOf(r)), kept, `${label}: guidance ${kept ? 'kept' : 'dropped'}`);
      // sizes[0] is the initialize answer; the tool result is the last message.
      const size = sizes[sizes.length - 1];
      assert.ok(size > 850_000, `${label}: the API text fills the budget (message ${size} bytes)`);
      assert.ok(size <= DEFAULT_MESSAGE_BYTES, `${label}: message is ${size} bytes`);
    } finally {
      await client.close();
      await server.close();
    }
  }
});

test('budget: observe_page keeps its text view (a floor) and withholds a screenshot that no longer fits', async () => {
  await measured({ handler: caseApi('observeShotAndText') }, async (client, sizes) => {
    const r = await client.callTool({ name: 'observe_page', arguments: { url: 'https://example.com', includeScreenshot: true, includeContent: true } });
    assert.ok(lastSize(sizes) <= DEFAULT_MESSAGE_BYTES, `message is ${lastSize(sizes)} bytes`);
    assert.notEqual(r.isError, true, 'observe_page is a text tool');
    assert.equal(images(r).length, 0, 'the screenshot is withheld');
    assert.match(textOf(r), /An image output of 585\.9 KiB was withheld/);
    assert.ok(textOf(r).includes('Element number 2499'), 'the whole text view is kept');
    assert.doesNotMatch(textOf(r), /Text truncated/);
  });
});

test('budget: a request id longer than 256 bytes is never dispatched: no PageBolt request, nothing sent, the transport closes', async () => {
  await measured({ handler: caseApi('inspect525') }, async (client, sizes, calls, raw) => {
    const before = sizes.length;
    const closed = new Promise((resolve) => { client.onclose = resolve; });
    const answered = raw({ jsonrpc: '2.0', id: 'i'.repeat(400_000), method: 'tools/call', params: { name: 'inspect_page', arguments: { url: 'https://example.com' } } });
    const outcome = await Promise.race([closed.then(() => 'closed'), answered.then(() => 'answered'), new Promise((r) => setTimeout(() => r('timeout'), 5000))]);
    assert.equal(outcome, 'closed');
    assert.equal(calls.length, 0, 'no PageBolt request');
    assert.equal(sizes.length, before, 'nothing sent');
  });
});

test('budget: results that fit are unchanged (every hosted tool against the stub: no note, no withheld field)', async () => {
  for (const [name, args] of HOSTED_CALLS) {
    await measured({ handler: stubApi() }, async (client) => {
      const r = await client.callTool({ name, arguments: args });
      assert.doesNotMatch(textOf(r), /was withheld|Text truncated/, name);
      if (r.structuredContent) assert.equal(r.structuredContent.withheld, undefined, name);
    });
  }
});

test('budget: a short data URI (< 1,024 chars) stays in structuredContent; a long one is not repeated even under budget', async () => {
  const short = `data:image/png;base64,${'A'.repeat(500)}`;
  const long = `data:image/png;base64,${'B'.repeat(50_000)}`;
  await measured({ handler: () => reply({ title: 't', url: 'https://e.com', images: [{ alt: 'a', src: short, selector: 'img.a' }, { alt: 'b', src: long, selector: 'img.b' }], duration_ms: 1 }) }, async (client) => {
    const r = await client.callTool({ name: 'inspect_page', arguments: { url: 'https://example.com' } });
    assert.equal(r.structuredContent.images[0].src, short);
    assert.equal(r.structuredContent.images[1].src, undefined);
    assert.ok(textOf(r).includes(long));
  });
});

// ─── Policy ───────────────────────────────────────────────────────
test('budget: a fitting error keeps its tail and optional guidance', async () => {
  for (const budget of [MIN_MESSAGE_BYTES, DEFAULT_MESSAGE_BYTES]) {
    const error = 'q'.repeat(budget - 3000) + ' complete';
    await measured({ policy: { maxMessageBytes: budget }, handler: () => reply({ error }, { status: 402 }) }, async (client, sizes) => {
      const r = await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
      assert.ok(r.content[0].text.includes(error));
      assert.match(r.content.at(-1).text, /^How to fix:/);
      assert.ok(lastSize(sizes) <= budget);
    });
  }
});

test('budget policy: maxMessageBytes is operator-settable, never above 1 MiB minus framing, never below 96 KiB', async () => {
  const make = (maxMessageBytes) => createPageboltServer({ apiKey: 'k', mode: 'hosted', fetch: async () => reply({}), policy: { maxMessageBytes } });
  const lib = await import('../src/delivery/hosted.mjs');
  assert.equal(lib.MAX_MESSAGE_BYTES_CEILING, MAX_MESSAGE_BYTES_CEILING);
  assert.equal(lib.DEFAULT_MESSAGE_BYTES, DEFAULT_MESSAGE_BYTES);
  make(MAX_MESSAGE_BYTES_CEILING);
  make(MIN_MESSAGE_BYTES);
  for (const bad of [MAX_MESSAGE_BYTES_CEILING + 1, SSE_EVENT_LIMIT_BYTES, 8 * 1024 * 1024, MIN_MESSAGE_BYTES - 1, 0, -1, 1.5, '900000', null]) {
    if (bad === null) continue;
    assert.throws(() => make(bad), /maxMessageBytes/, String(bad));
  }
});

test('budget policy: a supplied maxMessageBytes is the limit applied, and the advertised limits follow it', async () => {
  const policy = { maxMessageBytes: 200_000 };
  const img = 90_000; // base64 120,000 bytes: one fits, two do not
  await measured({ policy, handler: caseApi('sequenceN', { n: 2, bytes: img }) }, async (client, sizes) => {
    const r = await client.callTool({ name: 'run_sequence', arguments: CASES.sequence2x393.args });
    assert.ok(lastSize(sizes) <= 200_000, `message is ${lastSize(sizes)} bytes`);
    assert.equal(images(r).length, 1);
    assert.match(textOf(r), /200,000 bytes/);
    const { tools } = await client.listTools();
    const shot = tools.find((t) => t.name === 'take_screenshot');
    assert.ok(shot.description.includes(formatBytes(inlineCapacityBytes(200_000))), shot.description);
    assert.match(client.getInstructions(), /at most 200,000 bytes/);
  });
});

test('budget: default instructions and descriptions state the real limit (no stale "4 MiB")', async () => {
  await measured({ handler: stubApi() }, async (client) => {
    const { tools } = await client.listTools();
    for (const t of tools) assert.doesNotMatch(t.description, /4 MiB/, t.name);
    assert.doesNotMatch(client.getInstructions(), /4 MiB/);
    assert.match(client.getInstructions(), /at most 900,000 bytes/);
    const pdf = tools.find((t) => t.name === 'generate_pdf');
    assert.ok(pdf.description.includes(formatBytes(inlineCapacityBytes(DEFAULT_MESSAGE_BYTES))));
  });
});

test('budget: the api-docs resource text is held to the message budget (the embedded fallback answers instead)', async () => {
  for (const [len, expectDocs] of [[950_000, false], [897_000, true], [100_000, true]]) {
    const docs = 'd'.repeat(len);
    const server = createPageboltServer({ apiKey: 'k', mode: 'hosted', baseUrl: 'http://api.test', fetch: async () => ({ ok: true, status: 200, type: 'basic', headers: { get: () => null }, text: async () => docs }) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'd', version: '0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const r = await client.readResource({ uri: 'pagebolt://api-docs' });
      assert.equal(r.contents[0].text === docs, expectDocs, `${len}: ${r.contents[0].text.slice(0, 60)}`);
    } finally {
      await client.close();
      await server.close();
    }
  }
});
