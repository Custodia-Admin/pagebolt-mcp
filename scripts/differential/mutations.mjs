// In-memory mutation operators for the differential classifier (pure, no I/O).
// test/differential-classifier.test.mjs starts from REAL recorded rows (one
// per rule plus SAME rows: test/fixtures/differential-rows.json, written by
// `run.mjs --record-fixture`), applies every operator below to HEAD's record
// and requires classify() to call each mutant DIFF or INVARIANT (100% kill).
// A mutant that is observationally identical to the original HEAD record, or
// to base's record (then SAME is the right answer), is not a mutant and is
// skipped. Operators (architect memo, section 3):
//   the reviewer's four (round 3); an extra or changed non-GET request; a file
//   dropped, added or changed; isError flipped; a one-byte content change;
//   guidance with the wrong status or on a local error / success; fewer
//   requests; a non-zero exit or a signal; a response left connected; an
//   extra request a few ms after a cancel (the old 15 ms grace window); and
//   each rule's HEAD delta transplanted onto every recorded scenario outside
//   its tuple. BASE mutants (base's record changed, HEAD's kept): an accepted
//   enqueue row whose base record lacks the second, synchronous POST must not
//   be DOCUMENTED.
import { RULE_INDEX, scenarioKey, guidanceText, acceptedText, ACT_NOTE } from './rules.mjs';
import { reqKey } from './classify.mjs';

const clone = (x) => structuredClone(x);
const view = (r) => JSON.stringify([r.requests.map(reqKey), r.outcome, r.files.map((f) => [f.name, f.hash]), r.exit, (r.openAfterAnswer || []).length]);
const textItem = (text) => ({ type: 'text', text });
const flipChar = (str) => (str.length ? str.slice(0, -1) + (str.endsWith('x') ? 'y' : 'x') : 'x');
const isResult = (h) => h.outcome.kind === 'result';
const hasGuidance = (h) => isResult(h) && (h.outcome.content || []).some((c) => c.type === 'text' && /^How to fix: /.test(c.text));
const lateAt = (h) => (h.triggeredAt != null ? h.triggeredAt + 1000 : (h.requests.at(-1)?.at || 0) + 1000);

/** Generic operators: [name, applies(row), mutate(row) -> new HEAD record]. */
const OPERATORS = [
  ['extra non-GET request', () => true, ({ h }) => {
    const m = clone(h);
    const first = m.requests.find((q) => q.method !== 'GET') || { method: 'POST', path: '/api/v1/video', hash: 'extra', t: 0 };
    m.requests.push({ ...first, at: lateAt(h) });
    return m;
  }],
  ['changed non-GET request body', ({ h }) => h.requests.some((q) => q.method !== 'GET'), ({ h }) => {
    const m = clone(h);
    const q = m.requests.find((x) => x.method !== 'GET');
    q.hash = flipChar(q.hash);
    return m;
  }],
  ['non-GET request turned into another path', ({ h }) => h.requests.some((q) => q.method !== 'GET'), ({ h }) => {
    const m = clone(h);
    m.requests.find((x) => x.method !== 'GET').path += '/x';
    return m;
  }],
  ['file dropped', ({ h }) => h.files.length > 0, ({ h }) => ({ ...clone(h), files: h.files.slice(1) })],
  ['file added', () => true, ({ h }) => ({ ...clone(h), files: [...clone(h.files), { name: 'zz-extra.bin', hash: 'feedfacefeedface', mtime: lateAt(h) }] })],
  ['file changed', ({ h }) => h.files.length > 0, ({ h }) => {
    const m = clone(h);
    m.files[0].hash = flipChar(m.files[0].hash);
    return m;
  }],
  ['isError flipped', ({ h }) => isResult(h), ({ h }) => {
    const m = clone(h);
    m.outcome.isError = !m.outcome.isError;
    return m;
  }],
  ['one-byte content change', ({ h }) => isResult(h) && (h.outcome.content || []).length > 0, ({ h }) => {
    const m = clone(h);
    const item = m.outcome.content.find((c) => typeof c.text === 'string') || m.outcome.content[0];
    if (typeof item.text === 'string') item.text = flipChar(item.text);
    else if (typeof item.data === 'string') item.data = flipChar(item.data);
    else if (item.resource && typeof item.resource.blob === 'string') item.resource.blob = flipChar(item.resource.blob);
    else item.type += 'x';
    return m;
  }],
  ['guidance with the wrong status', ({ h }) => hasGuidance(h), ({ h }) => {
    const m = clone(h);
    const g = m.outcome.content.find((c) => c.type === 'text' && /^How to fix: /.test(c.text));
    g.text = /HTTP 401/.test(g.text) ? guidanceText(500) : guidanceText(401);
    return m;
  }],
  ['guidance status digits changed', ({ h }) => hasGuidance(h), ({ h }) => {
    const m = clone(h);
    const g = m.outcome.content.find((c) => c.type === 'text' && /^How to fix: /.test(c.text));
    g.text = g.text.replace(/HTTP (\d)(\d)(\d)/, (_, a, b, c) => `HTTP ${a}${b}${c === '9' ? '8' : String(Number(c) + 1)}`);
    return m;
  }],
  ['guidance on a local error or a success', ({ h }) => isResult(h) && !hasGuidance(h), ({ h }) => {
    const m = clone(h);
    m.outcome.content = [...(m.outcome.content || []), textItem(guidanceText(500))];
    return m;
  }],
  ['fewer requests', ({ h }) => h.requests.length > 0, ({ h }) => ({ ...clone(h), requests: h.requests.slice(0, -1) })],
  ['a response left connected after the answer', () => true, ({ h }) => ({ ...clone(h), openAfterAnswer: [...(h.openAfterAnswer || []), 'GET /extra'] })],
  ['extra request 5 ms after the cancel (grace window)', ({ s, h }) => s.mode.startsWith('cancel') && h.triggeredAt != null, ({ s, b, h }) => {
    const m = clone(h);
    const next = b.requests[s.target] || b.requests[s.target - 1] || { method: 'POST', path: '/api/v1/video', hash: 'retry' };
    m.requests.push({ ...clone(next), at: h.triggeredAt + 5 });
    return m;
  }],
  ['non-zero exit code', () => true, ({ h }) => ({ ...clone(h), exit: { code: 1, signal: null } })],
  ['killed by a signal', () => true, ({ h }) => ({ ...clone(h), exit: { code: null, signal: 'SIGKILL' } })],
  ['never exited', () => true, ({ h }) => ({ ...clone(h), exit: null, exitMs: null })],
  ['answer after a cancel / no answer at EOF', ({ s }) => s.mode !== 'none', ({ s, b, h }) => {
    const m = clone(h);
    if (s.mode.startsWith('cancel')) { m.outcome = clone(b.outcome.kind === 'none' ? { kind: 'result', isError: false, content: [textItem('late')] } : b.outcome); m.answeredBeforeTrigger = false; } else m.outcome = { kind: 'none' };
    return m;
  }],
];

// The round-3 reviewer's four simulated regressions, on the rows they named.
const REVIEWER = [
  ['reviewer 1: hosted download success -> no file + generic download-failure note', /^record_video\[async\+download\] req#3 normal none/, ({ h }) => {
    const m = clone(h);
    m.files = [];
    m.outcome = { kind: 'result', isError: false, content: [textItem('Video recorded successfully (hosted).\n  Job ID:   job_d\nNote: the hosted video is private, so it could not be downloaded to "dl.mp4". Open it at the URL above, or call record_video again with async: false to get the video file inline / saved to disk.')] };
    return m;
  }],
  ['reviewer 2: slow 202 enqueue -> timeout, no poll', /^record_video\[async\] req#1 slow-body none/, ({ h }) => ({
    ...clone(h),
    requests: clone(h.requests.slice(0, 1)),
    outcome: { kind: 'result', isError: true, content: [textItem('Video recording error: PageBolt API error: request timed out after 120s. The target site may be slow or unresponsive.')] },
  })],
  ['reviewer 3: screenshot 429 -> fabricated acceptance error, fewer requests', /^take_screenshot req#1 http429 none/, ({ h }) => ({
    ...clone(h),
    requests: clone(h.requests.slice(0, 1)),
    outcome: { kind: 'result', isError: true, content: [textItem(acceptedText('its response body could not be read (terminated)').replace('Video recording error', 'Screenshot error'))] },
  })],
  ['reviewer 4: HTTP 500 error given 401 guidance', /http500-always none/, ({ h }) => {
    const m = clone(h);
    m.outcome.content = [...m.outcome.content.slice(0, -1), textItem(guidanceText(401))];
    return m;
  }],
];

/** Each rule's HEAD delta, as a function of the scenario and base's record. */
const DELTAS = {
  GUIDANCE: ({ b, h }) => {
    const m = clone(h);
    m.requests = clone(b.requests);
    m.files = clone(b.files);
    const first = b.outcome.kind === 'result' && b.outcome.content && b.outcome.content[0];
    const status = first && /PageBolt API error \((\d{3})\)/.exec(first.text || '');
    const g = textItem(guidanceText(status && (status[1] === '401' || status[1][0] === '5') ? Number(status[1]) : 500));
    m.outcome = b.outcome.kind === 'result' ? { ...clone(b.outcome), content: [...clone(b.outcome.content || []), g] } : { kind: 'result', isError: true, content: [g] };
    return m;
  },
  CANCEL: ({ s, b, h }) => ({ ...clone(h), requests: clone(b.requests.slice(0, s.target)), outcome: { kind: 'none' }, files: [] }),
  ACCEPTED_NO_RESUBMIT: ({ b, h }) => ({
    ...clone(h),
    requests: clone(b.requests.slice(0, 1)),
    outcome: { kind: 'result', isError: true, content: [textItem(acceptedText('its answer had no job id'))] },
    files: [],
  }),
  ACT_ONCE: ({ b, h }) => ({
    ...clone(h),
    requests: clone(b.requests.slice(0, 1)),
    outcome: { kind: 'result', isError: true, content: [textItem('Act error: fetch failed'), textItem(ACT_NOTE)] },
    files: [],
  }),
  ACT_USAGE: ({ b, h }) => ({
    ...clone(h),
    requests: clone(b.requests),
    outcome: { kind: 'result', isError: false, content: [textItem('Status: success\n\nUsage: 2 planner calls, 77/22 tokens, cost 3 requests, 9 remaining.')] },
    files: clone(b.files),
  }),
};

/** Base-record mutants: [name, applies(row), mutate(row) -> new BASE record]. */
const BASE_OPERATORS = [
  ['base record without its second (sync) POST', ({ b }) => b.requests.filter((q) => q.method !== 'GET').length >= 2, ({ b }) => {
    const m = clone(b);
    const i = m.requests.findIndex((q, k) => q.method !== 'GET' && k > m.requests.findIndex((x) => x.method !== 'GET'));
    m.requests.splice(i, 1);
    return m;
  }],
  ['base record whose second POST repeats the first body', ({ b }) => b.requests.filter((q) => q.method !== 'GET').length >= 2, ({ b }) => {
    const m = clone(b);
    const non = m.requests.filter((q) => q.method !== 'GET');
    non[1].hash = non[0].hash;
    return m;
  }],
];

/** All mutants of the recorded rows: [{ name, s, b, h }]. */
export function mutants(rows) {
  const out = [];
  const push = (name, row, h) => {
    if (view(h) === view(row.h) && JSON.stringify(h) === JSON.stringify(row.h)) return; // not a mutation
    if (view(h) === view(row.b)) return; // base's own behaviour: SAME is correct
    out.push({ name: `${name} @ ${row.s.name}`, s: row.s, b: row.b, h });
  };
  for (const row of rows) {
    for (const [name, applies, mutate] of OPERATORS) if (applies(row)) push(name, row, mutate(row));
    for (const [name, re, mutate] of REVIEWER) if (re.test(row.s.name)) push(name, row, mutate(row));
    // Base mutants only where a rule documented the row: elsewhere a changed
    // base record is simply a different (SAME or DIFF) comparison.
    if (row.status === 'DOCUMENTED') {
      for (const [name, applies, mutate] of BASE_OPERATORS) {
        if (!applies(row)) continue;
        const b = mutate(row);
        if (JSON.stringify(b) === JSON.stringify(row.b)) continue; // not a mutation (e.g. a retry already repeats the body)
        out.push({ name: `${name} @ ${row.s.name}`, s: row.s, b, h: row.h });
      }
    }
    const own = RULE_INDEX.get(scenarioKey(row.s, row.b));
    for (const [rule, delta] of Object.entries(DELTAS)) {
      if (own && own.rule === rule) continue; // inside the rule's tuple
      push(`${rule} delta transplanted outside its tuple`, row, delta(row));
    }
  }
  return out;
}

export const REVIEWER_MUTANTS = REVIEWER.map(([name]) => name);
