// Hosted byte-bound check, end to end in one process: a hosted server per
// (budget, case), a client over an in-memory transport, and the size of every
// message the server transport writes. Exports only (node --test loads every
// .mjs under test/). Used by test/hosted-message-seal.test.mjs in-process and
// by test/helpers/seal-swap-main.mjs in a child process whose module loader
// swaps fitMessage and/or sealMessage for an identity (the decisive check).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { caseApi, CASES } from './big-results.mjs';

/** Budgets under test: the policy floor, the default, the ceiling (1 MiB minus framing). Literal spec values. */
export const BUDGETS = [98_304, 900_000, 1_047_552];
/** Request ids under test: an integer, the 256-byte limit (ASCII), the 256-byte limit (2-byte UTF-8 chars). */
export const IDS = [1, 'i'.repeat(254), 'é'.repeat(127)];
/** Results that do not fit any budget without the seal or the shaper (plus two that fit the larger ones). */
export const BYTE_CASES = ['billing402', 'inspect3mb', 'error3mb', 'screenshot787', 'sequence2x393', 'inspect525', 'observeShotAndText'];

/**
 * One tools/call with request id `id` against case `name` at `budget`.
 * Returns { sent: [{ bytes, id, kind }], answer, upstream }.
 */
export async function oneCall(createPageboltServer, { budget, id, name }) {
  const handler = caseApi(name);
  let upstream = 0;
  const fetch = async (url, init = {}) => {
    upstream += 1;
    let body;
    if (init.body) { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    return handler({ url: String(url), method: init.method || 'GET', body, headers: init.headers || {}, signal: init.signal });
  };
  const server = createPageboltServer({ apiKey: 'pf_live_seal', baseUrl: 'http://api.test', mode: 'hosted', fetch, policy: { maxMessageBytes: budget } });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const sent = [];
  // Installed before connect, so the server's seal wraps it: this records
  // exactly what the hosted transport would write.
  const write = st.send.bind(st);
  st.send = async (message, opts) => {
    sent.push({ bytes: Buffer.byteLength(JSON.stringify(message), 'utf8'), id: message.id, kind: 'method' in message ? message.method : ('error' in message ? 'error' : 'result') });
    return write(message, opts);
  };
  const client = new Client({ name: 'seal-e2e', version: '0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  let answer;
  try {
    const { tool, args } = CASES[name];
    answer = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer within 60 s')), 60_000);
      const prev = ct.onmessage;
      ct.onmessage = (m) => {
        if (m && m.id === id) { clearTimeout(timer); ct.onmessage = prev; resolve(m); } else if (prev) prev(m);
      };
      ct.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args, _meta: { progressToken: 'p' } } }).catch(reject);
    });
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
  return { sent, answer, upstream };
}

/**
 * Every (budget, id, case): every message written is within the budget, the
 * answer carries the request id unchanged. Returns a list of failures (empty:
 * the bound holds).
 */
export async function runByteBound(createPageboltServer, { budgets = BUDGETS, ids = IDS, cases = BYTE_CASES } = {}) {
  const failures = [];
  for (const budget of budgets) {
    for (const id of ids) {
      for (const name of cases) {
        let r;
        try {
          r = await oneCall(createPageboltServer, { budget, id, name });
        } catch (err) {
          failures.push(`${name} @${budget} id ${Buffer.byteLength(JSON.stringify(id))}B: ${err.message}`);
          continue;
        }
        for (const m of r.sent) {
          if (m.bytes > budget) failures.push(`${name} @${budget} id ${Buffer.byteLength(JSON.stringify(id))}B: a ${m.kind} message of ${m.bytes} bytes`);
        }
        if (!r.answer || r.answer.id !== id) failures.push(`${name} @${budget}: the answer's id changed`);
      }
    }
  }
  return failures;
}
