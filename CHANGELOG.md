# Changelog

All notable changes to the PageBolt MCP server are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.17.2]

### Fixed

- **`act_on_page` sends at most one request per call.** Before, it was sent again after a 4xx or 5xx answer, a broken connection, a 307 or 308 redirect or HTTP 421. Each extra request could start and charge a second run. Redirects are now refused. Other tools are unchanged.
- **`act_on_page` errors** show the API's own message, then always the same sentence: do not call again automatically, check the target and your usage, then ask the user. The server does not judge by itself whether a run was charged.
- **`act_on_page` answers without a status and a number of steps** are errors. Before, the text said `Status: undefined`.
- **`act_on_page` results** are described as what they are: a summary, not a trace. The usage line no longer says `undefined planner calls` or `null remaining`.
- **`act_on_page` price and limits**: 1 request per planning turn plus successful tools (pay as you go: $0.20 per call), a verified email, and at most 110 seconds. The earlier text gave the wrong price and said Starter+.
- **`check_usage` on pay as you go** shows the request count. Before, it failed because there is no monthly limit.
- The server reports its real version when a client connects, and to the API.

### Removed

- **`allowedDomains`, `credentials` and `session_id` from `act_on_page`.** The API refuses them. A call that still sends one gets an error, and no request is sent.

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
