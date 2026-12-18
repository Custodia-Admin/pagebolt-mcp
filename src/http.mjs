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
// Once PageBolt has accepted a non-GET request (2xx), the work is queued or done
// and billable: its response body gets this many request timeouts (default
// 600 s) to arrive, and it is never sent again, whatever happens to the body.
const ACCEPTED_BODY_FACTOR = 5;
// stdio: the request deadline stays armed through the response body (as on
// feat/mcp-world-class 8917497). The #10 rework sets this to false (base
// timing: the deadline is cleared when the headers arrive). Hosted mode never
// reads it: its deadlines come only from cfg.policy.
const STDIO_BODY_DEADLINE = true;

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
 * Cap the bytes read from a response body (hosted: policy.maxResponseBytes).
 * A Content-Length above the cap fails before reading; a streamed body is read
 * chunk by chunk and abandoned (reader cancelled) as soon as it passes the cap.
 * A response without a stream (test doubles) keeps its own readers and is
 * checked after reading text()/arrayBuffer().
 */
export function capBody(res, maxBytes) {
  if (!(maxBytes > 0)) return res;
  const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
  const stream = res.body && typeof res.body.getReader === 'function' ? res.body : null;
  const readCapped = async () => {
    if (Number.isFinite(declared) && declared > maxBytes) {
      if (stream) stream.cancel().catch(() => {});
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
  if (stream) {
    res.arrayBuffer = async () => { const b = await readCapped(); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
    res.text = async () => (await readCapped()).toString('utf8');
    res.json = async () => JSON.parse((await readCapped()).toString('utf8'));
    res.blob = undefined;
    return res;
  }
  const check = (read, size) => async (...args) => {
    if (Number.isFinite(declared) && declared > maxBytes) throw tooLargeError(maxBytes);
    const v = await read(...args);
    if (size(v) > maxBytes) throw tooLargeError(maxBytes);
    return v;
  };
  if (typeof res.text === 'function') res.text = check(res.text.bind(res), (v) => Buffer.byteLength(String(v)));
  if (typeof res.arrayBuffer === 'function') res.arrayBuffer = check(res.arrayBuffer.bind(res), (v) => v.byteLength);
  if (typeof res.json === 'function') res.json = check(res.json.bind(res), () => 0);
  return res;
}

/**
 * The body of an accepted (2xx) non-GET answer did not arrive in time (`ms`),
 * could not be read (`cause`: connection reset, invalid JSON) or lacked what
 * was needed (`what`). Never resent.
 */
export function acceptedBodyError(status, ms, cause, what = cause
  ? `its response body could not be read (${cause.message || cause})`
  : `its response body did not arrive within ${ms / 1000}s`) {
  const err = new Error(`PageBolt API error: PageBolt accepted the request (HTTP ${status}) but ${what}. ` +
    'The request was not resent, because that could start and charge the same work twice. For a video, check list_jobs for the job before trying again.');
  err.accepted = true;
  return err;
}

/**
 * Keep a request's deadline and cancellation armed while its body is read:
 * json()/text()/arrayBuffer()/blob() reject with the cancel (or timeout) error
 * as soon as the request is aborted, even when the body stalls, and release()
 * runs once the body has been read. The tool call's context also runs it when
 * the call ends, for responses whose body is never read. Inside a tool call each
 * parsed JSON body is kept (structuredContent is built from them).
 */
export function guardBody(res, { signal, release, abortError, ctx, endpoint, method, acceptedStatus = null }) {
  if (ctx) ctx.releases.push(release);
  const guard = (read) => async (...args) => {
    let onAbort;
    try {
      if (signal.aborted) throw abortError();
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(abortError());
        signal.addEventListener('abort', onAbort, { once: true });
      });
      const reading = Promise.resolve().then(() => read(...args));
      reading.catch(() => {}); // the abort may win the race; never leave it unhandled
      return await Promise.race([reading, aborted]);
    } catch (err) {
      const e = signal.aborted ? abortError() : err;
      // Reading an accepted answer failed: mark it so that no caller resubmits
      // the request (see record_video's sync fallback). The message is kept.
      if (acceptedStatus && e && typeof e === 'object' && !e.cancelled) {
        e.accepted = true;
        e.acceptedStatus = acceptedStatus;
      }
      throw e;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      release();
    }
  };
  for (const m of ['json', 'text', 'arrayBuffer', 'blob']) {
    if (typeof res[m] === 'function') res[m] = guard(res[m].bind(res));
  }
  if (ctx && typeof res.json === 'function') {
    const parse = res.json;
    res.json = async () => {
      const data = await parse();
      ctx.responses.push({ endpoint, method, data });
      return data;
    };
  }
  return res;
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
    const bodyDeadline = policy ? policy.bodyDeadline === true : STDIO_BODY_DEADLINE;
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

    let lastError;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (cancel && cancel.aborted) throw cancelledError();
      if (deadline !== null && Date.now() >= deadline) throw budgetError(lastError);
      // Guidance describes the final attempt only: forget an earlier attempt's
      // HTTP error (a 401 followed by a retry that times out is a timeout).
      if (ctx) ctx.lastApiError = null;
      // The deadline and the cancellation hook stay armed until the response BODY
      // has been read (guardBody), not only until the headers arrive: a stalled
      // body times out, and a cancel during the body stops the call before
      // anything is written. release() disarms both; it is idempotent.
      const controller = new AbortController();
      // With a wait budget, one attempt never outlives it (a slow GET is cut).
      const attemptMs = deadline !== null ? Math.max(0, Math.min(timeoutMs, deadline - Date.now())) : timeoutMs;
      const byBudget = attemptMs < timeoutMs;
      let timer = setTimeout(() => controller.abort(), attemptMs);
      const onCancel = () => { clearTimeout(timer); controller.abort(); };
      if (cancel) cancel.addEventListener('abort', onCancel, { once: true });
      const release = () => {
        clearTimeout(timer);
        if (cancel) cancel.removeEventListener('abort', onCancel);
      };
      // release() and close the response: a body nobody will read (a discarded
      // 503 before a retry, an unread body when the call ends) must not keep the
      // connection, and with it the process, alive. A no-op once a body was read.
      const dispose = () => {
        release();
        if (!controller.signal.aborted) controller.abort();
      };
      const abortError = () => (cancel && cancel.aborted ? cancelledError() : (byBudget ? budgetError() : timeoutError()));
      let handedOff = false;

      try {
        const init = { method, headers, body, signal: controller.signal };
        // Hosted mode never follows a redirect: the key must reach the pinned
        // API origin only (a 3xx is answered as an error below).
        if (policy) init.redirect = 'manual';
        const res = await doFetch(url, init);
        if (!bodyDeadline && deadline === null) clearTimeout(timer); // the deadline covers the headers only
        if (maxBytes) capBody(res, maxBytes);

        if (policy && (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400))) {
          const redirectErr = new Error(`PageBolt API error (${res.status || 'redirect'}): the API answered with a redirect, which this server never follows (the API key is sent only to ${baseUrl}).`);
          redirectErr.noRetry = true;
          throw redirectErr;
        }

        if (res.ok) {
          if (ctx) ctx.lastApiError = null;
          handedOff = true;
          if (method === 'GET') {
            return guardBody(res, { signal: controller.signal, release: dispose, abortError, ctx, endpoint, method });
          }
          // Accepted (2xx) non-GET: PageBolt has queued or done the work, so the
          // request must never be sent again (no retry here, and callers must not
          // fall back to another submission: errors reading this body carry
          // `accepted`). The body gets its own, longer deadline from now on.
          clearTimeout(timer);
          const acceptedMs = policy ? policy.acceptedBodyMs : timeoutMs * ACCEPTED_BODY_FACTOR;
          if (acceptedMs > 0) timer = setTimeout(() => controller.abort(), acceptedMs);
          const acceptedAbortError = () => (cancel && cancel.aborted
            ? cancelledError()
            : acceptedBodyError(res.status, acceptedMs));
          return guardBody(res, { signal: controller.signal, release: dispose, abortError: acceptedAbortError, ctx, endpoint, method, acceptedStatus: res.status });
        }

        // hosted: policy.retryStatus decides (never for a POST: it may start billable work).
        const statusRetry = policy ? policy.retryStatus(res.status, method) : true;
        if (RETRYABLE_STATUSES.has(res.status) && attempt < MAX_RETRIES && statusRetry) {
          dispose(); // this body is discarded: close it now, not after the retry delay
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
          errJson = await guardBody(res, { signal: controller.signal, release, abortError }).json();
          errorMsg = errJson.error || JSON.stringify(errJson);
          // Surface structured fields from PageBolt's clearer browser errors
          if (errJson.code) errorMsg += ` [${errJson.code}]`;
          if (errJson.hint) errorMsg += ` Hint: ${errJson.hint}`;
          // hosted: API error text may echo page content; frame it inline.
          if (policy && policy.frameApiText) errorMsg = policy.frameApiText(errorMsg);
        } catch (readErr) {
          if (controller.signal.aborted) throw abortError();
          if (readErr && readErr.tooLarge) throw readErr;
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
        httpErr.attempts = attempt + 1; // how many times this request was sent (guidance wording)
        throw httpErr;
      } catch (err) {
        release();
        if (cancel && cancel.aborted) throw cancelledError();
        if (err && err.waitBudget) throw err;
        if (err.name === 'AbortError' || controller.signal.aborted) throw byBudget ? budgetError(err) : timeoutError();
        lastError = err;
        if (ctx) ctx.lastApiError = err;
        const retry = policy
          ? policy.retryAfterError(err, method)
          : !err.finalClientError && !err.message.startsWith('PageBolt API error:');
        if (attempt < MAX_RETRIES && retry) {
          // hosted wait budget: a retry that would start at or after it is not made.
          if (deadline !== null && Date.now() + 1000 * (attempt + 1) >= deadline) throw budgetError(err);
          await sleep(1000 * (attempt + 1), cancel);
          continue;
        }
        throw err;
      } finally {
        if (!handedOff) dispose();
      }
    }
    throw lastError;
  }

  /**
   * Unkeyed GET of a public document on the API origin (the api-docs
   * resource). With a policy (hosted): the policy deadline (kept through the
   * body when policy.bodyDeadline), the response cap, no redirects, no retry,
   * no API key. Without a policy (stdio): the plain fetch it always was.
   */
  async function fetchPublic(url) {
    if (!policy) return doFetch(url);
    const ms = policy.timeoutMs(new URL(url).pathname, 'GET');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const dispose = () => { clearTimeout(timer); if (!controller.signal.aborted) controller.abort(); };
    try {
      const res = await doFetch(url, { method: 'GET', headers: { 'user-agent': userAgent }, signal: controller.signal, redirect: 'manual' });
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) throw new Error(`redirect (${res.status}) refused`);
      if (!policy.bodyDeadline) clearTimeout(timer);
      if (policy.maxResponseBytes) capBody(res, policy.maxResponseBytes);
      guardBody(res, { signal: controller.signal, release: dispose, abortError: () => new Error(`timed out after ${ms / 1000}s`) });
      // The text goes out in one message: a document whose JSON-escaped form
      // does not fit policy.maxMessageBytes (less 4 KiB of envelope) is refused,
      // and the caller answers with its embedded fallback.
      if (policy.maxMessageBytes > 0 && typeof res.text === 'function') {
        const read = res.text;
        const max = policy.maxMessageBytes - 4096;
        res.text = async () => {
          const t = await read();
          if (Buffer.byteLength(JSON.stringify(t), 'utf8') > max) throw tooLargeError(max);
          return t;
        };
      }
      return res;
    } catch (err) {
      dispose();
      throw err;
    }
  }

  return { callApi, requireApiKey, fetchPublic };
}
