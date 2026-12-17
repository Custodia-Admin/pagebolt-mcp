// Compatibility contract for existing callers (one paying customer's scripts
// call this server): for every scenario in test/helpers/golden-scenarios.mjs
// the `content` array returned today must equal the one recorded on base
// commit 31fb519 (test/fixtures/golden-content.json, SDK 1.26.0).
//
// The single allowed difference is ADDITIVE: an error result (isError: true)
// that came from a PageBolt HTTP error with a documented status (401, 402, 403,
// 429 or 5xx) and no server hint may carry ONE extra trailing text item with
// fix-it guidance for that status (see apiErrorGuidance in src/index.mjs).
// Every pre-existing item, including the error text itself, must stay
// byte-identical. Success results and every other error must match exactly.
// The rules live in helpers/golden-compare.mjs; the self-tests below inject
// an extra item where it is not allowed and require the comparison to fail.
//
// Security fixes that had to change an output are listed, one scenario per
// entry with the finding and the reason, in
// test/fixtures/golden-security-changes.json. For exactly those scenarios the
// expected records come from that file instead of the base recording; the
// same comparison rules apply (helpers/golden-compare.mjs), and the base
// recording is never edited. Self-tests below check the allow-list is
// scenario-specific and that an injected extra item still fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv } from './helpers/harness.mjs';
import { compareGolden, GUIDANCE_PREFIX } from './helpers/golden-compare.mjs';

setTestEnv();
const { runGolden, loadGoldenExpectations } = await import('./helpers/golden-runner.mjs');
// `golden` = the base recording (the contract the self-tests mutate);
// `expected` = base + documented security changes (what the tree must produce).
const { base: golden, changes, expected } = loadGoldenExpectations();
export { GUIDANCE_PREFIX };

test('golden: every base-commit tools/call content array is reproduced byte-for-byte', async () => {
  const branch = await runGolden();
  const { calls, identical, additive } = compareGolden(expected, branch);
  // Surfaced in the test output so a reviewer sees exactly what changed.
  console.log(`golden: ${calls} calls, ${identical} byte-identical, ${additive.length} with appended guidance: ${additive.join('; ')}`);
});

test('golden: every documented security change names its finding and really differs from the base recording', () => {
  const names = Object.keys(changes.scenarios);
  for (const name of names) {
    const c = changes.scenarios[name];
    assert.ok(name in golden, `${name}: not a base scenario`);
    assert.match(c.finding, /^MCP-DIST-\d+(, MCP-DIST-\d+)*$/, `${name}: finding id`);
    assert.ok(c.reason && c.reason.length > 20, `${name}: reason`);
    assert.notDeepEqual(c.content, golden[name], `${name}: identical to base, drop the entry`);
  }
  console.log(`golden: ${names.length} documented security changes: ${names.join('; ')}`);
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

test('golden self-test: the security allow-list is scenario-specific', () => {
  const names = Object.keys(changes.scenarios);
  assert.ok(names.length > 0);
  // The base recording does NOT satisfy a changed scenario, and vice versa:
  // a documented change only ever replaces its own scenario.
  for (const name of names) {
    const swapped = structuredClone(expected);
    swapped[name] = structuredClone(golden[name]);
    assert.throws(() => compareGolden(expected, swapped), assert.AssertionError, `${name}: base output must not pass once the change is documented`);
  }
  // Scenarios without an entry are compared against the base recording, untouched.
  for (const name of Object.keys(golden)) {
    if (!names.includes(name)) assert.deepEqual(expected[name], golden[name], `${name}: undocumented scenario must use the base recording`);
  }
});

test('golden self-test: an extra item on a documented security-change scenario still fails', () => {
  for (const name of Object.keys(changes.scenarios)) {
    const i = expected[name].findIndex((r) => Array.isArray(r.content));
    const branch = structuredClone(expected);
    branch[name][i].content.push({ type: 'text', text: `${GUIDANCE_PREFIX}something went wrong (HTTP 500). Try again.` });
    assert.throws(() => compareGolden(expected, branch), assert.AssertionError, name);
    const edited = structuredClone(expected);
    const item = edited[name][i].content.find((c) => c.type === 'text');
    item.text += ' ';
    assert.throws(() => compareGolden(expected, edited), assert.AssertionError, `${name}: a changed byte must fail`);
  }
});
