// Pure classifier for the differential harness (no I/O): given a scenario and
// the recorded base and HEAD runs, decide SAME, DOCUMENTED (one exact row of
// rules.mjs), DIFF, INVARIANT (HEAD broke a rule no row can waive) or
// INVALID (the scenario never exercised what it scripts, so it proves
// nothing). Used by run.mjs and by test/differential-classifier.test.mjs.
//
// On this branch (PR B) HEAD honours cancels (rule CANCEL, exact: base's
// first `target` requests, the target's answer being held until the server
// closed it), never resubmits an accepted enqueue (rule ACCEPTED_NO_RESUBMIT,
// only where base's record shows the sync POST), answers the call in flight
// at stdin EOF, exits after it, and leaves no response connected.
//
// Record shape (both sides): {
//   requests: [{ method, path, hash, at }], outcome: { kind: 'none'|'error'|'result', ... },
//   files: [{ name, hash, mtime }], exit: { code, signal } | null, exitMs,
//   triggeredAt (ms, when the scripted trigger fired; null if never),
//   cancelSentAt, answeredBeforeTrigger, openAfterAnswer: [..], notes: [..]
// }
import { REDIRECT_202, RULE_INDEX, scenarioKey, outcomeClass, guidanceText, acceptedText, ACT_NOTE } from './rules.mjs';

export const reqKey = (r) => `${r.method} ${r.path} ${r.hash}`;
const filesKey = (r) => JSON.stringify(r.files.map((f) => [f.name, f.hash]));
const outKey = (o) => JSON.stringify(o);
const nonGet = (r) => r.requests.filter((q) => q.method !== 'GET').map(reqKey);
const shortReq = (k) => k.split(' ').slice(0, 2).join(' ');

/** Did the scripted behaviour actually happen in this run? */
function triggerReached(s, r) {
  if (s.mode === 'none') return r.requests.length >= s.target;
  return r.triggeredAt != null;
}

/** The complete HEAD result a rule row expects, computed from base. */
function expectedHead(row, s, b, h) {
  if (row.rule === 'GUIDANCE') {
    const first = b.outcome.content && b.outcome.content[0];
    const text = first && typeof first.text === 'string' ? first.text : '';
    if (!text.includes(`PageBolt API error (${row.status}): `)) return { error: `base content[0] does not carry HTTP ${row.status}: ${text.slice(0, 120)}` };
    return {
      requests: b.requests.map(reqKey),
      outcome: { kind: 'result', isError: true, content: [...b.outcome.content, { type: 'text', text: guidanceText(row.status) }] },
      files: filesKey(b),
    };
  }
  if (row.rule === 'CANCEL') {
    // Exact: the stub held the target's answer until the server closed it, so
    // nothing after the target can have been sent.
    return { requests: b.requests.slice(0, s.target).map(reqKey), outcome: { kind: 'none' }, files: '[]' };
  }
  if (row.rule === 'ACCEPTED_NO_RESUBMIT') {
    // Precondition from base's own record: the async enqueue and then the
    // synchronous resubmission this rule avoids.
    const [enqueue, hop] = b.requests;
    const sync = b.requests.at(-1);
    const videoPost = (q) => q.method === 'POST' && q.path === '/api/v1/video';
    if (b.requests.length !== (row.redirect ? 3 : 2) || !videoPost(enqueue) || !videoPost(sync) || enqueue.hash === sync.hash) {
      return { error: `base record lacks the sync resubmission: [${b.requests.map(reqKey).map(shortReq).join(' | ')}]` };
    }
    if (row.redirect) {
      const expectedHop = row.redirect === 303 ? hop.method === 'GET' : hop.method === 'POST' && hop.hash === enqueue.hash;
      if (!expectedHop || hop.path !== '/api/v1/video/') return { error: 'base record lacks the expected redirect hop' };
    }
    return {
      requests: b.requests.slice(0, -1).map(reqKey),
      outcome: { kind: 'result', isError: true, content: [{ type: 'text', text: acceptedText(row.reason) }] },
      files: '[]',
    };
  }
  if (row.rule === 'ACT_ONCE') {
    const { error, status, unknown = false, sent = 1, resent = true } = row;
    const posts = b.requests.filter((q) => q.method === 'POST').map(reqKey);
    if (posts.length !== (resent ? 2 : 1) || new Set(posts).size !== 1) return { error: `base sent ${posts.length} POST(s), expected ${resent ? 'the same one twice' : 'one'}` };
    const content = [{ type: 'text', text: `Act error: ${error}` }];
    if (!resent && outKey(b.outcome) !== outKey({ kind: 'result', isError: true, content })) return { error: `base outcome is not "${error}"` };
    if (status) content.push({ type: 'text', text: guidanceText(status, true) });
    if (unknown) content.push({ type: 'text', text: ACT_NOTE });
    return { requests: b.requests.slice(0, sent).map(reqKey), outcome: { kind: 'result', isError: true, content }, files: '[]' };
  }
  if (row.rule === 'ACT_USAGE') {
    const [was, now] = ['\nUsage: undefined planner calls, ', '\nUsage: 2 planner calls, ']; // the stub's usage.turns
    const [first, ...rest] = b.outcome.content;
    if (!first.text.includes(was)) return { error: 'base text lacks "undefined planner calls"' };
    return { requests: b.requests.map(reqKey), outcome: { ...b.outcome, content: [{ ...first, text: first.text.replace(was, now) }, ...rest] }, files: filesKey(b) };
  }
  return { error: `unknown rule ${row.rule}` };
}

export function classify(s, b, h, { limitMs = 8000 } = {}) {
  const out = { status: 'SAME', rules: [], why: [], invariants: [] };
  const finish = (status) => {
    if (status) out.status = status;
    if (out.status === 'INVALID') return out;
    if (out.invariants.length) out.status = out.status === 'DIFF' ? 'DIFF+INVARIANT' : 'INVARIANT';
    return out;
  };

  // ── validity: the scenario must have exercised what it scripts ──
  if (b.notes.some((n) => n.startsWith('harness error'))) { out.why.push(`base: ${b.notes.join('; ')}`); return finish('INVALID'); }
  if (!triggerReached(s, b)) {
    out.why.push(s.mode === 'none' ? `base sent ${b.requests.length} request(s); target request #${s.target} never happened` : 'trigger point never reached on base');
    return finish('INVALID');
  }

  // ── HEAD invariants (no rule waives these) ──
  const hNon = nonGet(h);
  const bNon = nonGet(b);
  if (!hNon.every((k, i) => k === bNon[i])) out.invariants.push(`HEAD non-GET requests [${hNon.map(shortReq).join(' | ')}] are not a prefix of base's [${bNon.map(shortReq).join(' | ')}]`);
  if (h.notes.some((n) => n.startsWith('harness error'))) out.invariants.push(h.notes.join('; '));
  const isCancel = s.mode.startsWith('cancel');
  const isEof = s.mode.startsWith('eof');
  const hReached = triggerReached(s, h);
  if (isCancel && hReached) {
    // No grace window: the target's answer was held until HEAD closed it.
    if (h.requests.length > s.target) out.invariants.push(`HEAD sent ${h.requests.length - s.target} HTTP request(s) after the cancelled target request #${s.target}`);
    const late = h.files.filter((f) => f.mtime >= h.triggeredAt).map((f) => f.name);
    if (late.length) out.invariants.push(`HEAD wrote ${late.join(',')} after the cancel`);
    if (h.outcome.kind !== 'none' && !h.answeredBeforeTrigger) out.invariants.push('HEAD answered after the cancel');
  }
  if (isEof && h.outcome.kind === 'none') out.invariants.push('HEAD did not answer the call in flight at stdin EOF');
  if (h.exitMs == null || !h.exit) out.invariants.push(isEof ? `HEAD did not exit within ${limitMs / 1000} s of stdin EOF (drain)` : 'HEAD did not exit after stdin EOF');
  else if (h.exit.code !== 0 || h.exit.signal) out.invariants.push(`HEAD exited with code ${h.exit.code} signal ${h.exit.signal}`);
  if (h.openAfterAnswer && h.openAfterAnswer.length) out.invariants.push(`HEAD left ${h.openAfterAnswer.length} response(s) connected after answering: ${h.openAfterAnswer.join(', ')}`);

  if (!hReached) {
    out.why.push(s.mode === 'none' ? `HEAD sent ${h.requests.length} request(s); target #${s.target} never happened (base reached it)` : 'trigger point reached on base but not on HEAD');
    return finish('DIFF');
  }

  const bReq = b.requests.map(reqKey);
  const hReq = h.requests.map(reqKey);
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  // For the explicit final-202 cases, matching npm would reproduce its extra sync send.
  if (!REDIRECT_202.has(s.behaviour) && same(bReq, hReq) && outKey(b.outcome) === outKey(h.outcome) && filesKey(b) === filesKey(h)) return finish();

  // ── documented differences: exact tuple, exact expected HEAD result ──
  const key = scenarioKey(s, b);
  const row = RULE_INDEX.get(key);
  if (row) {
    const exp = expectedHead(row, s, b, h);
    if (exp.error) out.why.push(`${row.rule}: ${exp.error}`);
    else {
      const bad = [];
      if (!same(exp.requests, hReq)) bad.push(`requests: expected [${exp.requests.map(shortReq).join(' | ')}] head [${hReq.map(shortReq).join(' | ')}]`);
      if (outKey(exp.outcome) !== outKey(h.outcome)) bad.push(`outcome: expected ${outKey(exp.outcome).slice(0, 300)} head ${outKey(h.outcome).slice(0, 300)}`);
      if (exp.files !== filesKey(h)) bad.push(`files: expected ${exp.files} head ${filesKey(h)}`);
      if (!bad.length) { out.rules.push(row.rule); return finish('DOCUMENTED'); }
      out.why.push(`${row.rule} row ${key} does not hold: ${bad.join(' ; ')}`);
    }
  }
  if (!same(bReq, hReq)) out.why.push(`requests: base [${bReq.map(shortReq).join(' | ')}] head [${hReq.map(shortReq).join(' | ')}]`);
  if (outKey(b.outcome) !== outKey(h.outcome)) out.why.push(`outcome (${outcomeClass(b.outcome)} -> ${outcomeClass(h.outcome)}): base ${outKey(b.outcome).slice(0, 300)} head ${outKey(h.outcome).slice(0, 300)}`);
  if (filesKey(b) !== filesKey(h)) out.why.push(`files: base ${filesKey(b)} head ${filesKey(h)}`);
  return finish('DIFF');
}

/** Message-size scenarios: no rule exists any more, so anything but SAME is a DIFF. */
export function classifySize(b, h) {
  const out = { status: 'SAME', rules: [], why: [], invariants: [] };
  if (b.notes.some((n) => n.startsWith('harness error')) || b.outcome.kind === 'none') {
    out.status = 'INVALID';
    out.why.push(`base: ${b.notes.join('; ') || 'no answer'}`);
    return out;
  }
  if (!h.ping) out.invariants.push('HEAD stopped answering ping');
  if (h.exitMs == null || !h.exit) out.invariants.push('HEAD did not exit after stdin EOF');
  else if (h.exit && (h.exit.code !== 0 || h.exit.signal)) out.invariants.push(`HEAD exited with code ${h.exit.code} signal ${h.exit.signal}`);
  if (h.outcome.kind === 'none') out.invariants.push('HEAD sent no response (silence)');
  const reqs = (r) => JSON.stringify(r.requests.map((q) => `${reqKey(q)} ${q.bytes}`));
  if (reqs(b) !== reqs(h) || outKey(b.outcome) !== outKey(h.outcome)) {
    out.status = 'DIFF';
    out.why.push(`base ${outKey(b.outcome).slice(0, 200)} (${b.requests.length} req); head ${outKey(h.outcome).slice(0, 200)} (${h.requests.length} req)`);
  }
  if (out.invariants.length) out.status = out.status === 'DIFF' ? 'DIFF+INVARIANT' : 'INVARIANT';
  return out;
}
