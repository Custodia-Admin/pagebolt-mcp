// Error guidance is best-effort: it reads only string / number fields of the
// API's error body, never converts an object (no toString / valueOf call), and
// any field it cannot use, or any failure while building it, leaves the
// original error result exactly as 1.17.1 returned it. Review #13 must-fix 3:
// a 429 with a malformed `limit` object and a 500 with a malformed `code`
// replaced the whole error with "Cannot convert object to primitive value".
//
// Real stdio, synthetic loopback API. With PAGEBOLT_DIFF_BASE set, base
// 31fb519 is run on the same stub and must give the same content.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { withStdioServer, SERVER_ENTRY } from './helpers/stdio-client.mjs';

const BASE_ENTRY = process.env.PAGEBOLT_DIFF_BASE ? join(process.env.PAGEBOLT_DIFF_BASE, 'src', 'index.mjs') : null;
const haveBase = BASE_ENTRY && existsSync(BASE_ENTRY);

async function usageError(entry, status, body) {
  let out;
  await withStdioServer((req, res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...(status === 429 ? { 'retry-after': '1' } : {}) });
    res.end(JSON.stringify(body));
  }, async (srv, api) => {
    const r = await srv.request('tools/call', { name: 'check_usage', arguments: {} }, { timeoutMs: 20_000 });
    out = { result: r.result, error: r.error, requests: api.requests.map((q) => `${q.method} ${q.url}`) };
  }, { entry });
  return out;
}

const MALFORMED = [
  ['429 with a limit object whose toString is not callable', 429, { error: 'Too many requests', limit: { toString: 1 } },
    ['Usage check error: PageBolt API error (429): Too many requests']],
  ['429 with a retryAfterMs object', 429, { error: 'Too many requests', retryAfterMs: { valueOf: 1, toString: 1 } },
    ['Usage check error: PageBolt API error (429): Too many requests']],
  ['429 with a limit array', 429, { error: 'Too many requests', limit: [60] },
    ['Usage check error: PageBolt API error (429): Too many requests']],
  ['500 with a code object whose toString is not callable', 500, { error: 'boom', code: { toString: 1 } },
    ['Usage check error: PageBolt API error (500): HTTP 500 Internal Server Error']],
  ['500 with a code array', 500, { error: 'boom', code: ['x'] },
    ['Usage check error: PageBolt API error (500): boom [x]']],
];

for (const [name, status, body, texts] of MALFORMED) {
  test(`guidance best-effort: ${name} -> the original error result, unchanged (= 1.17.1)`, { timeout: 60_000 }, async () => {
    const head = await usageError(SERVER_ENTRY, status, body);
    assert.equal(head.error, undefined, JSON.stringify(head.error));
    assert.equal(head.result.isError, true);
    assert.deepEqual(head.result.content, texts.map((text) => ({ type: 'text', text })));
    assert.equal(head.requests.length, 2, 'the request and its one retry');
    if (haveBase) {
      const base = await usageError(BASE_ENTRY, status, body);
      assert.deepEqual(head.result, base.result, 'identical to base 31fb519');
      assert.deepEqual(head.requests, base.requests);
    }
  });
}

test('guidance best-effort: well-formed numbers and numeric strings still give the guidance item', { timeout: 60_000 }, async () => {
  for (const limit of [60, '60']) {
    const r = await usageError(SERVER_ENTRY, 429, { error: 'Too many requests', limit, retryAfterMs: 5000 });
    assert.equal(r.result.content.length, 2);
    assert.equal(r.result.content[0].text, 'Usage check error: PageBolt API error (429): Too many requests');
    assert.match(r.result.content[1].text, /^How to fix: rate limited \(HTTP 429\) \(plan limit: 60 requests\/minute\); this call was already retried once\. Wait 1s/);
  }
  const r = await usageError(SERVER_ENTRY, 500, { error: 'boom', code: 'render_failed' });
  assert.equal(r.result.content.length, 2);
  assert.equal(r.result.content[0].text, 'Usage check error: PageBolt API error (500): boom [render_failed]');
  assert.match(r.result.content[1].text, /^How to fix: PageBolt had a server-side error \(HTTP 500\)/);
});
