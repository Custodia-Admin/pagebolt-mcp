// Pure classifier for the differential harness (no I/O): given a scenario and
// the recorded base and HEAD runs, decide SAME, DOCUMENTED (one exact row of
// rules.mjs), DIFF, INVARIANT (HEAD broke a rule no row can waive) or
// INVALID (the scenario never exercised what it scripts, so it proves
// nothing). Used by run.mjs and by test/differential-classifier.test.mjs.
//
// On this branch HEAD must never be worse than base: the lifecycle
// invariants (answer at stdin EOF, exit after it, responses left connected)
// are measured against base's own record. A cancel is not acted on (as on
// base), so cancel@* scenarios get no rule and must be SAME.
//
// Record shape (both sides): {
//   requests: [{ method, path, hash, at }], outcome: { kind: 'none'|'error'|'result', ... },
//   files: [{ name, hash, mtime }], exit: { code, signal } | null, exitMs,
//   triggeredAt (ms, when the scripted trigger fired; null if never),
//   cancelSentAt, answeredBeforeTrigger, openAfterAnswer: [..], notes: [..]
// }
import { RULE_INDEX, scenarioKey, outcomeClass, guidanceText } from './rules.mjs';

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
  const isEof = s.mode.startsWith('eof');
  const hReached = triggerReached(s, h);
  const exited = (r) => r.exitMs != null && !!r.exit;
  if (isEof && h.outcome.kind === 'none' && b.outcome.kind !== 'none') out.invariants.push('HEAD did not answer the call in flight at stdin EOF (base did)');
  if (!exited(h) && exited(b)) out.invariants.push(isEof ? `HEAD did not exit within ${limitMs / 1000} s of stdin EOF (drain); base did` : 'HEAD did not exit after stdin EOF; base did');
  else if (exited(h) && (h.exit.code !== 0 || h.exit.signal)) out.invariants.push(`HEAD exited with code ${h.exit.code} signal ${h.exit.signal}`);
  const open = (r) => (r.openAfterAnswer || []).length;
  if (open(h) > open(b)) out.invariants.push(`HEAD left ${open(h)} response(s) connected after answering (base ${open(b)}): ${h.openAfterAnswer.join(', ')}`);

  if (!hReached) {
    out.why.push(s.mode === 'none' ? `HEAD sent ${h.requests.length} request(s); target #${s.target} never happened (base reached it)` : 'trigger point reached on base but not on HEAD');
    return finish('DIFF');
  }

  const bReq = b.requests.map(reqKey);
  const hReq = h.requests.map(reqKey);
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  if (same(bReq, hReq) && outKey(b.outcome) === outKey(h.outcome) && filesKey(b) === filesKey(h)) return finish();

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
  if ((h.exitMs == null || !h.exit) && b.exitMs != null && b.exit) out.invariants.push('HEAD did not exit after stdin EOF; base did');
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
