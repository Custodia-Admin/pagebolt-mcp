// The differential harness's classifier, tested in memory (no processes):
// 1. every recorded row (real base/HEAD records from run.mjs --record-fixture,
//    one per rule plus SAME rows) is classified as recorded;
// 2. the rule table is exact: each rule's tuples are the ones the memo names;
// 3. mutation test: every mutant of the HEAD records (scripts/differential/
//    mutations.mjs) is classified DIFF or INVARIANT. Kill rate must be 100%.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classify } from '../scripts/differential/classify.mjs';
import { RULES, RULE_ROWS, RULE_INDEX, scenarioKey } from '../scripts/differential/rules.mjs';
import { mutants, REVIEWER_MUTANTS } from '../scripts/differential/mutations.mjs';

const rows = JSON.parse(readFileSync(new URL('./fixtures/differential-rows.json', import.meta.url), 'utf8'));
const KILLED = new Set(['DIFF', 'INVARIANT', 'DIFF+INVARIANT']);

test('fixture: real recorded rows, at least one per rule plus SAME rows (incl. the redirected enqueue)', () => {
  const by = (st, rule) => rows.filter((r) => r.status === st && (!rule || r.rules.includes(rule))).length;
  assert.ok(by('SAME') >= 5, 'SAME rows');
  for (const rule of Object.keys(RULES)) assert.ok(by('DOCUMENTED', rule) >= 1, rule);
  assert.ok(rows.some((r) => r.status === 'SAME' && r.s.behaviour === 'see-other-then-200' && r.s.mode === 'none'), 'POST -> 303 -> GET 200 is SAME as base');
  assert.ok(rows.some((r) => r.rules.includes('CANCEL') && r.h.heldClosedByServer), 'a CANCEL row where HEAD closed the held answer');
  for (const r of rows) assert.ok(r.b.requests.length, `${r.s.name}: a real base record`);
});

test('every recorded row is classified as recorded', () => {
  for (const r of rows) {
    const c = classify(r.s, r.b, r.h);
    assert.deepEqual({ status: c.status, rules: c.rules }, { status: r.status, rules: r.rules }, `${r.s.name}: ${[...c.invariants, ...c.why].join(' ; ')}`);
  }
});

test('rule table: GUIDANCE needs base isError, ACCEPTED_NO_RESUBMIT only record_video async enqueue 2xx, ACT_* only act_on_page, CANCEL only cancel modes', () => {
  assert.deepEqual(Object.keys(RULES), ['GUIDANCE', 'CANCEL', 'ACCEPTED_NO_RESUBMIT', 'ACT_ONCE', 'ACT_USAGE']);
  for (const row of RULE_ROWS) {
    const [tv, role, behaviour, mode, baseClass] = row.key.split(' | ');
    if (row.rule === 'GUIDANCE') {
      assert.equal(baseClass, 'error', row.key);
      assert.ok(['none', 'eof@request', 'eof@body'].includes(mode), row.key);
      assert.ok([401, 500].includes(row.status), row.key);
    } else if (row.rule === 'ACCEPTED_NO_RESUBMIT') {
      assert.ok(['record_video[async]', 'record_video[async+download]'].includes(tv), row.key);
      assert.equal(role, 'enqueue POST', row.key);
      if (row.redirect) {
        assert.ok([303, 307, 308].includes(row.redirect), row.key);
        assert.equal(behaviour, `redirect-${row.redirect}-202-no-job-id`, row.key);
        assert.equal(mode, 'none', row.key);
      } else {
        assert.ok(['accepted-no-job-id', 'stalled-body'].includes(behaviour), row.key);
      }
      assert.ok(['none', 'eof@request', 'eof@body'].includes(mode), row.key);
      assert.equal(baseClass, 'ok', row.key);
    } else if (row.rule.startsWith('ACT_')) {
      assert.equal(tv, 'act_on_page', row.key);
      assert.ok(['none', 'eof@request', 'eof@body'].includes(mode), row.key);
    } else {
      assert.equal(row.rule, 'CANCEL', row.key);
      assert.ok(mode.startsWith('cancel@'), row.key);
    }
  }
  // The customary 303 -> 200 and 303 -> 503 have no acceptance exception.
  assert.ok(!RULE_ROWS.some((r) => r.rule === 'ACCEPTED_NO_RESUBMIT' && /see-other/.test(r.key)));
});

test('CANCEL is exact: an extra request inside the old 15 ms grace window is rejected (review r4, harness 1)', () => {
  // A row where base itself went on past the target, so the extra request is
  // exactly what base sent next (the reviewer's construction).
  const r = rows.find((x) => x.rules.includes('CANCEL') && x.b.requests.length > x.s.target);
  assert.ok(r, 'a recorded CANCEL row where base sent more requests after the target');
  const next = r.b.requests[r.s.target];
  for (const dt of [0, 5, 15]) {
    const h = structuredClone(r.h);
    h.requests.push({ ...structuredClone(next), at: h.triggeredAt + dt });
    assert.ok(KILLED.has(classify(r.s, r.b, h).status), `extra request at +${dt} ms`);
  }
});

test('ACCEPTED_NO_RESUBMIT checks base\'s second POST: without it the row is not DOCUMENTED (review r4, harness 2)', () => {
  const r = rows.find((x) => x.rules.includes('ACCEPTED_NO_RESUBMIT'));
  assert.ok(r, 'a recorded ACCEPTED_NO_RESUBMIT row');
  const b = structuredClone(r.b);
  const non = b.requests.map((q, i) => [q, i]).filter(([q]) => q.method !== 'GET');
  assert.equal(non.length, 2, 'the recorded base row has the sync resubmission');
  b.requests.splice(non[1][1], 1);
  const c = classify(r.s, b, r.h);
  assert.ok(KILLED.has(c.status), `${c.status}: ${c.why.join(' ; ')}`);
});

test('final 202: only the sync POST may disappear, never the redirect hop', () => {
  const direct = rows.find((r) => r.s.behaviour === 'accepted-no-job-id');
  for (const code of [303, 307, 308]) {
    const { s, b, h } = structuredClone(direct);
    s.behaviour = `redirect-${code}-202-no-job-id`;
    const hop = { ...b.requests[0], path: '/api/v1/video/' };
    if (code === 303) Object.assign(hop, { method: 'GET', hash: 'empty' });
    b.requests.splice(1, 0, hop);
    assert.equal(classify(s, b, h).status, 'DIFF'); // missing hop
    h.requests.push(hop);
    assert.equal(classify(s, b, h).status, 'DOCUMENTED');
    assert.equal(classify(s, b, b).status, 'DIFF'); // still resubmitted
    assert.equal(classify({ ...s, behaviour: 'see-other-then-200' }, b, h).status, 'DIFF');
    b.requests.pop();
    assert.equal(classify(s, b, h).status, 'DIFF'); // no sync send on base
  }
});

test('a trigger that never happened is INVALID, not SAME', () => {
  const r = rows.find((x) => x.s.name.startsWith('take_screenshot req#1 normal none'));
  const s = { ...r.s, target: 2, name: `${r.s.name} (target 2)` };
  assert.equal(classify(s, r.b, r.h).status, 'INVALID');
  const c = rows.find((x) => x.s.mode.startsWith('cancel'));
  assert.equal(classify(c.s, { ...c.b, triggeredAt: null }, c.h).status, 'INVALID');
});

test('mutation test: 100% of HEAD mutants are classified DIFF or INVARIANT', () => {
  const all = mutants(rows);
  const survivors = [];
  for (const m of all) {
    const c = classify(m.s, m.b, m.h);
    if (!KILLED.has(c.status)) survivors.push(`${m.name} -> ${c.status} ${c.rules.join(',')}`);
  }
  const kinds = new Set(all.map((m) => m.name.split(' @ ')[0]));
  for (const name of REVIEWER_MUTANTS) assert.ok(kinds.has(name), `the reviewer's mutant "${name}" was generated`);
  for (const rule of Object.keys(RULES)) assert.ok(kinds.has(`${rule} delta transplanted outside its tuple`), rule);
  for (const op of ['extra request 5 ms after the cancel (grace window)', 'base record without its second (sync) POST']) assert.ok(kinds.has(op), op);
  console.log(`# differential classifier mutation kill: ${all.length - survivors.length}/${all.length} (${kinds.size} operators, ${rows.length} recorded rows)`);
  assert.deepEqual(survivors, [], `${survivors.length}/${all.length} mutants survived`);
  assert.ok(all.length >= 200, `expected a substantial mutant set, got ${all.length}`);
});

test('rule rows are found by exact tuple equality only', () => {
  const r = rows.find((x) => x.rules.includes('GUIDANCE'));
  const key = scenarioKey(r.s, r.b);
  assert.ok(RULE_INDEX.has(key));
  for (const s of [{ ...r.s, mode: 'cancel@body' }, { ...r.s, behaviour: 'http500' }, { ...r.s, tool: 'take_screenshotx' }]) {
    assert.ok(!RULE_INDEX.has(scenarioKey(s, r.b)) || RULE_INDEX.get(scenarioKey(s, r.b)).rule !== 'GUIDANCE', JSON.stringify(s).slice(0, 120));
  }
});
