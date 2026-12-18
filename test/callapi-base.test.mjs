// callApi's control flow is the one of 1.17.1 (base 31fb519). The base
// function is pinned in test/fixtures/callapi-31fb519.mjs.txt (`git show
// 31fb519:src/index.mjs`, function callApi). This test takes the current
// callApi, removes the lines that only RECORD facts (each must be present
// exactly once), undoes the allowed value substitutions, drops comments and
// blank lines, and requires what is left to equal base line for line. Any
// new branch, retry, timer, abort hook or ledger therefore fails it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/index.mjs', import.meta.url), 'utf8');
const base = readFileSync(new URL('./fixtures/callapi-31fb519.mjs.txt', import.meta.url), 'utf8');

function fn(text, name) {
  const start = text.indexOf(`\nasync function ${name}(`);
  assert.ok(start !== -1, `${name} not found`);
  const end = text.indexOf('\n}\n', start);
  return text.slice(start + 1, end + 2);
}

const code = (text) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//'));

// Lines that only record facts for guidance / structuredContent.
const RECORDING_LINES = [
  'const ctx = callContext.getStore();',
  'const timeoutMs = requestTimeoutMs();',
  'if (ctx) ctx.lastApiError = null;',
  'let errJson = null;',
  'httpErr.status = res.status;',
  "httpErr.api = errJson && typeof errJson === 'object' ? errJson : {};",
  "httpErr.retryAfterHeader = res.headers.get('retry-after');",
  'if (ctx) ctx.lastApiError = err;',
];
// Same value, or the same call with recording around it.
const SUBSTITUTIONS = [
  ["'user-agent': `pagebolt-mcp/${PKG_VERSION}`,", "'user-agent': 'pagebolt-mcp/1.16.1',"],
  ['const timer = setTimeout(() => controller.abort(), timeoutMs);', 'const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);'],
  ['if (res.ok) return keepResponse(res, ctx, endpoint, method);', 'if (res.ok) return res;'],
  ['errJson = await res.json();', 'const errJson = await res.json();'],
  ['throw new Error(`PageBolt API error: request timed out after ${timeoutMs / 1000}s. The target site may be slow or unresponsive.`);',
    'throw new Error(`PageBolt API error: request timed out after ${REQUEST_TIMEOUT_MS / 1000}s. The target site may be slow or unresponsive.`);'],
];

test('callApi is base 31fb519\'s, apart from recording lines and same-value substitutions', () => {
  let lines = code(fn(src, 'callApi'));
  for (const rec of RECORDING_LINES) {
    assert.equal(lines.filter((l) => l === rec).length, 1, `recording line present exactly once: ${rec}`);
    lines = lines.filter((l) => l !== rec);
  }
  lines = lines.map((l) => {
    const sub = SUBSTITUTIONS.find(([now]) => now === l);
    return sub ? sub[1] : l;
  });
  assert.deepEqual(lines, code(base));
});

test('the substituted values equal base\'s: 120 s deadline by default, user agent = package version, keepResponse only records', async () => {
  assert.match(src, /const REQUEST_TIMEOUT_MS = 120_000;/);
  const rt = src.slice(src.indexOf('function requestTimeoutMs()'), src.indexOf('\n}\n', src.indexOf('function requestTimeoutMs()')));
  assert.match(rt, /: REQUEST_TIMEOUT_MS;$/m, 'falls back to the 120 s constant');
  assert.match(rt, /PAGEBOLT_MCP_REQUEST_TIMEOUT_MS/, 'only a test hook can change it');
  const keep = src.slice(src.indexOf('function keepResponse('), src.indexOf('\n}\n', src.indexOf('function keepResponse(')));
  assert.doesNotMatch(keep, /fetch\(|setTimeout|abort|throw /, 'keepResponse sends nothing, sets no timer, aborts nothing');
  assert.match(keep, /if \(!ctx \|\| !ctx\.structured/, 'it records only when structured output is on');
});

test('exactly one request-abort timer in src (base\'s), and no abort hook on a client cancel', () => {
  const all = ['../src/index.mjs', '../src/stdio-transport.mjs'].map((f) => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
  const abortTimers = all.match(/setTimeout\(\s*\(\)\s*=>\s*[\w.]+\.abort\(/g) || [];
  assert.equal(abortTimers.length, 1, `request-abort timers in src: ${JSON.stringify(abortTimers)}`);
  assert.doesNotMatch(all, /addEventListener\('abort',[^)]*abort\(/, 'no cancel -> abort hook');
  assert.doesNotMatch(all, /_oncancel/, 'the SDK\'s cancel handling is not replaced');
});
