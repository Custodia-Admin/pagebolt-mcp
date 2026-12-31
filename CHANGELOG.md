# Changelog

All notable changes to the PageBolt MCP server are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **`act_on_page` (local stdio) starts at most one run per call.** It sends one request and never repeats it. Before, a 4xx or 5xx answer or a broken connection sent it a second time, which could start and charge a second run. That includes 429 and 503: the API can answer 503 after a run has started. The other tools still retry once. After a timeout, a broken connection or an unreadable answer, an extra text item says the run may have started and may be charged.
- **`act_on_page` usage line** shows the number of planner calls instead of `undefined`, and leaves out anything the API does not send. Pay-as-you-go calls no longer say `null remaining`.

### Removed

- **`allowedDomains`, `credentials` and `session_id` from `act_on_page`.** The API refuses them. A client that still sends one gets an error result, `MCP error -32602: allowedDomains is not supported by act_on_page. Nothing was run or charged.`, and no request is sent.

## [1.18.1] - 2026-12-31

Published to npm as `next`; `latest` remains 1.17.1.

### Fixed

- **Hosted `act_on_page`** waits 115 seconds for the PageBolt API instead of 40, so runs up to the API's 110-second limit return their answer.

### Changed

- **`act_on_page` description**: 1 request per planning turn plus successful tools (pay as you go: $0.20 per call), and a verified email is required. The earlier text gave the wrong price and said Starter+.

## [1.18.0] - 2026-12-18

Connect to `https://mcp.pagebolt.dev/mcp` over Streamable HTTP with your existing PageBolt API key as a Bearer token. No local install or OAuth is needed. See the [README](README.md) for Cursor setup and the [PageBolt docs](https://pagebolt.dev/docs) for the full reference.

Published to npm as `next`; `latest` remained 1.17.1 at release. For the new stdio features, run `npx -y pagebolt-mcp@1.18.0`.

### Differences for existing stdio callers

Compared with 1.17.1 over real stdio (differential harness, `npm run test:differential`; real MCP SDK client test, `test/sdk-client-e2e.test.mjs`; `test/published-baseline.test.mjs`). "1.17.1" means both the published npm package (commit eeeccbb), installed with SDK 1.26.0 and with 1.32.3, and `main` at 31fb519 (SDK 1.26.0; adds `list_elevenlabs_voices` and ElevenLabs narration). An existing call differs in exactly three ways:

1. **Error guidance**: an error result whose final PageBolt HTTP status is 401, 402, 403, 429 or 500-599 (no server hint, not an ElevenLabs refusal) gets one extra trailing `How to fix: ...` text item. The original error text is unchanged and stays first. The item is left out when the answer with it would come within 64 KiB of the MCP SDK client's 10,485,760-byte stdio read limit (the client drops a longer message and closes the connection).
2. **Cancellation is honoured**: after `notifications/cancelled` (any request id, including `0` and `""`) the call stops at once: no further PageBolt request, no file written, no answer. 1.17.1 ignored the cancel and kept working (and for ids `0` / `""` still answered). A video job PageBolt already accepted keeps rendering server-side.
3. **No extra render after a direct 2xx or any final 202**: if the async `record_video` response is unreadable or has neither a job ID nor inline video, 1.17.1 submitted a synchronous render that could incur another charge. The client now reports that the request was accepted and not resent. Check `list_jobs` before retrying. This includes a 307 or 308 ending in 202 and even the rare 303 → GET → 202. A redirected 200 with neither a job ID nor inline video still falls back to a synchronous render, including the usual 303 → GET → 200.

The other requests sent to PageBolt (including 1.17.1's retries and its fallbacks after a refusal or no response), their timing (one 120 s request-to-headers deadline), message sizes (stdio messages of any size are read), stdin EOF (in-flight calls finish and are answered, then the process exits) and every other result's `content` are those of 1.17.1. Metadata changed: titles, annotations, rewritten tool descriptions and server instructions, the real version in `initialize` and in the `user-agent`. Progress notifications are sent only to clients that ask for them. Structured output is off unless `PAGEBOLT_MCP_STRUCTURED=1`. `tools/list` is about 1.7 KB larger (titles, annotations, descriptions).

If your 1.17.1 install resolved SDK 1.32 or later (`^1.26.0` allows it; a fresh install today gets 1.32.3), two more things differ, because this server restores SDK 1.26's behaviour:

4. **A `tools/call` without `arguments` is refused** (no request sent). With SDK 1.32, 1.17.1 ran it as `{}`, so `create_og_image`, `list_devices`, `check_usage`, `list_jobs`, `create_session` and `list_sessions` did work (the other tools refused it with a different text). Send `arguments: {}` explicitly; that works on every version.
5. **Validation error texts** are SDK 1.26's: invalid tool arguments give 1.26's error result text, and `prompts/get` with missing or invalid arguments gives `-32602` with the zod issue list as JSON (SDK 1.30+ writes "Required at url"; same codes either way).

### Added

- **MCP SDK 1.32** (`registerTool` / `registerPrompt` / `registerResource`): human **titles** on every tool, prompt and the API-docs resource; `title` and `websiteUrl` in the server info.
- **Tool annotations** on all 19 stdio tools (16 on hosted MCP) (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`); rationale table in the README.
- **Structured output (opt-in)**: `PAGEBOLT_MCP_STRUCTURED=1` adds an `outputSchema` and `structuredContent` to every tool, alongside the unchanged text/image content. Off by default: it travels in the same message as the content, so an answer near the MCP SDK client's 10 MiB stdio read limit (which 1.17.1 delivered) could go over it and be lost.
- **Progress notifications** for clients that send a `progressToken`: per-poll progress for `record_video` jobs, and a keep-alive every 5 s for any tool waiting on PageBolt. They stop when the call is cancelled.
- **Cancellation**: a cancelled call aborts its PageBolt request (also while its body is arriving) and stops polling immediately (a cancelled video render still finishes server-side; there is no job-cancel endpoint yet).
- **Fix-it guidance on API errors**: HTTP 401/402/403/429/5xx error results get one extra `How to fix: ...` text item (key setup, upgrade/top-up link, Retry-After). The original error text is unchanged and stays first; the item is never added when it would bring the answer within 64 KiB of the SDK client's 10 MiB read limit.
- **`pagebolt-mcp/server`**: a side-effect-free factory, `createPageboltServer({ apiKey, baseUrl, mode, userAgent, fetch, requestContext })`, returning an unconnected `McpServer`. Importing it reads no environment variable and starts nothing; the API key lives in the server instance, so one process can serve several keys. The `pagebolt-mcp` CLI is now a thin wrapper around it (same behaviour).
- **`mode: 'hosted'`** (for PageBolt's hosted MCP endpoint; the CLI never uses it): no filesystem access (no `saveTo`), hosted links instead of files, `record_video` returns a job handle after a bounded wait (≤ 30 s). Check it with `get_job` rather than resubmitting: duplicate suppression is not guaranteed. Private watch links require owner sign-in. No persistent browser sessions, but `run_sequence` and `record_video` still accept `cookies` or `authState` for sites PageBolt can reach. Hosted mode uses strict input schemas, never follows redirects from the PageBolt API and takes the ElevenLabs key only from the connection's `X-ElevenLabs-Key` header.
  - Hosted message budget enforced on the transport: every message is measured as sent (UTF-8 bytes of its JSON) and stays within `policy.maxMessageBytes`, dropping the guidance item first, then answering a fixed bounded error; never more, never a changed id.
  - Hosted request ids are limited to 256 bytes (`hostedAdmission` for hosts: HTTP 400, `-32600`, id null; the server never dispatches a longer id).
  - `record_video` polls start at least 5 seconds apart. Set `wait_s: 0` to skip polling or `wait_s` from 1 to 5 for at most one poll. Checking one job with `get_job` is free. Listing jobs with `list_jobs` and successful renders count toward your plan.

### Changed

- Server instructions are about 64% shorter (13.8k → 5.0k characters): duplicated tables and parameter lists were removed; the cross-tool guidance stayed. Several tool descriptions were tightened.
- The server reports its real version (from `package.json`) in `initialize` and in its `user-agent` (previously hardcoded `1.16.0` / `1.16.1`).

### Fixed

- Hosted video status checks respect the wait limit even on retries. The minimum message budget is now 96 KiB so clients can discover every tool. Reference documents and error messages that fit are no longer shortened to reserve space for optional guidance.
- SDK 1.30+ closes its stdio server transport once an incoming message passes 10 MiB; this server keeps its own stdio transport (SDK 1.26's behaviour, without a size limit), so messages of any size are read, as with SDK 1.26.
- SDK 1.30+ reformats validation errors and SDK 1.32+ runs a `tools/call` or `prompts/get` with `arguments` omitted as `{}`; tool and prompt validation errors and the refusal of omitted tool arguments are SDK 1.26's (Differences 4 and 5).
- Request ids `0` and `""` can be cancelled (the SDK's own handler ignores falsy ids).
- The per-call ledger blocks further billable requests after a direct 2xx or any final 202. Redirect handling itself is unchanged.
- stdin EOF drains (requests already received finish and are answered, then the process exits 0), as in 1.17.1; a closed stdout (EPIPE) no longer crashes the process.
- Responses nobody will read (a discarded 503 before its retry, a body left unread when the call ends, a cancelled download) are closed instead of holding the connection open.

### Internal

- Tests: golden compatibility fixtures recorded on 1.17.1, input-schema compatibility, structured-output validation (AJV), progress, error guidance, prompt-validation errors recorded on 1.17.1, release-metadata agreement, schema lint, a facts check on the shortened descriptions, cancellation through body reads, the per-call billing ledger, stdio lifecycle (EOF drain, EPIPE), a redirected enqueue, and an end-to-end test with the real MCP SDK client (`Client` + `StdioClientTransport`): a 5.5 MB `export_sequence`, a near-limit `generate_pdf` and a near-limit HTTP 500 error (no guidance item) are answered and the next ping works; best-effort guidance with malformed API error fields.
- Published-release baseline: `test/published-baseline.test.mjs` and the real-client test take installed copies of the npm 1.17.1 tarball (`PAGEBOLT_EXTRA_BASES`) and extra client SDKs (`PAGEBOLT_E2E_CLIENT_SDKS`).
- Differential harness (`npm run test:differential`, needs a 1.17.1 checkout or installed tarball): base and this server over real stdio against one scripted API stub; every difference must match an exact row of `scripts/differential/rules.mjs` (GUIDANCE; CANCEL with exactly the target request count, the target's answer held until the server closes it; ACCEPTED_NO_RESUBMIT only where base's own record shows the second POST). Its classifier has an in-memory mutation test in `npm test`.
- CI: `.github/workflows/test.yml` runs `npm ci && npm test` on Node 20 and 22 for pull requests and pushes to `main`.

## [1.17.1]

### Changed

- **`highlight` default style is now `spotlight`** (dims everything except the element). `outline`, `pulse`, `glow` and `arrow` are still available via `style`.

## [1.17.0]

### Added

- **`export_sequence` tool** — build a sequence as importable JSON (steps, pace, `audioGuide`) without running it. Paste it into the dashboard's Sequence builder via *Import JSON*, then edit and re-run. Pass `save: true` to also store it in Saved Automations (shown in the dashboard and the Chrome extension Library).
- **Authenticated recordings** — `cookies` and `authState` on `record_video`, `run_sequence` and related tools; values are sent to PageBolt only and never returned.
- **`highlight` step** (soft indigo outline by default, optional note) and **`pauseAfter`** on steps.
- **`optional: true`** on steps — skipped quickly when the selector isn't on the page (cookie banners, popups).
- **`audioGuide.pacing`** — `overlap` (default) or `sequential` narration timing.

## [1.16.1]

### Improved

- **Clearer API error messages** — tool failures now surface PageBolt's structured
  `error`, `code`, and `hint` fields (e.g. `target_connection_timeout`,
  `request_timeout`) instead of opaque HTTP status text. Agents can tell when the
  *target site* timed out vs a PageBolt issue. Client request timeout message
  also notes that the external site may be slow.

## [1.16.0]

### Added

- **`observe_page` `format` parameter** — pass `format: "flatdomtree"` to get the
  browser-use / Alibaba page-agent representation: `dom_text` (an indexed
  plain-text DOM, e.g. `[1]<button>Sign in</button>`) plus a `selectors` map
  (`{"1":"#signin"}`) instead of the JSON `elements` array. Both are surfaced in
  the tool result and remain wrapped as untrusted page content. Defaults to
  `"json"` (unchanged behavior).
- **`import_agent_trace` tool** — wraps `POST /api/v1/sequences/import`. Convert a
  page-agent/browser-use action trace into a re-runnable PageBolt sequence.
  Accepts `trace` (required; supports both `{action, index|selector, ...}` and
  `{action_name: {...}}` shapes), `selectors` (optional index→CSS map, e.g. from
  `observe_page` `format:"flatdomtree"`), `name`, `type` (`sequence`|`video`),
  and `save` (`false` = dry run that returns the translated steps without
  persisting). Does not consume request quota.
- **Async video rendering in `record_video`** — long recordings can be enqueued
  as async jobs (`async: true`, `202 { job_id, ... }`) and polled to completion,
  so they don't hit MCP client / API request timeouts. The async result is a
  private hosted video URL (its bytes can't be pulled back via the API key).
  New optional params: `async` and `pollTimeoutMs` (default 240000). `async`
  defaults to `true`, **except when `saveTo` is provided**, in which case the
  synchronous path is used so the video file is actually produced/embedded/saved
  (preserving prior behavior). Set `async: false` explicitly to always get the
  inline video. Falls back to synchronous rendering automatically if async is
  unavailable. Quota is charged only on success.
- **`list_jobs` tool** — `GET /api/v1/jobs`. List recent async jobs. Free.
- **`get_job` tool** — `GET /api/v1/jobs/:id`. Fetch a single async job's status
  and output (for videos: the hosted watch/embed/file URLs). Free.

### Notes

- All changes are additive and backward compatible: existing tool signatures are
  unchanged and only optional parameters and new tools were added.
