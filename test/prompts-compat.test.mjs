// prompts/get with missing or invalid arguments must fail exactly as on base
// 31fb519 (SDK 1.26): JSON-RPC -32602 whose message carries the zod issue list
// as JSON. SDK >= 1.30 reformats it ("Required at url") and >= 1.32 treats omitted
// arguments as {}; src/index.mjs keepLegacyPromptErrors restores 1.26's error.
//
// The expected answers were recorded from base over real stdio
// (test/fixtures/prompt-errors-base.json). With PAGEBOLT_DIFF_BASE set, base is
// re-run and must still match the fixture; RECORD_PROMPT_FIXTURE=1 rewrites it
// from base.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnServer, SERVER_ENTRY } from './helpers/stdio-client.mjs';

const FIXTURE = new URL('./fixtures/prompt-errors-base.json', import.meta.url);
const BASE_ENTRY = process.env.PAGEBOLT_DIFF_BASE ? join(process.env.PAGEBOLT_DIFF_BASE, 'src', 'index.mjs') : null;

const CASES = [
  ['capture-page', undefined],
  ['capture-page', {}],
  ['capture-page', { url: 'https://example.com', dark_mode: 'yes' }],
  ['capture-page', { url: 5 }],
  ['record-demo', undefined],
  ['record-demo', {}],
  ['record-demo', { url: 'https://example.com' }],
  ['record-demo', { url: 'https://example.com', description: 'd', pace: 'warp' }],
  ['audit-page', undefined],
  ['audit-page', {}],
  ['audit-page', { url: ['x'] }],
  ['capture-authenticated', undefined],
  ['capture-authenticated', {}],
  ['capture-authenticated', { url: 'https://example.com', capture: 'video' }],
  ['capture-authenticated', { url: 'https://example.com', credential_type: 'basic' }],
  ['no-such-prompt', {}],
  // Valid calls: still answered (content compared elsewhere; only success here).
  ['capture-page', { url: 'https://example.com' }],
  ['record-demo', { url: 'https://example.com', description: 'Sign in' }],
];

async function run(entry) {
  const work = mkdtempSync(join(tmpdir(), 'pagebolt-prompts-'));
  const srv = spawnServer({ entry, cwd: work, env: { PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: 'http://127.0.0.1:9', ELEVENLABS_API_KEY: '' } });
  const out = [];
  try {
    await srv.initialize();
    for (const [name, args] of CASES) {
      const r = await srv.request('prompts/get', { name, ...(args === undefined ? {} : { arguments: args }) });
      out.push({ name, args: args === undefined ? '(omitted)' : args, ...(r.error ? { error: r.error } : { ok: Array.isArray(r.result && r.result.messages) }) });
    }
  } finally {
    await srv.close();
    rmSync(work, { recursive: true, force: true });
  }
  return out;
}

if (process.env.RECORD_PROMPT_FIXTURE === '1') {
  test('record prompt error fixture from base', async () => {
    assert.ok(BASE_ENTRY && existsSync(BASE_ENTRY), 'set PAGEBOLT_DIFF_BASE to a 31fb519 checkout');
    writeFileSync(FIXTURE, JSON.stringify(await run(BASE_ENTRY), null, 2) + '\n');
  });
} else {
  const expected = JSON.parse(readFileSync(FIXTURE, 'utf8'));

  test('fixture: base refused every missing/invalid-argument case with -32602 and a JSON issue list', () => {
    const refusals = expected.filter((c) => c.error);
    assert.equal(refusals.length, CASES.length - 2);
    // Non-string values are refused by the request schema itself (-32603), before the prompt.
    const promptRefusals = refusals.filter((c) => c.error.message.includes('Invalid arguments for prompt'));
    assert.equal(promptRefusals.length, 13);
    for (const c of promptRefusals) {
      assert.equal(c.error.code, -32602);
      const json = c.error.message.slice(c.error.message.indexOf(': [') + 2);
      assert.ok(Array.isArray(JSON.parse(json)), c.error.message);
    }
  });

  test('prompts/get: missing / invalid arguments give base\'s exact error; valid ones are answered', async () => {
    assert.deepEqual(await run(SERVER_ENTRY), expected);
  });

  if (BASE_ENTRY && existsSync(BASE_ENTRY)) {
    test('prompts/get: base 31fb519 still matches the fixture', async () => {
      assert.deepEqual(await run(BASE_ENTRY), expected);
    });
  }
}
