// Compatibility contract for existing callers (one paying customer's scripts
// call this server): for every scenario in test/helpers/golden-scenarios.mjs
// the `content` array returned today must equal the one recorded on base
// commit 31fb519 (test/fixtures/golden-content.json, SDK 1.26.0).
//
// The single allowed difference is ADDITIVE: an error result (isError: true)
// that came from a PageBolt HTTP error with a documented status (401, 402, 403,
// 429 or 500-599) and no server hint may carry ONE extra trailing text item with
// fix-it guidance for that status (see apiErrorGuidance in src/index.mjs).
// Every pre-existing item, including the error text itself, must stay
// byte-identical. Success results and every other error must match exactly.
// The rules live in helpers/golden-compare.mjs; the self-tests below inject
// an extra item where it is not allowed and require the comparison to fail.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTestEnv } from './helpers/harness.mjs';
import { compareGolden, guidanceStatus, GUIDANCE_PREFIX } from './helpers/golden-compare.mjs';

setTestEnv();
const { runGolden } = await import('./helpers/golden-runner.mjs');
const golden = JSON.parse(readFileSync(new URL('./fixtures/golden-content.json', import.meta.url), 'utf8'));
export { GUIDANCE_PREFIX };

test('golden: every base-commit tools/call content array is reproduced byte-for-byte', async () => {
  const branch = await runGolden();
  const { calls, identical, additive } = compareGolden(golden, branch);
  // Surfaced in the test output so a reviewer sees exactly what changed.
  console.log(`golden: ${calls} calls, ${identical} byte-identical, ${additive.length} with appended guidance: ${additive.join('; ')}`);
});

/** The golden fixture with one extra content item appended to scenario `name`, call `i`. */
function withExtraItem(name, i, text) {
  const branch = structuredClone(golden);
  assert.ok(branch[name], `fixture has no scenario "${name}"`);
  branch[name][i].content.push({ type: 'text', text });
  return branch;
}

const guidanceFor = (status) => `${GUIDANCE_PREFIX}something went wrong (HTTP ${status}). Try again.`;

test('golden self-test: the unchanged fixture compares clean', () => {
  assert.doesNotThrow(() => compareGolden(golden, structuredClone(golden)));
});

for (const [label, name, status] of [
  ['a local missing-source error', 'take_screenshot missing source', 400],
  ['a local input-validation error', 'take_screenshot invalid url (input validation)', 400],
  ['an omitted-arguments error', 'omitted arguments (every tool)', 400],
  ['a network error (no HTTP status)', 'get_job network error', 500],
  ['an undocumented 4xx (400)', 'take_screenshot 400 (retried once)', 400],
  ['an undocumented 4xx (409)', 'export_sequence save failure', 409],
  ['a 403 that already carries a server hint', 'create_session 403 scope', 403],
  ['a 504 that already carries a server hint', 'observe_page 504 surfaces code and hint', 504],
  ['an ElevenLabs refusal (401)', 'record_video async elevenlabs refusal', 401],
]) {
  test(`golden self-test: an extra guidance item on ${label} fails the comparison`, () => {
    assert.throws(() => compareGolden(golden, withExtraItem(name, 0, guidanceFor(status))), assert.AssertionError);
  });
}

test('golden self-test: guidance is allowed on documented HTTP errors only, and must name that status', () => {
  for (const [name, status] of [
    ['check_usage 401 invalid key', 401],
    ['take_screenshot 402 quota', 402],
    ['create_og_image error', 403],
    ['inspect_page 429 rate limit', 429],
    ['list_devices 500 (non-JSON body)', 500],
  ]) {
    assert.doesNotThrow(() => compareGolden(golden, withExtraItem(name, 0, guidanceFor(status))), name);
    assert.throws(() => compareGolden(golden, withExtraItem(name, 0, guidanceFor(status === 500 ? 401 : 500))), assert.AssertionError, `${name}: guidance for another status`);
    assert.throws(() => compareGolden(golden, withExtraItem(name, 0, `Note: HTTP ${status}`)), assert.AssertionError, `${name}: not a guidance item`);
  }
});

test('golden self-test: the server-error class is 500-599 only', () => {
  const rec = (status) => ({ isError: true, content: [{ type: 'text', text: `Usage check error: PageBolt API error (${status}): x` }] });
  assert.equal(guidanceStatus(rec(500)), 500);
  assert.equal(guidanceStatus(rec(599)), 599);
  assert.equal(guidanceStatus(rec(600)), null);
  assert.equal(guidanceStatus(rec(999)), null);
});

test('golden self-test: content is compared as serialized bytes, so reordered keys fail', () => {
  const name = 'check_usage 401 invalid key';
  const branch = structuredClone(golden);
  const item = branch[name][0].content[0];
  branch[name][0].content[0] = Object.fromEntries(Object.entries(item).reverse()); // same values, other key order
  assert.notEqual(JSON.stringify(branch[name][0].content[0]), JSON.stringify(golden[name][0].content[0]));
  assert.throws(() => compareGolden(golden, branch), assert.AssertionError);
  const proto = Object.keys(golden).find((k) => golden[k][0] && !golden[k][0].content && golden[k][0] && typeof golden[k][0] === 'object' && Object.keys(golden[k][0]).length > 1);
  if (proto) {
    const b2 = structuredClone(golden);
    b2[proto][0] = Object.fromEntries(Object.entries(b2[proto][0]).reverse());
    assert.throws(() => compareGolden(golden, b2), assert.AssertionError, `${proto}: reordered protocol result`);
  }
});
