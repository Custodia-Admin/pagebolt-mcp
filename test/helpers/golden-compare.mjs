// Comparison rules for test/golden.test.mjs, kept separate so the rules
// themselves can be tested (see the mutation self-tests in golden.test.mjs).
// Side-effect free: exports only (node --test also executes this file).
import assert from 'node:assert/strict';

export const GUIDANCE_PREFIX = 'How to fix: ';

/**
 * Assert that `branch` reproduces `golden` (both: { scenario: [record, ...] }).
 * Returns { calls, identical, additive } for the summary line.
 */
export function compareGolden(golden, branch) {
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
        assert.equal(JSON.stringify(b), JSON.stringify(g), `${where}: prompt/resource/protocol result changed`);
        identical++;
        return;
      }
      assert.ok(Array.isArray(b.content), `${where}: no content array (got ${JSON.stringify(b).slice(0, 300)})`);
      assert.equal(b.isError, g.isError, `${where}: isError changed`);
      // Serialized bytes, not deep equality: key order (and so the bytes a
      // client reads) must not change either.
      assert.equal(JSON.stringify(b.content.slice(0, g.content.length)), JSON.stringify(g.content), `${where}: existing content items changed`);
      const extra = b.content.slice(g.content.length);
      if (extra.length === 0) { identical++; return; }
      assert.equal(g.isError, true, `${where}: extra content on a SUCCESS result is not allowed`);
      const status = guidanceStatus(g);
      assert.ok(status !== null, `${where}: extra content is allowed only on PageBolt HTTP 401/402/403/429/500-599 errors without a server hint (base text: ${JSON.stringify(String(g.content[0] && g.content[0].text).slice(0, 160))})`);
      assert.equal(extra.length, 1, `${where}: at most one guidance item may be appended`);
      assert.equal(extra[0].type, 'text');
      assert.ok(extra[0].text.startsWith(GUIDANCE_PREFIX), `${where}: appended item must be guidance`);
      assert.ok(extra[0].text.includes(`(HTTP ${status})`), `${where}: guidance must be for HTTP ${status}`);
      assert.ok(!extra[0].text.includes('pf_test_key'), `${where}: guidance must never include the API key`);
      additive.push(name);
    });
  }
  return { calls, identical, additive };
}

/**
 * The HTTP status for which guidance may be appended to this BASE error
 * record, or null. Derived from the base error text only (the fixture is the
 * contract): "PageBolt API error (<status>): ..." with status 401, 402, 403,
 * 429 or 500-599, and no server hint (" Hint: ") and no ElevenLabs refusal
 * ("[elevenlabs_..."), mirroring apiErrorGuidance in src/index.mjs.
 */
export function guidanceStatus(g) {
  if (!g || g.isError !== true || !Array.isArray(g.content) || g.content.length !== 1) return null;
  const text = g.content[0] && g.content[0].type === 'text' ? g.content[0].text : '';
  const m = /PageBolt API error \((\d{3})\): /.exec(text);
  if (!m) return null;
  const status = Number(m[1]);
  if (![401, 402, 403, 429].includes(status) && !(status >= 500 && status <= 599)) return null;
  if (text.includes(' Hint: ') || text.includes('[elevenlabs_')) return null;
  return status;
}
