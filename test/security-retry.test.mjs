// MCP-DIST-5 (audit 2026-12-17): billed / side-effecting POSTs are not re-sent
// when the first attempt may have reached the API.
// Control: a POST is retried only when the connection certainly never carried
// it (ECONNREFUSED, DNS failure, unreachable host, connect timeout) or the API
// explicitly asked for a retry (429 / 503 WITH Retry-After). Never after a reset
// mid-request, a timeout, or any other status. GET/DELETE keep one retry on a
// network error, 429 and 5xx (not on other 4xx). record_video falls back from
// the async enqueue to a sync render only after a definite 4xx refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTestEnv, withClient, jsonResponse } from './helpers/harness.mjs';

setTestEnv();
process.chdir(mkdtempSync(join(tmpdir(), 'pagebolt-retry-')));
const WORK = process.cwd();
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }));

const NAV = [{ action: 'navigate', url: 'https://example.com' }];
const BILLED = [
  ['take_screenshot', { url: 'https://example.com' }, '/api/v1/screenshot'],
  ['act_on_page', { url: 'https://example.com', goal: 'submit the order form' }, '/api/v1/act'],
  ['run_sequence', { steps: [...NAV, { action: 'screenshot' }] }, '/api/v1/sequence'],
  ['record_video', { steps: NAV, async: false }, '/api/v1/video'],
  ['record_video', { steps: NAV, async: true }, '/api/v1/video'],
];
const netError = (code) => {
  const err = new TypeError('fetch failed');
  if (code) err.cause = Object.assign(new Error(code), { code });
  return err;
};

async function count(tool, args, handler, path) {
  let calls;
  let result;
  await withClient(handler, async (client, c) => {
    result = await client.callTool({ name: tool, arguments: args });
    calls = c;
  });
  return { n: calls.filter((c) => c.url.endsWith(path)).length, result };
}

test('a POST that may have reached the API is sent once: reset / generic network error', async () => {
  for (const code of [undefined, 'ECONNRESET', 'UND_ERR_SOCKET']) {
    for (const [tool, args, path] of BILLED) {
      const { n, result } = await count(tool, args, () => { throw netError(code); }, path);
      assert.equal(n, 1, `${tool} (async=${args.async}) after ${code || 'fetch failed'}: ${n} POSTs`);
      assert.equal(result.isError, true);
    }
  }
});

test('a POST that never left (connection refused) is retried once and succeeds', async () => {
  let k = 0;
  const { n, result } = await count('take_screenshot', { url: 'https://example.com' },
    () => (++k === 1 ? Promise.reject(netError('ECONNREFUSED')) : jsonResponse({ data: 'UE5H', size_bytes: 3, duration_ms: 1 })), '/api/v1/screenshot');
  assert.equal(n, 2);
  assert.notEqual(result.isError, true);
});

test('a POST answered with an error status is not re-sent (400/402/500/502/504, 429/503 without Retry-After)', async () => {
  for (const status of [400, 402, 429, 500, 502, 503, 504]) {
    for (const [tool, args, path] of BILLED.slice(0, 4)) {
      const { n } = await count(tool, args, () => jsonResponse({ error: `status ${status}` }, { status }), path);
      assert.equal(n, 1, `${tool} HTTP ${status}: ${n} POSTs`);
    }
  }
});

test('a POST answered 429 / 503 WITH Retry-After is retried once', async () => {
  for (const status of [429, 503]) {
    let k = 0;
    const { n, result } = await count('act_on_page', { url: 'https://example.com', goal: 'x y z' },
      () => (++k === 1 ? jsonResponse({ error: 'busy' }, { status, headers: { 'retry-after': '1' } }) : jsonResponse({ status: 'success', goal: 'x y z', steps_taken: 0 })), '/api/v1/act');
    assert.equal(n, 2, `HTTP ${status} + Retry-After`);
    assert.notEqual(result.isError, true);
  }
});

test('record_video: no sync fallback after a 5xx or network error on the async enqueue; 4xx still falls back', async () => {
  for (const reply of [() => jsonResponse({ error: 'gateway timeout' }, { status: 504 }), () => { throw netError('ECONNRESET'); }]) {
    const { n, result } = await count('record_video', { steps: NAV }, reply, '/api/v1/video');
    assert.equal(n, 1, 'one POST /api/v1/video in total');
    assert.equal(result.isError, true);
  }
  const { n, result } = await count('record_video', { steps: NAV, saveTo: '../x.mp4', async: true },
    ({ body }) => (body.async === true ? jsonResponse({ error: 'async rendering not available on your plan' }, { status: 400 }) : jsonResponse({ data: 'dg==', format: 'mp4', duration_ms: 1 })), '/api/v1/video');
  assert.equal(n, 2, '4xx refusal -> one sync render');
  assert.notEqual(result.isError, true);
});

test('GET keeps one retry on network errors and 429/5xx, but not on other 4xx', async () => {
  for (const [reply, expected, label] of [
    [() => { throw netError('ECONNRESET'); }, 2, 'reset'],
    [() => jsonResponse({ error: 'boom' }, { status: 500 }), 2, '500'],
    [() => jsonResponse({ error: 'bad gateway' }, { status: 502 }), 2, '502'],
    [() => jsonResponse({ error: 'nope' }, { status: 404 }), 1, '404'],
    [() => jsonResponse({ error: 'Invalid API key.' }, { status: 401 }), 1, '401'],
  ]) {
    const { n } = await count('check_usage', {}, reply, '/api/v1/usage');
    assert.equal(n, expected, `GET ${label}`);
  }
});
