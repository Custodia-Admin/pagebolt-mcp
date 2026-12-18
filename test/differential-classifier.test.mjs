// The differential harness's classifier, tested in memory (no processes):
// 1. every recorded row (real base/HEAD records from run.mjs --record-fixture:
//    GUIDANCE rows plus SAME rows, including cancel and accepted-enqueue
//    scenarios, which this branch must answer exactly as base) is classified
//    as recorded;
// 2. the rule table is exact: GUIDANCE is the only rule on this branch;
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

test('fixture: real recorded rows: GUIDANCE rows, and SAME rows for cancels and accepted enqueues', () => {
  const by = (st, rule) => rows.filter((r) => r.status === st && (!rule || r.rules.includes(rule))).length;
  assert.ok(by('SAME') >= 5, 'SAME rows');
  assert.ok(by('DOCUMENTED', 'GUIDANCE') >= 1, 'GUIDANCE');
  assert.equal(rows.filter((r) => r.status === 'DOCUMENTED' && !r.rules.includes('GUIDANCE')).length, 0, 'GUIDANCE is the only rule');
  assert.ok(rows.some((r) => r.status === 'SAME' && r.s.mode.startsWith('cancel') && (r.s.id === 0 || r.s.id === '')), 'a SAME cancel row with a falsy id');
  assert.ok(rows.some((r) => r.status === 'SAME' && /accepted-no-job-id|stalled-body/.test(r.s.behaviour) && r.s.tool === 'record_video'), 'a SAME accepted-enqueue row');
  for (const r of rows) assert.ok(r.b.requests.length, `${r.s.name}: a real base record`);
});

test('every recorded row is classified as recorded', () => {
  for (const r of rows) {
    const c = classify(r.s, r.b, r.h);
    assert.deepEqual({ status: c.status, rules: c.rules }, { status: r.status, rules: r.rules }, `${r.s.name}: ${[...c.invariants, ...c.why].join(' ; ')}`);
  }
});

test('rule table: GUIDANCE only, and only where base returned an error result', () => {
  assert.deepEqual(Object.keys(RULES), ['GUIDANCE']);
  for (const row of RULE_ROWS) {
    const [, , , mode, baseClass] = row.key.split(' | ');
    assert.equal(row.rule, 'GUIDANCE', row.key);
    assert.equal(baseClass, 'error', row.key);
    // cancel modes too: the cancel is not acted on, and ids 0 / "" are answered on both servers
    assert.ok(['none', 'eof@request', 'eof@body', 'cancel@request', 'cancel@body'].includes(mode), row.key);
    assert.ok([401, 500].includes(row.status), row.key);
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
  for (const rule of ['GUIDANCE', 'CANCEL', 'ACCEPTED_NO_RESUBMIT']) assert.ok(kinds.has(`${rule} delta transplanted outside its tuple`), rule);
  console.log(`# differential classifier mutation kill: ${all.length - survivors.length}/${all.length} (${kinds.size} operators, ${rows.length} recorded rows)`);
  assert.deepEqual(survivors, [], `${survivors.length}/${all.length} mutants survived`);
  assert.ok(all.length >= 200, `expected a substantial mutant set, got ${all.length}`);
});

test('rule rows are found by exact tuple equality only', () => {
  const r = rows.find((x) => x.rules.includes('GUIDANCE'));
  const key = scenarioKey(r.s, r.b);
  assert.ok(RULE_INDEX.has(key));
  for (const s of [{ ...r.s, mode: 'cancel@elsewhere' }, { ...r.s, behaviour: 'http500' }, { ...r.s, tool: 'take_screenshotx' }]) {
    assert.ok(!RULE_INDEX.has(scenarioKey(s, r.b)) || RULE_INDEX.get(scenarioKey(s, r.b)).rule !== 'GUIDANCE', JSON.stringify(s).slice(0, 120));
  }
});
