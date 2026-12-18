// Review round 3 (architect packet): the outgoing message budget is a
// property of the hosted transport's send, not an estimate. Every message the
// server writes is measured as the transport writes it (UTF-8 bytes of
// JSON.stringify) and is either within the budget, replaced by a smaller one
// (guidance dropped first, then a fixed bounded error; the id unchanged),
// dropped (a notification), or not sent at all (the transport closes). Request
// ids are limited to 256 bytes: refused at admission (HTTP 400, -32600, id
// null) by hostedAdmission, and never dispatched by the onmessage backstop.
//
// The decisive check runs the end-to-end byte bound in child processes whose
// module loader swaps fitMessage (the shaper) and/or sealMessage for an
// identity: with the shaper gone the bound still holds; with the seal gone it
// does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPageboltServer } from '../src/server.mjs';
import {
  sealMessage, hostedAdmission, MAX_REQUEST_ID_BYTES, SEALED_RESULT_TEXT, SEALED_ERROR_MESSAGE, MIN_MESSAGE_BYTES,
} from '../src/delivery/hosted.mjs';
import { runByteBound, BUDGETS, IDS } from './helpers/seal-e2e.mjs';
import { reply } from './helpers/hosted.mjs';

const bytes = (m) => Buffer.byteLength(JSON.stringify(m), 'utf8');

/** A transport double that records what it writes; connected to a hosted server at `budget`. */
async function sealedTransport(budget, fetch = async () => reply({ ok: true })) {
  let upstream = 0;
  const server = createPageboltServer({
    apiKey: 'pf_live_seal', baseUrl: 'http://api.test', mode: 'hosted', policy: { maxMessageBytes: budget },
    fetch: async (...a) => { upstream += 1; return fetch(...a); },
  });
  const wire = [];
  const errors = [];
  const t = {
    closed: false,
    async start() {},
    async send(message) { wire.push({ bytes: bytes(message), message }); },
    async close() { if (!this.closed) { this.closed = true; if (this.onclose) this.onclose(); } },
  };
  server.server.onerror = (e) => errors.push(e);
  await server.connect(t);
  return { server, t, wire, errors, upstream: () => upstream };
}

/** Payloads that are over every budget (and one that only guidance pushes over). */
function payloads(budget, id) {
  const envelope = (result) => ({ result, jsonrpc: '2.0', id });
  // An error text sized so that the message fits WITHOUT the guidance item and not with it.
  const guidance = `How to fix: the account has no requests left (HTTP 402). Upgrade or top up at https://pagebolt.dev/upgrade?plan=${'€'.repeat(2000)}; check_usage shows what is left.`;
  const base = envelope({ content: [{ type: 'text', text: '' }, { type: 'text', text: guidance }], isError: true });
  const fill = budget - bytes(base) + bytes({ type: 'text', text: guidance }) - 20; // leaves the guidance-less message under budget
  const errText = 'é'.repeat(Math.floor(fill / 2));
  return {
    multibyteText: envelope({ content: [{ type: 'text', text: '€'.repeat(budget) }] }),
    guidanceTail: envelope({ content: [{ type: 'text', text: errText }, { type: 'text', text: guidance }], isError: true }),
    structured: envelope({ content: [{ type: 'text', text: 'ok' }], structuredContent: { blob: '"\\'.repeat(budget) } }),
    resourcesRead: envelope({ contents: [{ uri: 'pagebolt://api-docs', mimeType: 'text/plain', text: 'ü'.repeat(budget) }] }),
    longError: { jsonrpc: '2.0', id, error: { code: -32602, message: `Invalid arguments: ${'\u2028'.repeat(budget)}` } },
    progress: { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'p', progress: 1, message: 'p'.repeat(budget) } },
    small: envelope({ content: [{ type: 'text', text: 'fits' }] }),
  };
}

for (const budget of BUDGETS) {
  for (const id of IDS) {
    test(`seal @${budget}, id of ${bytes(id)} bytes: every message sent is within the budget, the id is unchanged, guidance goes before content`, async () => {
      const { server, t, wire, errors } = await sealedTransport(budget);
      try {
        const p = payloads(budget, id);
        for (const [name, message] of Object.entries(p)) {
          const before = wire.length;
          await t.send(message);
          const out = wire.slice(before);
          for (const w of out) assert.ok(w.bytes <= budget, `${name}: ${w.bytes} bytes sent`);
          if (name === 'progress') { assert.equal(out.length, 0, 'an oversized notification is dropped'); continue; }
          assert.equal(out.length, 1, `${name}: exactly one message`);
          const sent = out[0].message;
          assert.deepEqual(sent.id, id, `${name}: id unchanged`);
          if (name === 'small') assert.equal(sent, message, 'a message that fits is sent as is');
          if (name === 'guidanceTail') {
            assert.equal(sent.result.content.length, 1, 'only the guidance item went');
            assert.equal(sent.result.content[0].text, message.result.content[0].text, 'the error text is unchanged');
            assert.equal(sent.result.isError, true);
          }
          if (name === 'multibyteText' || name === 'structured') {
            assert.deepEqual(sent.result, { content: [{ type: 'text', text: SEALED_RESULT_TEXT }], isError: true });
          }
          if (name === 'resourcesRead' || name === 'longError') {
            assert.deepEqual(sent.error, { code: -32603, message: SEALED_ERROR_MESSAGE });
          }
        }
        assert.equal(t.closed, false, 'nothing here needed the transport closed');
        assert.deepEqual(errors, []);
      } finally {
        await server.close();
      }
    });
  }
}

test('seal: an id over the limit (admission bypassed) with no fitting replacement: nothing is sent, the transport closes, onerror reports it', async () => {
  const { server, t, wire, errors } = await sealedTransport(65_536);
  try {
    await t.send({ result: { content: [{ type: 'text', text: 'x' }] }, jsonrpc: '2.0', id: 'i'.repeat(900_000) });
    assert.equal(wire.length, 0);
    assert.equal(t.closed, true);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /did not fit in 65536 bytes/);
  } finally {
    await server.close();
  }
});

test('seal: the onmessage backstop never dispatches an id over 256 bytes (no tool runs, no PageBolt request); 256 bytes is dispatched', async () => {
  const { server, t, wire, errors, upstream } = await sealedTransport(900_000);
  try {
    const call = (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'check_usage', arguments: {} } });
    t.onmessage(call('i'.repeat(254)));
    for (let i = 0; i < 50 && !wire.some((w) => w.message.id === 'i'.repeat(254)); i++) await new Promise((r) => setImmediate(r));
    assert.equal(upstream(), 1, 'the 256-byte id ran');
    assert.ok(wire.some((w) => w.message.id === 'i'.repeat(254)));
    const sentBefore = wire.length;
    t.onmessage(call('i'.repeat(255))); // 257 bytes as JSON
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(upstream(), 1, 'no PageBolt request for the long id');
    assert.equal(wire.length, sentBefore, 'nothing sent for it');
    assert.equal(t.closed, true);
    assert.match(errors[0].message, /longer than 256 bytes was not dispatched/);
  } finally {
    await server.close();
  }
});

test('admission: hostedAdmission refuses an id over 256 bytes with HTTP 400, -32600, id null; integers, UUIDs and 256 bytes pass', () => {
  assert.equal(MAX_REQUEST_ID_BYTES, 256);
  const ok = (body) => assert.deepEqual(hostedAdmission(body), { ok: true });
  ok({ jsonrpc: '2.0', id: Number.MAX_SAFE_INTEGER, method: 'tools/call' });
  ok({ jsonrpc: '2.0', id: '0b8f6c2e-2f5d-4a5b-9b1e-6a7c1d2e3f40', method: 'ping' });
  ok({ jsonrpc: '2.0', id: 'i'.repeat(254), method: 'ping' });
  ok({ jsonrpc: '2.0', id: 'é'.repeat(127), method: 'ping' });
  ok({ jsonrpc: '2.0', method: 'notifications/initialized' });
  ok('not an object');
  for (const body of [
    { jsonrpc: '2.0', id: 'i'.repeat(255), method: 'ping' },
    { jsonrpc: '2.0', id: 'é'.repeat(128), method: 'ping' },
    { jsonrpc: '2.0', id: 'i'.repeat(900_000), method: 'tools/call' },
    [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 'x'.repeat(300), result: {} }],
  ]) {
    const r = hostedAdmission(body);
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(r.body.jsonrpc, '2.0');
    assert.equal(r.body.id, null);
    assert.equal(r.body.error.code, -32600);
    assert.match(r.body.error.message, /longer than 256 bytes/);
  }
});

test('seal: the fixed replacements with a 256-byte id fit the smallest budget', () => {
  const id = 'é'.repeat(127);
  for (const m of [
    { result: { content: [{ type: 'text', text: SEALED_RESULT_TEXT }], isError: true }, jsonrpc: '2.0', id },
    { jsonrpc: '2.0', id, error: { code: -32603, message: SEALED_ERROR_MESSAGE } },
  ]) assert.ok(bytes(m) < MIN_MESSAGE_BYTES);
  assert.equal(MIN_MESSAGE_BYTES, 65_536);
  // sealMessage is pure: a message that fits is returned as is.
  const small = { jsonrpc: '2.0', id: 1, result: { content: [] } };
  assert.equal(sealMessage(small, 65_536).message, small);
});

test('byte bound end to end (budgets 65,536 / 900,000 / 1,047,552; ids 1, 256 B ASCII, 256 B multibyte; seven large cases incl. the 402 multibyte billing URL)', async () => {
  const failures = await runByteBound(createPageboltServer);
  assert.deepEqual(failures, []);
});

const MAIN = fileURLToPath(new URL('./helpers/seal-swap-main.mjs', import.meta.url));
const swapRun = (swap) => {
  const r = spawnSync(process.execPath, [MAIN], { env: { ...process.env, SEAL_SWAP_MAIN: '1', SEAL_SWAP: swap }, encoding: 'utf8', timeout: 600_000, killSignal: 'SIGKILL' });
  const line = (r.stdout || '').trim().split('\n').pop();
  let out = null;
  try { out = JSON.parse(line); } catch { /* reported below */ }
  return { status: r.status, out, stderr: (r.stderr || '').slice(-2000) };
};

test('decisive: with fitMessage swapped for an identity (no shaping at all) the end-to-end byte bound still holds', () => {
  const r = swapRun('fit');
  assert.ok(r.out, `no result line: ${r.stderr}`);
  assert.equal(r.out.swapped.fit, true, 'the loader swap was active');
  assert.deepEqual(r.out.failures, []);
  assert.equal(r.status, 0);
});

test('decisive: with sealMessage swapped for an identity the end-to-end byte bound fails (the 402 multibyte-URL case, with and without the shaper)', () => {
  for (const swap of ['seal', 'fit,seal']) {
    const r = swapRun(swap);
    assert.ok(r.out, `${swap}: no result line: ${r.stderr}`);
    assert.equal(r.out.swapped.seal, true, `${swap}: the loader swap was active`);
    assert.equal(r.status, 1, `${swap}: the bound must fail without the seal`);
    const want = swap === 'seal' ? 'billing402 @1047552' : 'billing402 @';
    assert.ok(r.out.failures.some((f) => f.startsWith(want)), `${swap}: ${JSON.stringify(r.out.failures.slice(0, 3))}`);
  }
});
