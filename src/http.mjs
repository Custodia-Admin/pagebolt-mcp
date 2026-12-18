/**
 * PageBolt HTTP layer: one client per server instance (createHttpClient), so
 * the API key, base URL, user agent and fetch implementation live in a
 * closure, never in module state. Two servers in one process each send only
 * their own key.
 *
 * Module state here is limited to constants and `callContext`, an
 * AsyncLocalStorage whose store is created per tool call (see runTool in
 * server.mjs); it holds no key and nothing outlives the call.
 *
 * Importing this module reads no environment variable and starts nothing.
 *
 * stdio (no cfg.policy) is the #14 call behaviour exactly: one timer, the
 * request deadline up to the response headers; the cancel hook stays armed
 * until the body is read; the per-call billing ledger (assertMaySend). Every
 * hosted-only deadline, cap and retry rule comes from cfg.policy.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

// ─── Per-call context ───────────────────────────────────────────
// Every tool call runs inside callContext (see runTool). callApi and pollJob
// read it to honour client cancellation (extra.signal), report progress
// (extra._meta.progressToken), remember the last PageBolt HTTP error (for the
// fix-it guidance appended to error results) and keep the parsed API
// responses (from which structuredContent is built). Outside a tool call the
// store is undefined and every helper behaves exactly as before.
export const callContext = new AsyncLocalStorage();

/** Record facts a handler computed locally (e.g. the saved file path) for structuredContent. */
export function noteFacts(facts) {
  const ctx = callContext.getStore();
  if (ctx) Object.assign(ctx.facts, facts);
}

export function reportProgress(message) {
  const ctx = callContext.getStore();
  if (ctx) ctx.progress.send(message);
}

export function cancelledError() {
  const err = new Error('Cancelled by the client.');
  err.name = 'CancelledError';
  err.cancelled = true;
  return err;
}

/** setTimeout as a promise that rejects early when `signal` aborts (no signal: plain delay). */
export function sleep(ms, signal) {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(cancelledError()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Throw if the client cancelled the current tool call (checked right before writing files). */
export function throwIfCancelled() {
  const ctx = callContext.getStore();
  if (ctx && ctx.signal && ctx.signal.aborted) throw cancelledError();
}

// ─── HTTP helper (with timeout + retry) ─────────────────────────
export const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRIES = 1;
export const REQUEST_TIMEOUT_MS = 120_000;

/**
 * PageBolt accepted (2xx) a non-GET request earlier in this call, and its
 * answer could not be read (`cause`: connection reset, invalid JSON, a hosted
 * body deadline) or lacked what was needed (`what`). Never resent.
 */
export function acceptedBodyError(status, cause, what = cause
  ? `its response body could not be read (${cause.message || cause})`
  : 'this call tried to send it again') {
  const err = new Error(`PageBolt API error: PageBolt accepted the request (HTTP ${status}) but ${what}. ` +
    'The request was not resent, because that could start and charge the same work twice. For a video, check list_jobs for the job before trying again.');
  err.accepted = true;
  return err;
}

/**
 * The billing invariant, enforced per tool call (ctx.ledger): after a billable
 * (non-GET) request, the call may send another one only through a transition
 * base 31fb519 also takes, chosen only from what base saw: no response at all
 * (base's request deadline before the headers, a network error), or the
 * received status plus its error body. A received status is latched and never
 * discarded. Terminal, with zero further non-GET requests: a 2xx (PageBolt
 * accepted the work, whatever happens to its body afterwards) and a client
 * cancel. Throws when the next non-GET send is not allowed.
 */
function assertMaySend(ctx, method) {
  if (ctx && ctx.signal && ctx.signal.aborted) {
    if (ctx.ledger.terminal === null) ctx.ledger.terminal = 'cancelled';
    throw cancelledError();
  }
  if (method === 'GET' || !ctx || ctx.ledger.terminal === null) return;
  throw ctx.ledger.terminal === 'accepted'
    ? acceptedBodyError(ctx.ledger.status, ctx.ledger.readError)
    : cancelledError();
}

/**
 * Error for a response body larger than policy.maxResponseBytes (hosted
 * only). Never retried; after an accepted POST it is an accepted-body error
 * (never resent).
 */
function tooLargeError(maxBytes) {
  const err = new Error(`PageBolt API error: the response is larger than ${maxBytes} bytes, more than this hosted server reads. Ask for less (fewer outputs, a smaller viewport, format "jpeg" or "webp").`);
  err.noRetry = true;
  err.tooLarge = true;
  return err;
}

/**
 * A read-only view of `res` whose body readers stop at `maxBytes` (hosted:
 * policy.maxResponseBytes). The Response itself is never modified. A
 * Content-Length above the cap fails before reading; a streamed body is read
 * chunk by chunk and abandoned (reader cancelled) as soon as it passes the
 * cap. A response without a stream (test doubles) keeps its own readers and is
 * checked after reading.
 */
export function capBody(res, maxBytes) {
  if (!(maxBytes > 0)) return res;
  const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
  const stream = res.body && typeof res.body.getReader === 'function' ? res.body : null;
  const view = {
    ok: res.ok, status: res.status, statusText: res.statusText, headers: res.headers,
    redirected: res.redirected, url: res.url, type: res.type,
  };
  if (stream) {
    const readCapped = async () => {
      if (Number.isFinite(declared) && declared > maxBytes) {
        stream.cancel().catch(() => {});
        throw tooLargeError(maxBytes);
      }
      const reader = stream.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          reader.cancel().catch(() => {});
          throw tooLargeError(maxBytes);
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total);
    };
    view.arrayBuffer = async () => { const b = await readCapped(); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
    view.text = async () => (await readCapped()).toString('utf8');
    view.json = async () => JSON.parse((await readCapped()).toString('utf8'));
    return view;
  }
  const check = (name, size) => async () => {
    if (Number.isFinite(declared) && declared > maxBytes) throw tooLargeError(maxBytes);
    const v = await res[name]();
    if (size(v) > maxBytes) throw tooLargeError(maxBytes);
    return v;
  };
  if (typeof res.text === 'function') view.text = check('text', (v) => Buffer.byteLength(String(v)));
  if (typeof res.arrayBuffer === 'function') view.arrayBuffer = check('arrayBuffer', (v) => v.byteLength);
  if (typeof res.json === 'function') view.json = check('json', () => 0);
  return view;
}

/**
 * The body of one PageBolt response, read under the tool call's cancellation.
 * The Response object itself is never modified: callApi hands its callers
 * this wrapper, whose json() / text() / arrayBuffer() / blob() call the
 * response's own methods once (so an implementation whose json() awaits
 * this.text(), like node-fetch 3, reads exactly as it would unguarded, and a
 * non-extensible Response works). Only that outer read is guarded:
 * - it rejects with the cancel error as soon as the CLIENT cancels (`cancel`),
 *   even when the body stalls; a failure is reported as a cancellation only
 *   when the client's own signal is aborted;
 * - when it finishes (either way) only the cancel hook is removed (release);
 *   a body that was read is never aborted afterwards.
 * abandon() closes the response only if no read was ever started (a body
 * nobody will read); runTool calls it for every response when the call ends.
 * stdio has no timer here: a body takes as long as it takes, as on base.
 * `deadline` (hosted policy only, else null): { error(), disarm() }. The
 * request's own timer stays armed through the read; when it fires (the
 * controller aborts) the read rejects with deadline.error(), and the timer is
 * disarmed once the read settles.
 * Inside a tool call with structured output, each parsed JSON body is kept.
 */
export function guardBody(res, { cancel, controller, release, ctx, endpoint, method, accepted = false, deadline = null }) {
  let started = false;
  const abandon = () => {
    release();
    if (deadline) deadline.disarm();
    if (!started && !controller.signal.aborted) controller.abort();
  };
  const read = (name) => async () => {
    started = true;
    let onAbort;
    let onDeadline;
    try {
      if (cancel && cancel.aborted) throw cancelledError();
      if (deadline && controller.signal.aborted) throw deadline.error();
      const reading = Promise.resolve().then(() => res[name]());
      reading.catch(() => {}); // the cancel may win the race; never leave it unhandled
      const racers = [reading];
      if (cancel) {
        racers.push(new Promise((_, reject) => {
          onAbort = () => reject(cancelledError());
          cancel.addEventListener('abort', onAbort, { once: true });
        }));
      }
      if (deadline) {
        racers.push(new Promise((_, reject) => {
          onDeadline = () => reject(cancel && cancel.aborted ? cancelledError() : deadline.error());
          controller.signal.addEventListener('abort', onDeadline, { once: true });
        }));
      }
      const value = racers.length > 1 ? await Promise.race(racers) : await reading;
      if (name === 'json' && ctx && ctx.structured) ctx.responses.push({ endpoint, method, data: value });
      return value;
    } catch (err) {
      const e = cancel && cancel.aborted
        ? cancelledError()
        : (deadline && controller.signal.aborted && !(err && err.tooLarge) ? deadline.error() : err);
      // Reading an accepted answer failed: kept for the refusal message if a
      // caller then tries to submit again (see record_video's sync fallback).
      if (accepted && ctx && !(e && e.cancelled)) ctx.ledger.readError = e;
      throw e;
    } finally {
      if (onAbort) cancel.removeEventListener('abort', onAbort);
      if (onDeadline) controller.signal.removeEventListener('abort', onDeadline);
      release();
      if (deadline) deadline.disarm();
    }
  };
  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    redirected: res.redirected,
    url: res.url,
    json: read('json'),
    text: read('text'),
    arrayBuffer: read('arrayBuffer'),
    blob: read('blob'),
    abandon,
  };
}

/**
 * One HTTP client per server instance.
 *
 * @param {object} cfg
 * @param {string|undefined} cfg.apiKey      PageBolt API key (sent as x-api-key)
 * @param {string} cfg.baseUrl               API origin, no trailing slash
 * @param {string} cfg.userAgent             user-agent header value
 * @param {Function} cfg.fetch               fetch implementation (resolved per call)
 * @param {Function} cfg.timeoutMs           (endpoint, method) => request deadline in ms
 * @param {string} cfg.missingKeyMessage     error text when no key is configured
 * @param {object} [cfg.policy]              hosted-mode policy (modes/hosted.mjs hostedHttpPolicy);
 *                                           omitted = stdio. Every hosted-only limit lives here:
 *   timeoutMs(endpoint, method)  request deadline (replaces cfg.timeoutMs)
 *   bodyDeadline: boolean        keep that deadline armed while the body is read
 *   acceptedBodyMs: number|null  deadline for the body of an accepted (2xx) POST (null: none)
 *   maxResponseBytes: number     response body byte cap (0/absent: none)
 *   retryStatus(status, method)  whether a 429/502/503/504 answer is retried (once)
 *   retryAfterError(err, method) whether any other failed attempt is retried (once)
 *   extraHeaders: object|null    added to every request (X-Forwarded-For)
 *   frameApiText(msg)            frames the text of a JSON API error (untrusted, random tag)
 *   and redirects are never followed (redirect: 'manual', a 3xx is an error).
 */
export function createHttpClient(cfg) {
  const { apiKey, baseUrl, userAgent, missingKeyMessage } = cfg;
  const doFetch = cfg.fetch;
  const policy = cfg.policy || null;

  function requireApiKey() {
    if (!apiKey) throw new Error(missingKeyMessage);
  }

  async function callApi(endpoint, options = {}) {
    requireApiKey();
    const url = `${baseUrl}${endpoint}`;
    const method = options.method || 'GET';
    const headers = {
      'x-api-key': apiKey,
      'user-agent': userAgent,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(policy && policy.extraHeaders ? policy.extraHeaders : {}),
      ...(options.headers || {}),
    };
    const body = options.body ? JSON.stringify(options.body) : undefined;
    const carriesElevenLabsKey = Object.keys(options.headers || {}).some((h) => h.toLowerCase() === 'x-elevenlabs-key');
    const ctx = callContext.getStore();
    const cancel = ctx && ctx.signal;
    const timeoutMs = policy ? policy.timeoutMs(endpoint, method) : cfg.timeoutMs(endpoint, method, options);
    const bodyDeadline = !!policy && policy.bodyDeadline === true;
    const maxBytes = policy ? policy.maxResponseBytes : 0;
    const timeoutError = () => new Error(`PageBolt API error: request timed out after ${timeoutMs / 1000}s. The target site may be slow or unresponsive.`);
    // hosted (policy) only: options.deadline (epoch ms) is the end of the
    // caller's wait budget (record_video's job polls). No attempt or retry
    // starts at or after it, and each attempt is cut when it arrives; the
    // caller gets an error marked waitBudget and keeps what it already has.
    const deadline = policy && Number.isFinite(options.deadline) ? options.deadline : null;
    const budgetError = (cause) => {
      const err = new Error('PageBolt API error: the wait budget of this call ran out before PageBolt answered.');
      err.waitBudget = true;
      err.noRetry = true;
      if (cause) err.cause = cause;
      return err;
    };

    // A bounded record_video poll owns its retries: each must consume a
    // poll slot and observe the same start-to-start spacing as a success.
    const retries = deadline === null ? MAX_RETRIES : 0;
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      assertMaySend(ctx, method);
      if (deadline !== null && Date.now() >= deadline) throw budgetError(lastError);
      // Guidance describes the final attempt only: forget an earlier attempt's
      // HTTP error (a 401 followed by a retry that times out is a timeout).
      if (ctx) ctx.lastApiError = null;
      // stdio: base timing exactly: the ONLY timer is the request deadline up
      // to the response headers, cleared as soon as they arrive. The body then
      // takes as long as it takes (as on base). The cancellation hook alone
      // stays armed until the body has been read (guardBody). hosted: the
      // policy may keep the deadline armed through the body (bodyDeadline, a
      // wait budget) and gives an accepted POST's body its own deadline.
      //
      // Two separate clean-ups, never confused:
      // - release(): remove the cancel hook. Runs after a body read finished.
      //   It aborts nothing, so it can never look like a cancellation.
      // - abandon (guardBody / the `finally` below): close a response whose
      //   body nobody started reading (a discarded 503 before a retry, a body
      //   left unread when the call ends), so it cannot keep the connection, and
      //   with it the process, alive. Never runs on a body that was read.
      // Whether the CLIENT cancelled is only ever decided from `cancel` (the
      // tool call's signal), never from this request's own controller.
      const controller = new AbortController();
      // With a wait budget, one attempt never outlives it (a slow GET is cut).
      const attemptMs = deadline !== null ? Math.max(0, Math.min(timeoutMs, deadline - Date.now())) : timeoutMs;
      const byBudget = attemptMs < timeoutMs;
      let timer = setTimeout(() => controller.abort(), attemptMs);
      const onCancel = () => controller.abort();
      if (cancel) cancel.addEventListener('abort', onCancel, { once: true });
      const release = () => { if (cancel) cancel.removeEventListener('abort', onCancel); };
      // hosted: what a read cut by the timer reports (replaced for an accepted POST).
      let abortError = () => (byBudget ? budgetError() : timeoutError());
      let reader = null; // guardBody(res) once the headers are in
      let handedOff = false;

      try {
        const init = { method, headers, body, signal: controller.signal };
        // Hosted mode never follows a redirect: the key must reach the pinned
        // API origin only (a 3xx is answered as an error below).
        if (policy) init.redirect = 'manual';
        if (deadline !== null && (attemptMs <= 0 || Date.now() >= deadline || options.dispatch?.() === false)) {
          throw budgetError(lastError);
        }
        const res = await doFetch(url, init);
        // The deadline covers the headers only (stdio always; hosted without
        // bodyDeadline and without a wait budget).
        const timedBody = !!policy && (bodyDeadline || deadline !== null);
        if (!timedBody) clearTimeout(timer);

        if (policy && (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400))) {
          const redirectErr = new Error(`PageBolt API error (${res.status || 'redirect'}): the API answered with a redirect, which this server never follows (the API key is sent only to ${baseUrl}).`);
          redirectErr.noRetry = true;
          throw redirectErr;
        }

        // Only the billable request's OWN answer can say PageBolt accepted it.
        // fetch follows redirects: after a 303 the 2xx belongs to the GET the
        // redirect led to (and after a 307/308 to a resend elsewhere), which is
        // no evidence that this POST was accepted. Such an answer is handled
        // exactly as base handled it (its callers' fallbacks included).
        const billable = !!ctx && method !== 'GET' && !res.redirected;
        if (billable) ctx.ledger.status = res.status;
        const source = maxBytes ? capBody(res, maxBytes) : res;
        const bodyTimer = policy ? { error: () => abortError(), disarm: () => clearTimeout(timer) } : null;
        reader = guardBody(source, { cancel, controller, release, ctx, endpoint, method, accepted: billable && res.ok, deadline: bodyTimer });

        if (res.ok) {
          if (ctx) ctx.lastApiError = null;
          handedOff = true;
          // Accepted (2xx, its own answer) non-GET: PageBolt has queued or done
          // the work, so no further non-GET request leaves this call
          // (assertMaySend), whatever happens to this body and whatever a
          // caller's fallback decides.
          if (billable) ctx.ledger.terminal = 'accepted';
          if (policy && method !== 'GET') {
            // hosted: the accepted body gets its own deadline (policy.acceptedBodyMs; none when null).
            clearTimeout(timer);
            const acceptedMs = policy.acceptedBodyMs;
            if (acceptedMs > 0) timer = setTimeout(() => controller.abort(), acceptedMs); // hosted only (policy)
            abortError = () => acceptedBodyError(res.status, null, `its response body did not arrive within ${acceptedMs / 1000}s`);
          }
          if (ctx) ctx.abandons.push(reader.abandon);
          return reader;
        }

        // hosted: policy.retryStatus decides (never for a POST: it may start billable work).
        const statusRetry = policy ? policy.retryStatus(res.status, method) : true;
        if (RETRYABLE_STATUSES.has(res.status) && attempt < retries && statusRetry) {
          reader.abandon(); // this body is discarded: close it now, not after the retry delay
          const retryAfter = parseInt(res.headers.get('retry-after'), 10);
          const delayMs = retryAfter > 0 ? retryAfter * 1000 : 1000 * (attempt + 1);
          // hosted wait budget: a retry that would start at or after it is not made.
          if (deadline !== null && Date.now() + Math.min(delayMs, 10_000) >= deadline) throw budgetError(new Error(`HTTP ${res.status}`));
          await sleep(Math.min(delayMs, 10_000), cancel);
          continue;
        }

        let errorMsg;
        let errJson = null;
        try {
          errJson = await reader.json();
          errorMsg = errJson.error || JSON.stringify(errJson);
          // Surface structured fields from PageBolt's clearer browser errors
          if (errJson.code) errorMsg += ` [${errJson.code}]`;
          if (errJson.hint) errorMsg += ` Hint: ${errJson.hint}`;
          // hosted: API error text may echo page content; frame it inline.
          if (policy && policy.frameApiText) errorMsg = policy.frameApiText(errorMsg);
        } catch (readErr) {
          if (cancel && cancel.aborted) throw cancelledError();
          if (policy && readErr && (readErr.waitBudget || readErr.tooLarge)) throw readErr;
          if (policy && controller.signal.aborted) throw abortError();
          errorMsg = `HTTP ${res.status} ${res.statusText}`;
        }
        const httpErr = new Error(`PageBolt API error (${res.status}): ${errorMsg}`);
        // Only for requests that carry a customer's ElevenLabs key: a 4xx (key refused, voice
        // missing, credits) is final, so the key is not sent a second time and the rejected-key
        // budget is not spent twice. Every other request keeps the existing single retry after a
        // 4xx (unchanged behaviour for existing scripts). 5xx / network keep the retry everywhere.
        httpErr.finalClientError = carriesElevenLabsKey && res.status >= 400 && res.status < 500;
        // Inputs for apiErrorGuidance (never the key: only status, server fields and headers).
        httpErr.status = res.status;
        httpErr.api = errJson && typeof errJson === 'object' ? errJson : {};
        httpErr.retryAfterHeader = res.headers.get('retry-after');
        if (policy) httpErr.attempts = attempt + 1; // how many times this request was sent (guidance wording)
        throw httpErr;
      } catch (err) {
        clearTimeout(timer);
        release();
        if (cancel && cancel.aborted) assertMaySend(ctx, method); // throws: cancelled is terminal
        if (policy) {
          if (err && err.waitBudget) throw err;
          if (err.name === 'AbortError' || controller.signal.aborted) throw byBudget ? budgetError(err) : timeoutError();
        } else if (err.name === 'AbortError') {
          throw timeoutError();
        }
        lastError = err;
        if (ctx) ctx.lastApiError = err;
        const retry = policy
          ? policy.retryAfterError(err, method)
          : !err.finalClientError && !err.message.startsWith('PageBolt API error:');
        if (deadline !== null && (retry || policy.retryStatus(err.status, method))) {
          throw Object.assign(new Error('Retry job status at the next poll', { cause: err }), {
            pollRetry: true, retryAfterHeader: err.retryAfterHeader,
          });
        }
        if (attempt < retries && retry) {
          await sleep(1000 * (attempt + 1), cancel);
          continue;
        }
        throw err;
      } finally {
        if (!handedOff) {
          clearTimeout(timer);
          release();
          if (reader) reader.abandon();
          else if (!controller.signal.aborted) controller.abort(); // no response object: nothing is left to read
        }
      }
    }
    throw lastError;
  }

  /**
   * Unkeyed GET of a public document on the API origin (the api-docs
   * resource). Without a policy (stdio): the plain fetch it always was, with
   * the caller's init (its cancel signal). With a policy (hosted): the policy
   * deadline (kept through the body when policy.bodyDeadline), the response
   * cap, the message budget, no redirects, no retry, no API key, and the
   * caller's signal still aborts it. Returns { ok, status, text() }.
   */
  async function fetchPublic(url, init = {}) {
    if (!policy) return doFetch(url, init);
    const ms = policy.timeoutMs(new URL(url).pathname, 'GET');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms); // hosted only (policy)
    const outer = init && init.signal;
    const onOuter = () => { clearTimeout(timer); controller.abort(); };
    if (outer) {
      if (outer.aborted) controller.abort();
      else outer.addEventListener('abort', onOuter, { once: true });
    }
    const release = () => { if (outer) outer.removeEventListener('abort', onOuter); };
    try {
      const res = await doFetch(url, { method: 'GET', headers: { 'user-agent': userAgent }, signal: controller.signal, redirect: 'manual' });
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) throw new Error(`redirect (${res.status}) refused`);
      if (!policy.bodyDeadline) clearTimeout(timer);
      const source = policy.maxResponseBytes ? capBody(res, policy.maxResponseBytes) : res;
      const reader = guardBody(source, {
        cancel: null, controller, release, ctx: null, endpoint: null, method: 'GET',
        deadline: { error: () => new Error(`timed out after ${ms / 1000}s`), disarm: () => clearTimeout(timer) },
      });
      // registerResources measures the complete result with its request id.
      return { ok: res.ok, status: res.status, text: () => reader.text() };
    } catch (err) {
      clearTimeout(timer);
      release();
      if (!controller.signal.aborted) controller.abort();
      throw err;
    }
  }

  return { callApi, requireApiKey, fetchPublic };
}
