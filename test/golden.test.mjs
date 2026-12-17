// Compatibility contract for existing callers (one paying customer's scripts
// call this server): for every scenario in test/helpers/golden-scenarios.mjs
// the `content` array returned today must equal the one recorded on base
// commit 31fb519 (test/fixtures/golden-content.json, SDK 1.26.0).
//
// The single allowed difference is ADDITIVE: an error result (isError: true)
// that came from a PageBolt HTTP error (401/402/403/429/5xx) may carry ONE
// extra trailing text item with fix-it guidance (see apiErrorGuidance in
// src/index.mjs). Every pre-existing item, including the error text itself,
// must stay byte-identical. Success results must match exactly.
//
// Security fixes that had to change an output are listed, one scenario per
// entry with the finding and the reason, in
// test/fixtures/golden-security-changes.json; those scenarios are compared
// against that file instead (same rules). The base recording is never edited.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv } from './helpers/harness.mjs';

setTestEnv();
const { runGolden, loadGoldenExpectations } = await import('./helpers/golden-runner.mjs');
const { base, changes, expected: golden } = loadGoldenExpectations();
export const GUIDANCE_PREFIX = 'How to fix: ';

test('golden: every base-commit tools/call content array is reproduced byte-for-byte', async () => {
  const branch = await runGolden();
  assert.deepEqual(Object.keys(branch).sort(), Object.keys(golden).sort(), 'scenario set changed');
  let calls = 0;
  let identical = 0;
  const additive = [];
  for (const [name, gCalls] of Object.entries(golden)) {
    const bCalls = branch[name];
    assert.equal(bCalls.length, gCalls.length, `${name}: call count`);
    gCalls.forEach((g, i) => {
      calls++;
      const b = bCalls[i];
      const where = `${name} [call ${i}]`;
      if (!g.content) {
        assert.deepEqual(b, g, `${where}: prompt/resource/protocol result changed`);
        identical++;
        return;
      }
      assert.ok(Array.isArray(b.content), `${where}: no content array (got ${JSON.stringify(b).slice(0, 300)})`);
      assert.equal(b.isError, g.isError, `${where}: isError changed`);
      assert.deepEqual(b.content.slice(0, g.content.length), g.content, `${where}: existing content items changed`);
      const extra = b.content.slice(g.content.length);
      if (extra.length === 0) { identical++; return; }
      assert.equal(g.isError, true, `${where}: extra content on a SUCCESS result is not allowed`);
      assert.equal(extra.length, 1, `${where}: at most one guidance item may be appended`);
      assert.equal(extra[0].type, 'text');
      assert.ok(extra[0].text.startsWith(GUIDANCE_PREFIX), `${where}: appended item must be guidance`);
      assert.ok(!extra[0].text.includes('pf_test_key'), `${where}: guidance must never include the API key`);
      additive.push(name);
    });
  }
  // Surfaced in the test output so a reviewer sees exactly what changed.
  console.log(`golden: ${calls} calls, ${identical} byte-identical, ${additive.length} with appended guidance: ${additive.join('; ')}`);
});

test('golden: every documented security change names its finding and really differs from the base recording', () => {
  const names = Object.keys(changes.scenarios);
  for (const name of names) {
    const c = changes.scenarios[name];
    assert.ok(name in base, `${name}: not a base scenario`);
    assert.match(c.finding, /^MCP-DIST-\d+(, MCP-DIST-\d+)*$/, `${name}: finding id`);
    assert.ok(c.reason && c.reason.length > 20, `${name}: reason`);
    assert.notDeepEqual(c.content, base[name], `${name}: identical to base, drop the entry`);
  }
  console.log(`golden: ${names.length} documented security changes: ${names.join('; ')}`);
});
