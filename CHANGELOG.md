# Changelog

All notable changes to the PageBolt MCP server are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Every tool name, parameter, default and `content` result is unchanged for existing callers (golden test against 1.17.1 output); all of the below is additive.

The exception is the **Security** section: those fixes change some result text and refuse some inputs, as listed there (each changed golden scenario is recorded with its reason in `test/fixtures/golden-security-changes.json`).

### Security

Fixes from the 2026-12-17 audit of the MCP package:

- **`saveTo` confinement** (MCP-DIST-1): files are written only inside the working directory after resolving symlinks, never through a symlink or hard link (`O_NOFOLLOW`, exclusive create), never into a dot-path (`.git`, `.ssh`, `.bashrc`...), Windows device names (`CON`, `NUL.pdf`) or `:` names, and only with the tool's extension (`.pdf`; `.mp4`/`.webm`/`.gif`). An existing file is replaced only if this server wrote it, it is a previous render of the same type (or empty), or `PAGEBOLT_MCP_ALLOW_OVERWRITE=1` is set. A refused path is reported as before ("not saved to disk"; the data is still embedded). Writing a fresh file is unchanged.
- **Untrusted-content framing** (MCP-DIST-3): the BEGIN/END UNTRUSTED PAGE CONTENT markers carry a random tag per call, so page text cannot close the block early; marker look-alikes are neutralised. Screenshot metadata, `run_sequence` step errors and state trace, job errors (`record_video`, `get_job`, `list_jobs`), redirected `visual_diff` URLs and `import_agent_trace` steps are now framed too, and API error text is kept on one line. These results' text changes accordingly.
- **Credentials only to the API origin** (MCP-DIST-2): redirects are followed only within the `PAGEBOLT_BASE_URL` origin (the API key and `X-ElevenLabs-Key` are never re-sent to another host); `record_video` downloads `file_url` only from that origin; `PAGEBOLT_BASE_URL` must be `https://` (`http://` only for localhost / 127.0.0.1 / [::1]).
- **Size limits** (MCP-DIST-4): request bodies over the API's own limits (2 MB; 5 MB for `create_og_image`) and `injectJs` / `injectCss` over 50,000 characters are refused before sending; responses are read with a cap (`PAGEBOLT_MCP_MAX_RESPONSE_MB`, default 150) instead of being buffered whole; non-base64 `data` is never written to disk.
- **No silent re-send of billed calls** (MCP-DIST-5): a POST is retried only when the connection was never made, or on 429/503 with `Retry-After`; never after a timeout, a dropped connection or another error status. GET keeps one retry on network errors, 429 and 5xx. `record_video` falls back from async to sync only after a 4xx refusal, not after a 5xx or network error.
- New environment variables: `PAGEBOLT_MCP_ALLOW_OVERWRITE` (default off), `PAGEBOLT_MCP_MAX_RESPONSE_MB` (default 150).

### Added

- **MCP SDK 1.32** (`registerTool` / `registerPrompt` / `registerResource`): human **titles** on every tool, prompt and the API-docs resource; `title` and `websiteUrl` in the server info.
- **Tool annotations** on all 19 tools (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`); rationale table in the README.
- **Structured output**: an `outputSchema` and `structuredContent` on every tool, alongside the unchanged text/image content. `PAGEBOLT_MCP_STRUCTURED=0` turns it off.
- **Progress notifications** for clients that send a `progressToken`: per-poll progress for `record_video` jobs, and a keep-alive every 5 s for any tool waiting on PageBolt.
- **Cancellation**: a cancelled call aborts its PageBolt request and stops polling immediately (a cancelled video render still finishes server-side; there is no job-cancel endpoint yet).
- **Fix-it guidance on API errors**: HTTP 401/402/403/429/5xx error results get one extra `How to fix: ...` text item (key setup, upgrade/top-up link, Retry-After). The original error text is unchanged and stays first.

### Changed

- Server instructions are about 64% shorter (13.8k → 5.0k characters): duplicated tables and parameter lists were removed; the cross-tool guidance stayed. Several tool descriptions were tightened.
- The server reports its real version (from `package.json`) in `initialize` and in its `user-agent` (previously hardcoded `1.16.0` / `1.16.1`).

### Internal

- Tests: golden compatibility fixtures recorded on 1.17.1, input-schema compatibility, structured-output validation (AJV), progress/cancellation, error guidance, release-metadata agreement, schema lint, and a facts check on the shortened descriptions.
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
