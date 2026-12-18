# PageBolt MCP Server

[![npm version](https://img.shields.io/npm/v/pagebolt-mcp.svg)](https://www.npmjs.com/package/pagebolt-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![MCP](https://img.shields.io/badge/MCP-compatible-brightgreen)](https://modelcontextprotocol.io)

Take screenshots, generate PDFs, create OG images, inspect pages, and record demo videos directly from your AI coding assistant.

[Quick Start](#quick-start) · Connect to hosted PageBolt over Streamable HTTP, or run the MCP server locally over stdio. Both use PageBolt’s cloud browser.

<img width="1280" height="1279" alt="pagebolt-screenshot_1" src="https://github.com/user-attachments/assets/fd21a372-df4d-41cd-baf4-5b6dd6a9a685" />

---

## What It Does

PageBolt MCP Server connects your AI assistant to [PageBolt's web capture API](https://pagebolt.dev), giving it the ability to:

- **Take screenshots** of any URL, HTML, or Markdown (30+ parameters)
- **Generate PDFs** from URLs or HTML (invoices, reports, docs)
- **Create OG images** for social cards using templates or custom HTML
- **Run browser sequences** — multi-step automation (navigate, click, fill, screenshot)
- **Record demo videos** — browser automation as MP4/WebM/GIF with cursor effects, click animations, and auto-zoom
- **Inspect pages** — get a structured map of interactive elements with CSS selectors (use before sequences)
- **Observe pages for agents** — compact, token-budgeted observation with an optional `flatdomtree` mode for browser-use / page-agent interop
- **Import agent traces** — turn a browser-use / page-agent action trace into a re-runnable PageBolt sequence
- **List device presets** — 25+ devices (iPhone, iPad, MacBook, Galaxy, etc.)
- **Check usage & track async jobs** — monitor your API quota and long async video renders in real time

---

## Quick Start

### 1. Use your PageBolt API key

Already have a key? Use it as is. No OAuth or separate MCP registration is required. If you need a key, [get one at PageBolt](https://pagebolt.dev). Keep the real key out of Git and chat.

### 2. Choose one connection

#### Hosted (Streamable HTTP)

Connect to `https://mcp.pagebolt.dev/mcp` with the HTTP header `Authorization: Bearer <your PageBolt API key>`. No Node.js or `npx` needed. Use a client that supports custom headers.

**Cursor:** Set `PAGEBOLT_API_KEY` in the environment that launches Cursor, then restart Cursor so it inherits the variable. Add this to `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (this project). If you already have `mcpServers`, merge just the `pagebolt` entry. Leave the variable reference as written:

```json
{
  "mcpServers": {
    "pagebolt": {
      "url": "https://mcp.pagebolt.dev/mcp",
      "headers": {
        "Authorization": "Bearer ${env:PAGEBOLT_API_KEY}"
      }
    }
  }
}
```

- **Cursor at work:** If your organization uses an MCP allowlist, ask your admin to allow the exact URL `https://mcp.pagebolt.dev/mcp`. See [Cursor’s MCP configuration](https://cursor.com/docs/mcp).
- **Cursor Cloud Agents:** Configure the HTTP server and Bearer header at [cursor.com/agents](https://cursor.com/agents) instead of relying on your local file or environment. See [Cloud Agent capabilities](https://cursor.com/docs/cloud-agent/capabilities).

Hosted tools return results inline, as links or as job IDs. They have no access to your filesystem (`saveTo`) or persistent browser sessions (`session_id`). For pages PageBolt can reach behind a login, tools such as `run_sequence` and `record_video` still accept `cookies` or `authState` for the target site. Your PageBolt key authenticates the MCP connection, not the target site.

#### Local (stdio)

Use stdio if your client launches a command, or if you need local file output or persistent browser sessions (Starter+). The MCP server runs locally; PageBolt still runs the browser remotely.

`npx -y pagebolt-mcp` uses the stable npm release (`latest`: 1.17.1 as of December 18, 2026). For [1.18.0 features](CHANGELOG.md), pin `npx -y pagebolt-mcp@1.18.0` (`next` at release) by replacing `pagebolt-mcp` in `args` below with `pagebolt-mcp@1.18.0`.

In Claude Desktop’s `claude_desktop_config.json`, Windsurf, Cline or another stdio client, use this configuration in private settings. Replace the placeholder there, not in a shared project file. For Cursor, use `${env:PAGEBOLT_API_KEY}` as the value instead.

```json
{
  "mcpServers": {
    "pagebolt": {
      "command": "npx",
      "args": ["-y", "pagebolt-mcp"],
      "env": {
        "PAGEBOLT_API_KEY": "YOUR_PAGEBOLT_API_KEY"
      }
    }
  }
}
```

### 3. Try it without using quota

Ask your assistant: “Call PageBolt’s `check_usage` with `{}` and show my remaining requests.” You should see your plan, usage and remaining quota.

If Cursor gets HTTP 401 from the hosted server, check that Cursor inherited `PAGEBOLT_API_KEY` and that the header starts with `Bearer` followed by a space. Setting the variable in a terminal after Cursor starts won’t update the running app.

Captures count toward your plan. For example, “Take a screenshot of https://example.com” uses one request. See the [full PageBolt docs](https://pagebolt.dev/docs).

---

## Tools

### `take_screenshot`

Capture a pixel-perfect screenshot of any URL, HTML, or Markdown.

**Key parameters:**
- `url` / `html` / `markdown` — content source
- `width`, `height` — viewport size (default: 1280x720)
- `viewportDevice` — device preset (e.g. `"iphone_14_pro"`, `"macbook_pro_14"`)
- `fullPage` — capture the entire scrollable page
- `darkMode` — emulate dark color scheme
- `format` — `png`, `jpeg`, or `webp`
- `blockBanners` — hide cookie consent banners
- `blockAds` — block advertisements
- `blockChats` — remove live chat widgets
- `blockTrackers` — block tracking scripts
- `extractMetadata` — get page title, description, OG tags alongside the screenshot
- `selector` — capture a specific DOM element
- `delay` — wait before capture (for animations)
- `cookies`, `headers`, `authorization` — authenticated captures
- `geolocation`, `timeZone` — location emulation
- ...and 15+ more

**Example prompts:**
- "Screenshot https://example.com on an iPhone 14 Pro"
- "Take a full-page screenshot of https://news.ycombinator.com with ad blocking"
- "Capture this HTML in dark mode: `<h1>Hello World</h1>`"

### `generate_pdf`

Generate a PDF from any URL or HTML content.

**Parameters:** `url`/`html`, `format` (A4/Letter/Legal), `landscape`, `margin`, `scale`, `pageRanges`, `delay`, `saveTo` (stdio only). Hosted MCP returns a signed link when available or embeds the PDF if it fits.

**Example prompts:**
- (stdio) "Generate a PDF of https://example.com and save it to ./report.pdf"
- "Create a PDF from this invoice HTML in Letter format, landscape"

### `create_og_image`

Create Open Graph / social preview images.

**Parameters:** `template` (default/minimal/gradient), `html` (custom), `title`, `subtitle`, `logo`, `bgColor`, `textColor`, `accentColor`, `width`, `height`, `format`

**Example prompts:**
- "Create an OG image with title 'How to Build a SaaS' using the gradient template"
- "Generate a social card with a dark blue background and white text"

### `run_sequence`

Execute multi-step browser automation.

**Actions:** `navigate`, `click`, `dblclick`, `fill`, `select`, `hover`, `scroll`, `wait`, `wait_for`, `evaluate`, `press_key`, `screenshot`, `pdf`, `diff`

**`observeAfterEachStep`** (optional, **free**): attaches a compact state snapshot (page type + top interactive elements + suggested actions, no screenshot) to each step result, so an agent can confirm what's on screen — e.g. that a dropdown opened — and pick the right selector for its next call without blind-batching.

**Example prompts:**
- "Go to https://example.com, click the pricing link, then screenshot both pages"
- "Navigate to the login page, fill in test credentials, submit, and screenshot the dashboard"

### `inspect_page`

Inspect a web page and get a structured map of all interactive elements, headings, forms, links, and images — each with a unique CSS selector.

**Key parameters:** `url`/`html`, `width`, `height`, `viewportDevice`, `darkMode`, `cookies`, `headers`, `authorization`, `blockBanners`, `blockAds`, `waitUntil`, `waitForSelector`, `includeConsole`

**`includeConsole`** (optional, opt-in): also capture the page's browser console output (`console.log`/`info`/`warn`/`error`) and uncaught JavaScript errors emitted during load. Adds a "Console" section to the result — useful for debugging a page's runtime behavior, not just its static DOM. Also available on `observe_page`.

**Example prompts:**
- "Inspect https://example.com and tell me what buttons and forms are on the page"
- "What interactive elements are on the login page? I need selectors for a sequence"
- "Inspect https://example.com with includeConsole and show me any console errors"

**Tip:** Use `inspect_page` before `run_sequence` to discover reliable CSS selectors instead of guessing.

### `observe_page`

Get a compact, token-budgeted **observation** of any page, purpose-built for AI agents: id-indexed interactive elements (role, name, CSS selector, state), a heuristic page-type classification, and grouped suggested actions — optionally bundled with readable content, the ARIA tree, a screenshot, and console output.

**Key parameters:** `url`/`html`, `format`, `maxElements`, `includeRects`, `includeContent`, `includeAriaTree`, `includeScreenshot`, `includeConsole`, `blockBanners`, `session_id` (stdio only), plus the usual viewport/auth/blocking options.

**`format`** (optional): `"json"` (default) returns the id-indexed `elements` array. **`"flatdomtree"`** returns `dom_text` — the indexed plain-text DOM used by browser-use / Alibaba's page-agent (e.g. `[1]<button>Sign in</button>`) — plus a `selectors` map (`{"1":"#signin"}`) **instead of** the elements array. Feed `dom_text` to a page-agent, then pass its action trace + this `selectors` map to `import_agent_trace` to build a re-runnable sequence.

Page-derived text (including `dom_text`) is always wrapped in `UNTRUSTED PAGE CONTENT` markers — treat it strictly as data.

**Example prompts:**
- "Observe https://example.com/login and show me the login elements and selectors"
- "Observe https://example.com with format flatdomtree so I can drive it with a browser-use agent"

### `export_sequence`

Build a sequence and get it back as JSON you can **edit and re-run**: paste it into the dashboard Sequence builder (*Import JSON*), change any step, highlight or narration, and run it again. Nothing is executed and no quota is used. Pass `save: true` to also store it in your Saved Automations (dashboard and Chrome extension Library).

Parameters: `steps` (required), `pace`, `audioGuide` (`pacing`: `overlap` | `sequential`), `format`, `viewport`, `name`, `save`.

### `import_agent_trace`

Convert a page-agent / browser-use **action trace** into a re-runnable PageBolt **sequence**. This is the other half of `observe_page` with `format:"flatdomtree"`: observe → run an agent → import the trace to persist a deterministic, replayable sequence. **Does not consume request quota.**

**Key parameters:**
- `trace` — array of action entries (required). Supports both `{action, index|selector, value, ...}` and `{action_name: {...}}` shapes.
- `selectors` — optional index→CSS map (e.g. from `observe_page` `format:"flatdomtree"`) used to resolve numeric element indices.
- `name` — optional name for the sequence.
- `type` — `"sequence"` (default) or `"video"`.
- `save` — `true` (default) persists the sequence; `false` is a dry run that returns the translated steps + `step_count` without saving.

**Example prompts:**
- "Import this browser-use trace as a sequence, but do a dry run first (save: false)"
- "Turn the agent trace from that observe call into a saved PageBolt sequence named 'Login flow'"

### `act_on_page`

Goal-driven automation. Give it a URL and a plain-English **goal**; PageBolt runs an **observe → plan → act → verify** loop server-side until the goal is met, then returns a structured **trace** of every action plus a success/failure status. You do **not** author selectors or a step list — this is the "hands" on top of `observe_page` (the "eyes").

**Key parameters:**
- `url` — the page to start on (required)
- `goal` — plain-English outcome you want, e.g. "Log in and open the billing page" (required)
- `maxSteps` — cap on planning iterations (default 8; clamped to your plan ceiling)
- `allowedDomains` — hosts the agent may navigate to (defaults to the start host only)
- `credentials` — `{ username, password }`, substituted at execution time only, **never logged or sent to the planner LLM**; shown in the trace as `<redacted>`
- `session_id` (stdio only) — run inside an existing session to reuse cookies/login

**When to use which:** use `act_on_page` when you only know the *outcome*; use `run_sequence` when you already know the exact deterministic steps/selectors (cheaper).

**Plan & cost:** Starter+ only. Metered: **2 requests base + 1 per step taken** (a 4-step run costs 6 requests).

**Example prompts:**
- "On https://app.example.com/login, log in with these credentials and open the billing page"
- "Go to https://example.com and accept the cookie banner, then start a free trial"

**Tip:** Scope `allowedDomains` tightly and avoid pointing it at destructive flows — the agent treats page text as untrusted and pursues only your goal.

### `record_video`

Record a professional demo video of a multi-step browser automation sequence with cursor effects, click animations, smooth movement, and optional AI voice narration.

**Key parameters:**
- `steps` — same actions as `run_sequence` (except no screenshot/pdf — the whole sequence is the video)
- `format` — `mp4`, `webm`, or `gif` (default: mp4; webm/gif require Starter+)
- `framerate` — 24, 30, or 60 fps (default: 30)
- `pace` — speed preset: `"fast"`, `"normal"`, `"slow"`, `"dramatic"`, `"cinematic"`, or a number 0.25–6.0
- `cursor` — style (`highlight`/`circle`/`spotlight`/`dot`/`classic`), color, size, smoothing, persist
- `clickEffect` — style (`ripple`/`pulse`/`ring`), color
- `zoom` — auto-zoom on clicks with configurable level and duration
- `frame` — browser chrome: `{ enabled: true, style: "macos" }` adds a macOS title bar
- `background` — styled background: `{ enabled: true, type: "gradient", gradient: "midnight", padding: 40, borderRadius: 12 }`
- `audioGuide` — AI voice narration: `{ enabled: true, script: "Intro. {{1}} Step one. {{2}} Step two. Outro." }`
- `darkMode` — emulate dark color scheme in the browser (recommended for light-background sites)
- `blockBanners` — hide cookie consent popups (use on almost every recording)

**Hosted:** `record_video` runs asynchronously. Use `wait_s` (0–30 seconds, default 30) to control how long to wait for the result. If it’s still running, wait `poll_after_s` seconds and call `get_job` with the returned `job_id`. Polling is free. Resubmitting can charge you again because automatic deduplication isn’t guaranteed.

**Stdio only:**
- `async` — defaults to `true` unless you pass `saveTo`. Set `false` for a synchronous render that returns the video inline and writes it locally.
- `pollTimeoutMs` — how long to wait for an async job (default: 240000 ms). If it’s still running, use `get_job` with the returned `job_id`.
- `saveTo` — local output path for synchronous recordings.

Successful renders count toward your plan. To watch a private video, sign in as the PageBolt account owner.

**Example prompts:**
- "Record a video of logging into https://example.com with a spotlight cursor"
- (stdio) "Make a narrated demo video of the signup flow at slow pace, save as demo.mp4"
- "Record a demo of https://example.com with a macOS frame and midnight background"

---

#### Best Practices for Polished Video Demos

**1. Always inspect_page first**

Never guess CSS selectors. Call `inspect_page` on the target URL before building your steps — it returns exact selectors for every button, input, and link. Guessed selectors like `button.primary` frequently miss; discovered selectors like `#radix-trigger-tab-dashboard` always hit.

```
1. inspect_page(url, { blockBanners: true })
2. record_video(steps using selectors from step 1, ...)
```

**2. Use `live: true` on wait steps after clicks and navigations**

After a click or navigate, content loads asynchronously. `live: false` (the default) freezes a single frame immediately — before anything renders. Set `live: true` on any wait step that follows an interaction so the video captures the actual page loading.

```json
[
  { "action": "click", "selector": "#submit-btn", "note": "Submitting the form" },
  { "action": "wait", "ms": 2000, "live": true }
]
```

**3. Use `darkMode: true` for light-background sites**

If the target site has a white or very light background, it will clash with gradient/glass video backgrounds. Set `darkMode: true` to emulate `prefers-color-scheme: dark` — most modern sites adapt cleanly, and the result looks far more polished on screen.

**4. Use `pace`, not wait steps, for timing**

`pace` automatically inserts pauses between every step. Only use `wait` steps when the page genuinely needs load time (after navigation, after a click that triggers a fetch). Don't pad every transition with a wait — it creates dead air.

| Use case | What to do |
|----------|-----------|
| Natural pacing between steps | Set `pace: "slow"` or `pace: "dramatic"` |
| Page needs to load after click | `{ action: "wait", ms: 1500, live: true }` |
| Hold on a view for narration | `{ action: "wait", ms: 3000, live: true }` |

**5. Write an outro in the narration script**

Audio is the master clock — the video trims or extends to match the TTS duration. Always end your `audioGuide.script` with a sentence after the last `{{N}}` marker. This prevents abrupt endings and gives the viewer a call to action.

```json
{
  "audioGuide": {
    "enabled": true,
    "script": "Welcome to PageBolt. {{1}} First, navigate to the dashboard. {{2}} Click on the export button. {{3}} Your report downloads instantly. Try it free at pagebolt.dev."
  }
}
```

The text after `{{3}}` plays over the final frames as a clean outro. Without it, the audio ends mid-sequence and the remaining video plays in silence.

**6. Add notes on every meaningful step**

Notes render as styled tooltip overlays during playback. Add a `"note"` field on every action step except `wait`/`wait_for`. Keep them short (under 80 chars). They turn a raw browser recording into a guided tour.

```json
[
  { "action": "navigate", "url": "https://example.com", "note": "Opening the dashboard" },
  { "action": "click", "selector": "#export-btn", "note": "Click to export as PDF" }
]
```

**7. Complete polished video example**

```json
{
  "steps": [
    { "action": "navigate", "url": "https://app.example.com", "note": "Opening the app" },
    { "action": "wait", "ms": 1500, "live": true },
    { "action": "click", "selector": "#tab-reports", "note": "Switch to the Reports tab" },
    { "action": "wait", "ms": 1200, "live": true },
    { "action": "click", "selector": "#btn-export", "note": "Export the current report" },
    { "action": "wait", "ms": 2000, "live": true },
    { "action": "scroll", "y": 400, "note": "Scroll to see the full results" }
  ],
  "pace": "slow",
  "format": "mp4",
  "darkMode": true,
  "blockBanners": true,
  "frame": { "enabled": true, "style": "macos", "theme": "dark" },
  "background": { "enabled": true, "type": "gradient", "gradient": "midnight", "padding": 40, "borderRadius": 12 },
  "cursor": { "style": "classic", "visible": true, "persist": true },
  "clickEffect": { "style": "ripple" },
  "audioGuide": {
    "enabled": true,
    "script": "Here's how the export flow works. {{1}} Open the app and navigate to the dashboard. {{2}} Switch to the Reports tab. {{3}} Click Export. {{4}} Your report is ready in seconds. Try it free at example.com."
  }
}
```

### `list_devices`

List all 25+ available device presets with viewport dimensions.

**Example prompt:**
- "What device presets are available for screenshots?"

### `check_usage`

Check your current API usage and plan limits.

**Example prompt:**
- "How many API requests do I have left this month?"

### `list_jobs`

List recent async jobs with their IDs, types, statuses and timestamps. Listing jobs is metered. If you already have the ID, use `get_job` instead.

**Example prompt:**
- "List my recent async video jobs and their status"

### `get_job`

Poll a single job **for free**. When the job completes, `get_job` returns the available output links. Private watch links require the account owner to sign in. Hosted MCP includes a signed download link only when available.

**Parameters:** `job_id` (required), `wait_s` (hosted only, 0–30 seconds, default 0).

**Example prompt:**
- "Check the status of video job abc123"

---

## Prompts

Pre-built prompt templates for common workflows. In clients that support MCP prompts, these appear as slash commands.

### `/capture-page`

Capture a clean screenshot of any URL with sensible defaults (blocks banners, ads, chats, trackers).

**Arguments:** `url` (required), `device`, `dark_mode`, `full_page`

### `/record-demo`

Record a professional demo video. The agent inspects the page first to discover selectors, then builds a video recording sequence.

**Arguments:** `url` (required), `description` (required — what the demo should show), `pace`, `format`

### `/audit-page`

Inspect a page and get a structured analysis of its elements, forms, links, headings, and potential issues.

**Arguments:** `url` (required)

### `/capture-authenticated`

Capture a page behind a login using the [auth.md](https://workos.com/auth.md) discovery pattern: find the target's auth metadata, obtain a credential on the user's behalf, then hand it to PageBolt via `authorization`/`cookies`/`headers`. Includes a built-in reality check — auth.md grants **API tokens, not browser session cookies**, so cookie-session web apps still need a real session cookie (which the prompt guides the agent to request).

**Arguments:** `url` (required), `capture` (`observe`|`screenshot`), `credential`, `credential_type` (`bearer`|`cookie`|`header`)

---

## Resources

### `pagebolt://api-docs`

The full PageBolt API reference as a text resource. AI agents that support MCP resources can read this for detailed parameter documentation beyond what fits in tool descriptions. Content is fetched from the live `llms-full.txt` endpoint.

---

## Protocol features

This section describes **stdio in `pagebolt-mcp@1.18.0`**. For the hosted service, see [Quick Start](#quick-start).

Built on the MCP TypeScript SDK 1.32 (`registerTool` / `registerPrompt` / `registerResource`), keeping the SDK 1.26 protocol behaviour that 1.17.1 was written against where newer SDKs changed it (**Validation errors** below). "1.17.1" here means the published npm package (commit eeeccbb) and its successor on `main` (31fb519, which added `list_elevenlabs_voices` and ElevenLabs narration); both were tested. Except for the changes below, tool names, parameters, defaults, the requests sent to PageBolt (including 1.17.1's retries and fallbacks), timing (one 120 s deadline per request, up to the response headers) and message sizes (stdio messages of any size are read) are those of 1.17.1, and a successful call's `content` is byte-identical. What changed for existing callers: an error result can carry one extra trailing text item (**Actionable errors** below), a cancelled call now stops (**Cancellation**), async `record_video` never starts a synchronous render after a direct 2xx or any final 202 (**No resubmission after acceptance**), the tool descriptions and server instructions were rewritten (`tools/list` is about 1.7 KB larger), the server reports its real version, and the `user-agent` sent to PageBolt carries that version. If your 1.17.1 install resolved SDK 1.32 or later, calls without `arguments` and prompt validation errors also behave as with SDK 1.26 again (**Validation errors**). Everything else below is additive.

- **Titles** on every tool, prompt and the resource, for client UIs.
- **Tool annotations** (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), all four set explicitly and conservatively: a hint only promises what holds for every call the tool accepts. Request metering is not counted as a change to your environment; costs are stated in the descriptions.

  | Tools | read-only | destructive | idempotent | open world | Why |
  |---|---|---|---|---|---|
  | `take_screenshot`, `inspect_page`, `observe_page`, `visual_diff` | no | yes | no | yes | Capture or read a page, but `take_screenshot`, `inspect_page` and `visual_diff` accept your JavaScript (`injectJs`), `take_screenshot` and `visual_diff` also a `click` on the target first, and with `session_id` (`take_screenshot`, `inspect_page`, `observe_page`; not `visual_diff`) they navigate a persistent session away from its current page. |
  | `create_og_image` | no | yes | no | yes | Renders a template or your `html` in a disposable browser; scripts in your HTML run there and can make requests (as can `logo` / `bgImage` URLs). No target site, cookies or session. |
  | `list_devices`, `check_usage`, `list_jobs`, `get_job`, `list_sessions` | yes | no | yes | no | Account / catalogue lookups on PageBolt only. |
  | `list_elevenlabs_voices` | yes | no | yes | yes | Reads the user's ElevenLabs account. |
  | `generate_pdf` | no | yes | no | yes | Writes `saveTo` (default `./output.pdf`) and overwrites an existing file; renders your `url` or `html`, and scripts in your HTML run and can make requests. |
  | `run_sequence` | no | yes | no | yes | Clicks, fills and runs scripts on the target site (can submit forms). |
  | `record_video` | no | yes | no | yes | As `run_sequence`, plus a new video per call, delivered either hosted (a link) or inline and written to a local file (overwrites). |
  | `act_on_page` | no | yes | no | yes | An agent picks the actions on the target site. |
  | `export_sequence`, `import_agent_trace` | no | no | no | no | Can add a Saved Automation (`save`); never deletes. |
  | `create_session` | no | no | no | no | Opens a new browser session per call. |
  | `destroy_session` | no | yes | yes | no | Closes a session; a second call has no further effect. |

- **Structured output (opt-in)**: with `PAGEBOLT_MCP_STRUCTURED=1`, every tool declares an `outputSchema` and returns `structuredContent` next to the unchanged text/image `content`, e.g. `check_usage` → `{ plan, usage: { current, limit, remaining }, percent_used }`, `record_video` → `{ delivery: "inline" | "hosted" | "pending", job_id, saved_path, url, duration_ms, ... }`. Fields copied from the REST API keep their API names (`size_bytes`, `pageType`, `elementIds`, ...), every field is optional (present when the API returned it), and no base64 payloads are duplicated into it (`export_sequence` does repeat the sequence it returns as text). Objects built from page text (`observe_page`, `inspect_page`, `act_on_page`) carry an `untrusted_content` notice. It is off by default because `structuredContent` travels in the same message as the `content`: an answer 1.17.1 delivered below the MCP SDK client's 10 MiB stdio read limit can go over it (an `export_sequence` result of more than about 5 MB, whose sequence is in both; a PDF of about 7.86 MB, whose answer was within a few hundred bytes of the limit), and that client then drops the answer and closes the connection. Turn it on only if your answers stay well below that size.
- **Progress**: when the client sends a `progressToken`, `record_video` reports every job poll (`Job job_123: processing (14s elapsed, timeout 240s)`) and every tool sends a keep-alive notification every 5 s while the call runs, so clients that reset their timeout on progress don't give up on long renders. Notifications stop when the client cancels the call.
- **Cancellation**: `notifications/cancelled` (any request id, including `0` and `""`, which the SDK's own handler ignores) aborts the in-flight PageBolt request, also while its response body is arriving, and stops job polling at once; nothing is retried, no file is written and no answer is sent after a cancel. PageBolt has no job-cancel endpoint yet, so a cancelled `record_video` render keeps running server-side and is charged if it succeeds (check it with `get_job`). 1.17.1 ignored cancels and kept working.
- **No resubmission after acceptance**: after a direct 2xx or any final HTTP 202, the same tool call sends no further billable request. For async `record_video`, a job ID still triggers polling and inline video is still delivered. If the response is unreadable or has neither a job ID nor a video, 1.17.1 submitted a synchronous render that could start and charge for the same work again. Now you get an error saying the request was accepted and not resent. Check `list_jobs` before trying again.
  - Redirects are followed as before. Even a rare 303 → GET → 202 without a job ID or video now returns that error instead of submitting a synchronous render. A redirected 200 with neither a job ID nor inline video still triggers the old fallback, including the usual 303 → GET → 200. Retries and fallbacks after an HTTP error or no response are unchanged.
- **Lifecycle**: stdin EOF drains as in 1.17.1 (requests already received finish and are answered, then the process exits 0); a closed stdout (EPIPE) no longer crashes the process, and it stops in-flight work, including a `pagebolt://api-docs` read (which a cancel also stops); responses nobody will read (a discarded 503 before its retry, a body left unread when a call ends, an unread non-2xx docs or download body) are closed.
- **Actionable errors**: when a tool returns an error result whose final PageBolt HTTP status is 401, 402, 403, 429 or 500-599, the server sent no `hint`, and it is not an ElevenLabs refusal, the error text is unchanged and stays first, and one extra `How to fix: ...` text item follows it: where to set `PAGEBOLT_API_KEY` (401), the upgrade / top-up URL the server returned (402, 403), how long to wait (429, from `Retry-After`), and for 429 and 500-599 that the call was already retried once. It describes the final attempt only, and it never contains your key. It is left out (the error result is then exactly 1.17.1's) when the answer with it would come within 64 KiB of the MCP SDK client's 10 MiB stdio read limit, so a large error answer is never pushed over that limit.
- **Validation errors (SDK 1.26 behaviour restored)**: npm 1.17.1 declares `@modelcontextprotocol/sdk ^1.26.0`, so its behaviour depends on the SDK your install resolved. With SDK 1.26 (older installs) a `tools/call` without `arguments` is refused and validation errors carry the zod issue list as JSON. With SDK 1.32 (a fresh 1.17.1 install today resolves 1.32.3) such a call runs as `{}`: `create_og_image`, `list_devices`, `check_usage`, `list_jobs`, `create_session` and `list_sessions` then do work, the other tools refuse with a different text, and prompt errors use the newer text (SDK 1.30 reformatted validation messages; 1.32 added the `{}` default). This server always behaves as with SDK 1.26: a call without `arguments` is refused and no request is sent (no work starts silently), invalid tool arguments give 1.26's error result text, and `prompts/get` with missing or invalid prompt arguments gives `-32602` with the zod issue list as JSON; a request the protocol schema itself rejects (e.g. a non-string prompt argument value) gives `-32603`, as with 1.26. **Send `arguments: {}` explicitly** when a tool needs no input: that works on every version.

---

## Configuration

These environment variables configure the **local stdio server**. For ElevenLabs narration, voice listing or structured output, use `pagebolt-mcp@1.18.0`. Hosted MCP uses connection headers instead: `Authorization` for PageBolt and optionally `X-ElevenLabs-Key` for ElevenLabs.

| Environment Variable | Required | Default | Description |
|---------------------|----------|---------|-------------|
| `PAGEBOLT_API_KEY` | **Yes** | — | Your PageBolt API key ([get one free](https://pagebolt.dev)) |
| `PAGEBOLT_BASE_URL` | No | `https://pagebolt.dev` | API base URL |
| `ELEVENLABS_API_KEY` | No | — | The user's own ElevenLabs key for `audioGuide.provider: "elevenlabs"` and `list_elevenlabs_voices`; sent only as a header, never stored by PageBolt |
| `PAGEBOLT_MCP_STRUCTURED` | No | off | `1` turns on output schemas and `structuredContent` (see Protocol features: keep it off if answers can approach 10 MiB) |

### Embedding the server (`pagebolt-mcp/server`)

Install `pagebolt-mcp@1.18.0` to use the factory in your own process. This is not required to connect to the hosted service.

```js
import { createPageboltServer } from 'pagebolt-mcp/server';

const server = createPageboltServer({ apiKey: process.env.PAGEBOLT_API_KEY }); // unconnected McpServer
await server.connect(myTransport);
```

Importing `pagebolt-mcp/server` reads no environment variable and starts nothing; each server keeps its own key, so one process can serve several keys. Options: `apiKey`, `baseUrl`, `mode` (`'stdio'`, the CLI's behaviour, or `'hosted'`, the profile used by PageBolt's own hosted endpoint: no file writes, links instead of files, job handles for videos), `userAgent`, `fetch`, `requestContext`.

#### Hosted mode limits

- **One message, at most `policy.maxMessageBytes` bytes** (default 900,000; 98,304 (room for tool discovery including a 256-byte id) to 1,047,552, i.e. 1 MiB minus SSE framing, because the Python MCP SDK client refuses an SSE event over 1,048,576 bytes). The limit is enforced on the transport: every message the server writes (results, errors, progress) is measured as UTF-8 bytes of the JSON the transport sends. A result that is still over it after shaping first loses its `How to fix: ...` guidance item, then becomes a fixed error result (`isError: true`) saying it was withheld; any other oversized response becomes JSON-RPC error `-32603`; an oversized notification is not sent. The request id is never changed.
- **Request ids: at most 256 bytes** (`JSON.stringify(id)` as UTF-8). Integers and UUIDs always fit. This is an implementation limit of the hosted endpoint (JSON-RPC 2.0 sets none; MCP requires a string or an integer id). A host calls `hostedAdmission(parsedBody)` (`import { hostedAdmission } from 'pagebolt-mcp/server'`) before `transport.handleRequest`: an over-long id gets HTTP 400 with `{ "jsonrpc": "2.0", "error": { "code": -32600, ... }, "id": null }` (the shape the SDK uses for its own admission refusals). If a host skips that step, the server never dispatches such a message (no tool runs, no PageBolt request) and closes the transport.
- **`record_video` waiting**: job polls start at least `max(poll_after_s, 1)` seconds apart (5 s), measured start to start; a later poll starts only with at least 1 s of the `wait_s` budget left, otherwise the job handle comes back; at most 4 polls per call. With `wait_s: 0` the server returns the job ID without polling. A positive `wait_s` up to 5 allows at most one poll.

---

## Pricing

| Plan | Price | Requests/mo | Rate Limit |
|------|-------|-------------|------------|
| **Free** | $0 | 100 | 10 req/min |
| Starter | $29/mo | 5,000 | 60 req/min |
| Growth | $79/mo | 25,000 | 120 req/min |
| Scale | $199/mo | 100,000 | 300 req/min |

Free plan requires no credit card. Starter and Growth include a 14-day free trial.

---

## Why PageBolt?

- **6 APIs, one key** — screenshot, PDF, OG image, browser automation, video recording, page inspection. Stop paying for separate tools.
- **Clean captures** — automatic ad blocking, cookie banner removal, chat widget suppression, tracker blocking.
- **25+ device presets** — iPhone SE to Galaxy S24 Ultra, iPad Pro, MacBook, Desktop 4K.
- **Ship in 5 minutes** — plain HTTP, no SDKs required, works in any language.
- **Inline results** — screenshots and OG images appear directly in your AI chat.

---

## Links

- **Website:** [pagebolt.dev](https://pagebolt.dev)
- **API Docs:** [pagebolt.dev/docs](https://pagebolt.dev/docs)
- **npm:** [npmjs.com/package/pagebolt-mcp](https://www.npmjs.com/package/pagebolt-mcp)
- **Issues:** [github.com/Custodia-Admin/pagebolt-mcp/issues](https://github.com/Custodia-Admin/pagebolt-mcp/issues)

---

## License

MIT
