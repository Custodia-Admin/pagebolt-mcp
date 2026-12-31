// Documented differences from npm 1.17.1 or 31fb519, as an exact table.
//
// Pure data and pure functions (no I/O), shared by scripts/differential/run.mjs
// (the real-stdio matrix) and test/differential-classifier.test.mjs (the
// in-memory mutation test). A rule applies to a scenario only when the
// scenario's tuple
//     tool[variant] | target request role | scripted behaviour | call mode | base outcome class
// is EQUAL to one of the rule's rows; the row then states the complete HEAD
// result, computed from base's result (requests, content, files). Anything
// else that differs from base is DIFF. "HEAD's non-GET requests are a prefix
// of base's", exit code 0 without a signal, and never worse than base at stdin
// EOF (answer, exit, responses left connected) are invariants no rule can
// waive.
//
// Five rules: GUIDANCE, CANCEL, ACCEPTED_NO_RESUBMIT, ACT_ONCE and ACT_USAGE
// (the last two only for act_on_page). CANCEL and ACCEPTED_NO_RESUBMIT are exact: a cancelled call
// sends exactly base's first `target` requests (the stub holds the target's
// answer until the server closes it, so there is no grace window), and an
// accepted enqueue is a documented difference only where base's own record
// shows the additional synchronous POST it avoids.

export const RULES = {
  GUIDANCE: 'HEAD appends exactly one "How to fix:" text item to an error result whose final PageBolt HTTP status is 401/402/403/429/500-599 (no server hint, not an ElevenLabs refusal). Base content is unchanged and first; same requests, same files. The appended text is computed by the harness from the scripted status, which must equal the status in base content[0].',
  CANCEL: 'HEAD honours notifications/cancelled for every request id (including 0 and ""): it stops at once. HEAD sends no answer, writes no file, and its requests are exactly base\'s first T requests, T = the target request, whose answer the stub holds until the server closes it (no grace window). Base 31fb519 ignores the cancel and keeps working (for ids 0 and "" it also answers).',
  ACCEPTED_NO_RESUBMIT: 'record_video async, direct 2xx or final 202. Base submitted a synchronous render after a failed body read or missing job id. HEAD preserves the enqueue and any redirect hop, omits only the sync POST and returns one isError text naming the status, no resend and list_jobs. No file.',
  ACT_ONCE: 'act_on_page is sent once. Where base sent the POST again (4xx, 5xx, broken connection), HEAD stops after the first and returns that error, with guidance that says it was not sent again. Where no HTTP answer could be used (timeout, broken connection, unreadable body), one extra text item says the run may have started.',
  ACT_USAGE: 'act_on_page usage line: the API sends usage.turns, not plannerCalls. Base printed "undefined planner calls"; HEAD prints the number. Same requests, every other byte unchanged.',
};

// Exact guidance texts (src/index.mjs apiErrorGuidance), for the stub's error
// bodies (no hint, no upgrade_url). <STUB> is the stub's base URL as
// normalised by the harness.
export function guidanceText(status, once = false) {
  if (status === 401) {
    return 'How to fix: PageBolt did not accept the API key (HTTP 401). Set PAGEBOLT_API_KEY in this MCP server\'s environment (the "env" block of your MCP client config) to a valid key from <STUB>/settings#api-keys, then restart the MCP server.';
  }
  const retried = once ? 'this request was not sent again automatically, because it may start billable work' : 'this call was already retried once';
  if (once && status === 429) return `How to fix: rate limited (HTTP 429) (plan limit: 60 requests/minute); ${retried}. Wait 2s before calling again, or upgrade for a higher limit at <STUB>/settings#billing.`;
  if (status >= 500 && status <= 599) {
    return `How to fix: PageBolt had a server-side error (HTTP ${status}); ${retried}. Try again in a minute; if it keeps failing, simplify the request (fewer steps, a shorter page) or email hello@pagebolt.dev with the time of the call.`;
  }
  throw new Error(`no guidance text in the table for HTTP ${status}`);
}

export function acceptedText(reason) {
  return `Video recording error: PageBolt API error: PageBolt accepted the request (HTTP 202) but ${reason}. ` +
    'The request was not resent, because that could start and charge the same work twice. For a video, check list_jobs for the job before trying again.';
}

/**
 * ACT_ONCE: behaviour -> base's class, HEAD's error text, and either the
 * guided HTTP status or `unknown` (no usable answer: the run may exist).
 * `resent: false`: base did not send twice either; only the note is new.
 */
export const ACT_NOTE = 'How to fix: PageBolt may have started this run and may charge for it, so it was not sent again. See check_usage before you call act_on_page again.';
const ACT_ONCE = {
  http400: { base: 'ok', error: 'PageBolt API error (400): Bad request' },
  http500: { base: 'ok', error: 'PageBolt API error (500): boom', status: 500 },
  'http500-always': { base: 'error', error: 'PageBolt API error (500): boom', status: 500 },
  'http401-then-stalled-headers': { base: 'error', error: 'PageBolt API error (401): Invalid API key.', status: 401 },
  http429: { base: 'ok', error: 'PageBolt API error (429): Rate limit exceeded.', status: 429 },
  'http429-retry-after': { base: 'ok', error: 'PageBolt API error (429): Rate limit exceeded.', status: 429 },
  'see-other-then-503': { base: 'ok', error: 'PageBolt API error (503): busy', status: 503, sent: 2 }, // the POST and the GET it was redirected to
  'http503-stalled-body': { base: 'ok', error: 'PageBolt API error (503): HTTP 503 Service Unavailable', status: 503 },
  reset: { base: 'ok', error: 'fetch failed', unknown: true },
  'stalled-headers': { base: 'error', error: 'PageBolt API error: request timed out after 120s. The target site may be slow or unresponsive.', unknown: true, resent: false },
  'stalled-body': { base: 'error', error: 'terminated', unknown: true, resent: false },
};

/** Tool variants in the matrix and the role of each target request in their normal flow. */
export const ROLES = {
  take_screenshot: { 1: 'POST' },
  generate_pdf: { 1: 'POST' },
  create_og_image: { 1: 'POST' },
  run_sequence: { 1: 'POST' },
  'record_video[async]': { 1: 'enqueue POST', 2: 'poll GET' },
  'record_video[sync]': { 1: 'sync POST' },
  'record_video[async+download]': { 1: 'enqueue POST', 2: 'poll GET', 3: 'download GET' },
  inspect_page: { 1: 'POST' },
  observe_page: { 1: 'POST' },
  export_sequence: { 1: 'POST' },
  import_agent_trace: { 1: 'POST' },
  act_on_page: { 1: 'POST' },
  visual_diff: { 1: 'POST' },
  list_devices: { 1: 'GET' },
  list_elevenlabs_voices: { 1: 'GET' },
  check_usage: { 1: 'GET' },
  list_jobs: { 1: 'GET' },
  get_job: { 1: 'GET' },
  create_session: { 1: 'POST' },
  list_sessions: { 1: 'GET' },
  destroy_session: { 1: 'DELETE' },
};

export const BEHAVIOURS = ['normal', 'http400', 'http500', 'http500-always', 'http401-then-stalled-headers', 'http429', 'http429-retry-after', 'see-other-then-503', 'see-other-then-200', 'accepted-no-job-id', 'http503-stalled-body', 'stalled-body', 'slow-body', 'stalled-headers', 'reset', 'redirect'];
// Extra cases only for an async video enqueue, without cancellation or EOF.
export const REDIRECT_202 = new Map([303, 307, 308].map((code) => [`redirect-${code}-202-no-job-id`, code]));
// Behaviours whose target answer has a body (so a trigger "@body" exists).
export const HAS_BODY = new Set(['normal', 'http400', 'http500', 'http500-always', 'http401-then-stalled-headers', 'http429', 'http429-retry-after', 'accepted-no-job-id', 'http503-stalled-body', 'stalled-body', 'slow-body']);
export const MODES = ['none', 'cancel@request', 'cancel@body', 'eof@request', 'eof@body'];

/**
 * Does the tool wait for the TARGET response's body? Only then does an "@body"
 * trigger (cancel / EOF while that body is arriving) exist; otherwise the tool
 * has moved on (or answered) before the trigger and the cancel races its
 * answer by design (MCP lets a response cross a cancel), on base and HEAD
 * alike. Not awaited, on both servers: a retryable status (429, 503: the body
 * is discarded and the request retried at once), a non-2xx hosted-video
 * download (not read: the hosted URL is returned), and a 2xx DELETE
 * (destroy_session never reads it). Those tuples get no @body modes; their
 * @request modes (the request held before any header) still run.
 */
const RETRY_DISCARDS = new Set(['http429', 'http429-retry-after', 'http503-stalled-body']);
const NON_2XX = new Set(['http400', 'http500', 'http500-always', 'http401-then-stalled-headers', 'http429', 'http429-retry-after', 'http503-stalled-body']);
export function targetBodyAwaited(role, behaviour) {
  if (!HAS_BODY.has(behaviour)) return false;
  if (role === 'download GET') return !NON_2XX.has(behaviour);
  if (RETRY_DISCARDS.has(behaviour)) return false;
  if (role === 'DELETE') return NON_2XX.has(behaviour);
  return true;
}
// stdin EOF drains like base: these modes are expected to behave like none.
const NONE_LIKE = ['none', 'eof@request', 'eof@body'];
const CANCEL_MODES = ['cancel@request', 'cancel@body'];
const BASE_CLASSES = ['ok', 'error', 'rpc-error', 'none'];

export const toolVariant = (s) => `${s.tool}${s.variant ? `[${s.variant}]` : ''}`;
export const roleOf = (s) => (ROLES[toolVariant(s)] || {})[s.target] || '?';

/** none | rpc-error | error (tool result with isError) | ok */
export function outcomeClass(o) {
  if (!o || o.kind === 'none') return 'none';
  if (o.kind === 'error') return 'rpc-error';
  return o.isError ? 'error' : 'ok';
}

export const tupleKey = (tv, role, behaviour, mode, baseClass) => [tv, role, behaviour, mode, baseClass].join(' | ');
export const scenarioKey = (s, b) => tupleKey(toolVariant(s), roleOf(s), s.behaviour, s.mode, outcomeClass(b.outcome));

// ── the table ────────────────────────────────────────────────────────────
function buildRows() {
  const rows = [];
  const add = (rule, tv, role, behaviour, modes, baseClass, extra = {}) => {
    for (const mode of modes) rows.push({ rule, key: tupleKey(tv, role, behaviour, mode, baseClass), ...extra });
  };
  // GUIDANCE: the final attempt failed with a guided status. http500-always:
  // every request the tool makes from the target on answers 500, so the error
  // reaches the result for every callApi request (the hosted-video download
  // is a plain fetch whose failure is not an error result: no row).
  for (const [tv, roles] of Object.entries(ROLES)) {
    for (const [, role] of Object.entries(roles)) {
      if (role === 'download GET' || tv === 'act_on_page') continue; // act: ACT_ONCE
      add('GUIDANCE', tv, role, 'http500-always', NONE_LIKE, 'error', { status: 500 });
    }
  }
  // A 401 carrying the user's ElevenLabs key is final (no retry, as on base),
  // so its 401 is the final status; every other tool retries into the stall.
  add('GUIDANCE', 'list_elevenlabs_voices', 'GET', 'http401-then-stalled-headers', NONE_LIKE, 'error', { status: 401 });
  for (const [behaviour, { base, ...extra }] of Object.entries(ACT_ONCE)) add('ACT_ONCE', 'act_on_page', 'POST', behaviour, NONE_LIKE, base, extra);
  for (const behaviour of ['normal', 'slow-body', 'redirect']) add('ACT_USAGE', 'act_on_page', 'POST', behaviour, NONE_LIKE, 'ok');
  // CANCEL: every cancel scenario, whatever base did.
  for (const [tv, roles] of Object.entries(ROLES)) {
    for (const role of Object.values(roles)) {
      for (const behaviour of BEHAVIOURS) {
        for (const baseClass of BASE_CLASSES) add('CANCEL', tv, role, behaviour, CANCEL_MODES, baseClass);
      }
    }
  }
  // Direct 2xx or a redirect ending in an explicit 202, never a redirected 200.
  for (const tv of ['record_video[async]', 'record_video[async+download]']) {
    for (const [behaviour, redirect] of REDIRECT_202) {
      add('ACCEPTED_NO_RESUBMIT', tv, 'enqueue POST', behaviour, ['none'], 'ok', { redirect, reason: 'its answer had no job id' });
    }
    add('ACCEPTED_NO_RESUBMIT', tv, 'enqueue POST', 'accepted-no-job-id', NONE_LIKE, 'ok', { reason: 'its answer had no job id' });
    add('ACCEPTED_NO_RESUBMIT', tv, 'enqueue POST', 'stalled-body', NONE_LIKE, 'ok', { reason: 'its response body could not be read (terminated)' });
  }
  return rows;
}

export const RULE_ROWS = buildRows();
export const RULE_INDEX = new Map(RULE_ROWS.map((r) => [r.key, r]));
if (RULE_INDEX.size !== RULE_ROWS.length) throw new Error('rules.mjs: duplicate tuple in the rule table');
