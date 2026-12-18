// Golden scenarios: every existing test scenario (test/tools.test.mjs,
// test/elevenlabs.test.mjs) plus one or more calls for every tool, prompt and
// resource. scripts/record-golden.mjs ran these against the BASE commit
// (31fb519, SDK 1.26.0) and wrote test/fixtures/golden-content.json;
// test/golden.test.mjs replays them against the working tree and requires the
// `content` arrays to be byte-identical (see that file for the one allowed,
// additive exception on HTTP-error results).
//
// Side-effect free: exports only (node --test also executes this file).

import { jsonResponse, bytesResponse } from './harness.mjs';

const EL_KEY = 'sk_' + 'a1b2c3d4'.repeat(6);
const NAV = [{ action: 'navigate', url: 'https://example.com' }];
const VIDEO_OK = { format: 'mp4', data: Buffer.from('mp4').toString('base64'), size_bytes: 3, duration_ms: 1000, steps_completed: 1, total_steps: 1 };
const AUTH_COOKIE = { name: 'sid', value: 'abc123', domain: '.app.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: 1990000000 };
const AUTH_STATE = { cookies: [AUTH_COOKIE], localStorage: [{ origin: 'https://app.example.com', items: [{ name: 'token', value: 't0k' }] }] };
const PNG = Buffer.from('PNGDATA').toString('base64');
const PDF = Buffer.from('%PDF-1.4 fake').toString('base64');

const jobDone = (id, output) => jsonResponse({ id, type: 'video', status: 'completed', created_at: 't0', completed_at: 't1', output });

export const SCENARIOS = [
  // ── from test/tools.test.mjs ──────────────────────────────────────────
  {
    name: 'observe_page flatdomtree',
    calls: [{ tool: 'observe_page', args: { url: 'https://example.com/login', format: 'flatdomtree' } }],
    handler: () => jsonResponse({ url: 'https://example.com/login', title: 'Sign in', pageType: 'login', dom_text: '[1]<button>Sign in</button>\n[2]<input>Email</input>', selectors: { 1: '#signin', 2: '#email' }, duration_ms: 120 }),
  },
  {
    name: 'observe_page default json',
    calls: [{ tool: 'observe_page', args: { url: 'https://example.com' } }],
    handler: () => jsonResponse({ url: 'https://example.com', title: 'Example', pageType: 'generic', elements: [{ id: 'e1', role: 'button', name: 'Go', selector: '#go' }], stats: { elementCount: 1, estimatedTokens: 42 }, duration_ms: 90 }),
  },
  {
    name: 'import_agent_trace dry run',
    calls: [{ tool: 'import_agent_trace', args: { trace: [{ action: 'navigate', url: 'https://example.com' }, { action: 'click', index: 1 }], selectors: { 1: '#signin' }, save: false } }],
    handler: () => jsonResponse({ steps: [{ action: 'navigate', url: 'https://example.com' }, { action: 'click', selector: '#signin' }], step_count: 2, saved: false }),
  },
  {
    name: 'import_agent_trace saved',
    calls: [{ tool: 'import_agent_trace', args: { trace: [{ navigate: { url: 'https://example.com' } }, { click: { index: 1 } }], name: 'Login flow' } }],
    handler: () => jsonResponse({ id: 'seq_abc123', name: 'Login flow', type: 'sequence', step_count: 2, steps: [{ action: 'navigate' }, { action: 'click' }] }),
  },
  {
    name: 'list_jobs',
    calls: [{ tool: 'list_jobs', args: {} }],
    handler: () => jsonResponse({ jobs: [
      { id: 'job_1', type: 'video', status: 'completed', created_at: 't0', completed_at: 't1', output: { url: 'https://pagebolt.dev/v/job_1' } },
      { id: 'job_2', type: 'video', status: 'failed', error: 'boom' },
    ] }),
  },
  {
    name: 'get_job completed',
    calls: [{ tool: 'get_job', args: { job_id: 'job_1' } }],
    handler: () => jobDone('job_1', { format: 'mp4', size_bytes: 2048, duration_ms: 12000, frames: 360, steps_completed: 3, total_steps: 3, url: 'https://pagebolt.dev/v/job_1', embed_url: 'https://pagebolt.dev/embed/v/job_1', file_url: 'https://pagebolt.dev/v/job_1/file', visibility: 'private', expires_at: '2026-07-10 12:00:00' }),
  },
  {
    name: 'record_video async + saveTo downloads and embeds',
    calls: [{ tool: 'record_video', args: { steps: NAV, async: true, saveTo: 'rec.mp4' } }],
    handler: ({ url, method }) => {
      if (url.endsWith('/api/v1/video') && method === 'POST') return jsonResponse({ job_id: 'job_9', status: 'queued', status_url: '/api/v1/jobs/job_9', queue_position: 1, estimated_wait_ms: 5000 }, { status: 202 });
      if (url.endsWith('/api/v1/jobs/job_9')) return jobDone('job_9', { format: 'mp4', content_type: 'video/mp4', size_bytes: 13, duration_ms: 30000, frames: 900, steps_completed: 4, total_steps: 4, id: 'job_9', url: 'https://pagebolt.dev/v/job_9', embed_url: 'https://pagebolt.dev/embed/v/job_9', file_url: 'https://pagebolt.dev/v/job_9/file', visibility: 'private', expires_at: '2026-07-10 12:00:00' });
      if (url.endsWith('/v/job_9/file')) return bytesResponse(Buffer.from('FAKE-MP4-DATA'));
      throw new Error(`unexpected ${method} ${url}`);
    },
  },
  {
    name: 'record_video async:false sync inline',
    calls: [{ tool: 'record_video', args: { steps: NAV, async: false, saveTo: '../outside.mp4' } }],
    handler: () => jsonResponse({ data: Buffer.from('SYNC-VIDEO').toString('base64'), format: 'mp4', size_bytes: 10, duration_ms: 4000, frames: 120, steps_completed: 1, total_steps: 1, usage: { video_cost: 3, remaining: 100 } }),
  },
  {
    name: 'record_video falls back to sync when enqueue fails',
    calls: [{ tool: 'record_video', args: { steps: NAV, async: true, saveTo: 'fallback.mp4' } }],
    handler: ({ body }) => (body.async === true
      ? jsonResponse({ error: 'async rendering not available on your plan' }, { status: 400 })
      : jsonResponse({ data: Buffer.from('FALLBACK-VIDEO').toString('base64'), format: 'mp4', size_bytes: 10, duration_ms: 4000, usage: { video_cost: 3, remaining: 99 } })),
  },
  {
    name: 'record_video default async hosted (no saveTo)',
    calls: [{ tool: 'record_video', args: { steps: NAV } }],
    handler: ({ url, method }) => {
      if (url.endsWith('/api/v1/video') && method === 'POST') return jsonResponse({ job_id: 'job_x', status: 'queued', status_url: '/api/v1/jobs/job_x' }, { status: 202 });
      if (url.endsWith('/api/v1/jobs/job_x')) return jobDone('job_x', { format: 'mp4', duration_ms: 20000, url: 'https://pagebolt.dev/v/job_x', file_url: 'https://pagebolt.dev/v/job_x/file', visibility: 'private' });
      throw new Error(`unexpected ${method} ${url}`);
    },
  },
  {
    name: 'observe_page 504 surfaces code and hint',
    calls: [{ tool: 'observe_page', args: { url: 'https://example.gov' } }],
    handler: () => jsonResponse({ error: 'Could not connect to the target site (https://example.gov). The server did not respond.', code: 'target_connection_timeout', hint: 'Confirm the site loads in a normal browser from a public network.' }, { status: 504 }),
  },
  {
    name: 'record_video saveTo defaults to sync',
    calls: [{ tool: 'record_video', args: { steps: NAV, saveTo: 'saved.mp4' } }],
    handler: () => jsonResponse({ data: Buffer.from('SAVED-VIDEO').toString('base64'), format: 'mp4', size_bytes: 11, duration_ms: 4000, usage: { video_cost: 3, remaining: 50 } }),
  },
  {
    name: 'record_video cookies + authState',
    calls: [{ tool: 'record_video', args: { steps: [{ action: 'navigate', url: 'https://app.example.com/dash' }], async: false, saveTo: 'auth.mp4', cookies: [AUTH_COOKIE, 'plain=1'], authState: AUTH_STATE } }],
    handler: () => jsonResponse({ data: Buffer.from('v').toString('base64'), format: 'mp4', duration_ms: 1000, steps_completed: 1, total_steps: 1 }),
  },
  {
    name: 'run_sequence cookies + authState (minimal response)',
    calls: [{ tool: 'run_sequence', args: { steps: [{ action: 'navigate', url: 'https://app.example.com/' }, { action: 'screenshot', name: 's' }], cookies: [AUTH_COOKIE], authState: AUTH_STATE } }],
    handler: () => jsonResponse({ outputs: [], steps_completed: 2, total_steps: 2 }),
  },
  {
    name: 'run_sequence 30 steps',
    calls: [{ tool: 'run_sequence', args: { steps: [...Array.from({ length: 29 }, (_, i) => ({ action: 'navigate', url: `https://example.com/${i}` })), { action: 'screenshot', name: 's' }] } }],
    handler: () => jsonResponse({ outputs: [], step_results: [], steps_completed: 30, total_steps: 30, total_duration_ms: 1, usage: { outputs_charged: 1, remaining: 99 } }),
  },
  {
    name: 'record_video highlight step',
    calls: [{ tool: 'record_video', args: { async: false, saveTo: 'hl.mp4', steps: [...NAV, { action: 'highlight', selector: '#cta', style: 'spotlight', color: '#ff0066', duration: 3000, label: 'Start here' }] } }],
    handler: () => jsonResponse({ data: Buffer.from('v').toString('base64'), format: 'mp4', duration_ms: 1000, steps_completed: 2, total_steps: 2 }),
  },
  {
    name: 'export_sequence JSON (no save)',
    calls: [{ tool: 'export_sequence', args: { name: 'Demo', steps: [...NAV, { action: 'highlight', selector: 'h1', note: 'Headline', narration: 'This is the headline.' }], pace: 1.2, audioGuide: { enabled: true, pacing: 'overlap' } } }],
    handler: () => jsonResponse({}),
  },
  {
    name: 'export_sequence validation errors',
    calls: [
      { tool: 'export_sequence', args: { name: 'x', steps: [{ action: 'teleport' }] } },
      { tool: 'export_sequence', args: { name: 'x', steps: [{ action: 'click' }] } },
      { tool: 'export_sequence', args: { name: 'x', steps: [{ action: 'scroll' }, { action: 'fill', selector: '#password', value: 'hunter2' }] } },
    ],
    handler: () => jsonResponse({}),
  },
  {
    name: 'export_sequence save:true',
    calls: [{ tool: 'export_sequence', args: { name: 'Saved one', type: 'video', save: true, steps: NAV } }],
    handler: ({ url, method, body }) => (url.endsWith('/api/v1/sequences') && method === 'POST' ? jsonResponse({ id: 'seq_1', name: body.name }, { status: 201 }) : jsonResponse({})),
  },
  {
    name: 'export_sequence type sequence with viewport',
    calls: [{ tool: 'export_sequence', args: { name: 'Seq', type: 'sequence', viewport: { width: 800, height: 600 }, pace: 2, steps: [...NAV, { action: 'screenshot', name: 'home' }] } }],
    handler: () => jsonResponse({}),
  },
  {
    name: 'export_sequence save failure',
    calls: [{ tool: 'export_sequence', args: { name: 'S', save: true, steps: NAV } }],
    handler: () => jsonResponse({ error: 'Saved sequence limit reached' }, { status: 409 }),
  },

  // ── from test/elevenlabs.test.mjs ─────────────────────────────────────
  {
    name: 'record_video elevenlabs key from env',
    env: { ELEVENLABS_API_KEY: EL_KEY },
    calls: [{ tool: 'record_video', args: { async: false, steps: NAV, audioGuide: { enabled: true, provider: 'elevenlabs', script: '{{0}} Hello.', elevenlabs: { voiceId: '21m00Tcm4TlvDq8ikWAM', modelId: 'eleven_turbo_v2_5', stability: 0.5 } } } }],
    handler: () => jsonResponse(VIDEO_OK),
  },
  {
    name: 'record_video elevenlabs apiKey in args',
    calls: [{ tool: 'record_video', args: { async: false, steps: [{ action: 'navigate', url: 'https://example.com', narration: 'Hi.' }], audioGuide: { enabled: true, provider: 'elevenlabs', elevenlabs: { voiceName: 'Rachel', apiKey: EL_KEY } } } }],
    handler: () => jsonResponse(VIDEO_OK),
  },
  {
    name: 'record_video elevenlabs without key',
    calls: [{ tool: 'record_video', args: { steps: NAV, audioGuide: { enabled: true, provider: 'elevenlabs', elevenlabs: { voiceId: '21m00Tcm4TlvDq8ikWAM' } } } }],
    handler: () => jsonResponse(VIDEO_OK),
  },
  {
    name: 'record_video async elevenlabs refusal',
    env: { ELEVENLABS_API_KEY: EL_KEY },
    calls: [{ tool: 'record_video', args: { steps: NAV, audioGuide: { enabled: true, provider: 'elevenlabs', elevenlabs: { voiceId: '21m00Tcm4TlvDq8ikWAM' } } } }],
    handler: () => jsonResponse({ error: 'ElevenLabs rejected your API key.', code: 'elevenlabs_invalid_key', provider: 'elevenlabs' }, { status: 401 }),
  },
  {
    name: 'record_video azure narration',
    env: { ELEVENLABS_API_KEY: EL_KEY },
    calls: [{ tool: 'record_video', args: { async: false, steps: [{ action: 'navigate', url: 'https://example.com', narration: 'Hi' }], audioGuide: { enabled: true, voice: 'ava' } } }],
    handler: () => jsonResponse(VIDEO_OK),
  },
  {
    name: 'list_elevenlabs_voices',
    env: { ELEVENLABS_API_KEY: EL_KEY },
    calls: [{ tool: 'list_elevenlabs_voices', args: { search: 'Rach' } }],
    handler: () => jsonResponse({ provider: 'elevenlabs', voices: [{ voice_id: '21m00Tcm4TlvDq8ikWAM', name: 'Rachel', category: 'premade', labels: { accent: 'american' } }, { voice_id: 'v2', name: 'Narr' }], has_more: true }),
  },
  {
    name: 'take_screenshot 400 (retried once)',
    calls: [{ tool: 'take_screenshot', args: { url: 'https://example.com' } }],
    handler: () => jsonResponse({ error: 'Bad request' }, { status: 400 }),
  },
  {
    name: 'record_video azure 4xx',
    env: { ELEVENLABS_API_KEY: EL_KEY },
    calls: [{ tool: 'record_video', args: { async: false, steps: [{ action: 'navigate', url: 'https://example.com', narration: 'Hi' }], audioGuide: { enabled: true, voice: 'ava' } } }],
    handler: () => jsonResponse({ error: 'Bad request' }, { status: 400 }),
  },
  {
    name: 'refused elevenlabs key: sync video + voices',
    env: { ELEVENLABS_API_KEY: EL_KEY },
    calls: [
      { tool: 'record_video', args: { async: false, steps: NAV, audioGuide: { enabled: true, provider: 'elevenlabs', script: '{{0}} Hi.', elevenlabs: { voiceId: '21m00Tcm4TlvDq8ikWAM' } } } },
      { tool: 'list_elevenlabs_voices', args: {} },
    ],
    handler: () => jsonResponse({ error: 'ElevenLabs rejected your API key.', code: 'elevenlabs_invalid_key', provider: 'elevenlabs' }, { status: 401 }),
  },
  {
    name: 'elevenlabs voices 5xx then ok',
    env: { ELEVENLABS_API_KEY: EL_KEY },
    calls: [{ tool: 'list_elevenlabs_voices', args: {} }],
    handler: (_c, st) => (++st.n === 1 ? jsonResponse({ error: 'boom' }, { status: 500 }) : jsonResponse({ provider: 'elevenlabs', voices: [], has_more: false })),
  },
  {
    name: 'export_sequence strips elevenlabs key',
    calls: [{ tool: 'export_sequence', args: { name: 'el', save: true, steps: NAV, audioGuide: { enabled: true, provider: 'elevenlabs', elevenlabs: { voiceId: '21m00Tcm4TlvDq8ikWAM', apiKey: EL_KEY } } } }],
    handler: ({ body }) => jsonResponse({ id: 'seq_1', name: body && body.name }, { status: 201 }),
  },

  // ── every other tool: success paths ───────────────────────────────────
  {
    name: 'take_screenshot with metadata',
    calls: [{ tool: 'take_screenshot', args: { url: 'https://example.com', format: 'jpeg', extractMetadata: true, style: { theme: 'glass' } } }],
    handler: () => jsonResponse({ data: PNG, size_bytes: 12345, duration_ms: 812, metadata: { title: 'Example', og: { image: 'x.png' }, httpStatusCode: 200 } }),
  },
  {
    name: 'take_screenshot default png',
    calls: [{ tool: 'take_screenshot', args: { html: '<h1>hi</h1>' } }],
    handler: () => jsonResponse({ data: PNG, size_bytes: 99, duration_ms: 10 }),
  },
  {
    name: 'take_screenshot missing source',
    calls: [{ tool: 'take_screenshot', args: {} }],
    handler: () => jsonResponse({}),
  },
  {
    name: 'generate_pdf saved in cwd',
    calls: [{ tool: 'generate_pdf', args: { url: 'https://example.com', landscape: true } }],
    handler: () => jsonResponse({ data: PDF, size_bytes: 2222, duration_ms: 300 }),
  },
  {
    name: 'generate_pdf saveTo outside cwd',
    calls: [{ tool: 'generate_pdf', args: { html: '<p>x</p>', saveTo: '../nope.pdf' } }],
    handler: () => jsonResponse({ data: PDF, size_bytes: 2222, duration_ms: 300 }),
  },
  {
    name: 'generate_pdf missing source',
    calls: [{ tool: 'generate_pdf', args: {} }],
    handler: () => jsonResponse({}),
  },
  {
    name: 'create_og_image',
    calls: [{ tool: 'create_og_image', args: { title: 'Hello', template: 'gradient', format: 'webp' } }],
    handler: () => jsonResponse({ data: PNG, size_bytes: 4567, duration_ms: 120 }),
  },
  {
    name: 'create_og_image error',
    calls: [{ tool: 'create_og_image', args: { html: '<div/>' } }],
    handler: () => jsonResponse({ error: 'Custom HTML requires Growth plan' }, { status: 403 }),
  },
  {
    name: 'run_sequence outputs + failed step + state trace',
    calls: [{ tool: 'run_sequence', args: { steps: [...NAV, { action: 'click', selector: '#a' }, { action: 'screenshot', name: 'shot' }, { action: 'pdf', name: 'doc' }, { action: 'diff', name: 'd', url_b: 'https://example.org' }], observeAfterEachStep: true } }],
    handler: () => jsonResponse({
      outputs: [
        { type: 'screenshot', name: 'shot', data: PNG, content_type: 'image/png', format: 'png', size_bytes: 1000, step_index: 2 },
        { type: 'pdf', name: 'doc', data: PDF, size_bytes: 2000, step_index: 3 },
        { type: 'pdf', name: 'nodata', size_bytes: 0, step_index: 3 },
        { type: 'diff', name: 'd', data: PNG, changed_pct: 4.2, changed_pixels: 38700, total_pixels: 921600, step_index: 4 },
        { type: 'diff', name: 'same', data: PNG, changed_pct: 0, changed_pixels: 0, total_pixels: 921600, step_index: 4 },
      ],
      step_results: [
        { step_index: 0, action: 'navigate', status: 'ok', state: { pageType: 'generic', url: 'https://example.com', elements: [{ id: 'e1', role: 'link', name: 'More' }, { id: 'e2', role: 'button' }], actions: [{ intent: 'primary' }] } },
        { step_index: 1, action: 'click', status: 'error', error: 'No element matches #a', state: { error: 'gone' } },
        { step_index: 2, action: 'screenshot', status: 'ok' },
      ],
      steps_completed: 4, total_steps: 5, total_duration_ms: 5321, usage: { outputs_charged: 3, remaining: 96 },
    }),
  },
  {
    name: 'run_sequence empty steps (input validation)',
    calls: [{ tool: 'run_sequence', args: { steps: [] } }],
    handler: () => jsonResponse({}),
  },
  {
    name: 'inspect_page full',
    calls: [{ tool: 'inspect_page', args: { url: 'https://example.com', includeConsole: true } }],
    handler: () => jsonResponse({
      url: 'https://example.com', title: 'Example', metadata: { description: 'An example', lang: 'en', httpStatusCode: 200 },
      headings: [{ level: 1, text: 'Example Domain', selector: 'h1' }],
      elements: [
        { tag: 'input', text: '', attributes: { type: 'email', placeholder: 'you@x.com' }, selector: '#email' },
        { tag: 'a', text: 'More', attributes: { href: 'https://iana.org' }, selector: 'a.more' },
        { tag: 'button', selector: '#go' },
      ],
      forms: [{ selector: 'form#f', method: 'POST', action: '/login', fields: ['email', 'password'] }, { selector: 'form#g', fields: [] }],
      links: [{ text: 'More', href: 'https://iana.org', selector: 'a.more' }, { href: '/x', selector: 'a.x' }],
      images: [{ alt: 'Logo', src: '/logo.png', selector: 'img.logo' }, { src: '/y.png', selector: 'img.y' }],
      console: { messages: [{ type: 'error', text: 'boom', location: { url: 'https://example.com/app.js', line: 3 } }, { type: 'log', text: 'hi' }], truncated: true },
      duration_ms: 456,
    }),
  },
  {
    name: 'inspect_page minimal (html)',
    calls: [{ tool: 'inspect_page', args: { html: '<p>x</p>' } }],
    handler: () => jsonResponse({ duration_ms: 5 }),
  },
  {
    name: 'inspect_page missing source',
    calls: [{ tool: 'inspect_page', args: {} }],
    handler: () => jsonResponse({}),
  },
  {
    name: 'observe_page everything + screenshot',
    calls: [{ tool: 'observe_page', args: { url: 'https://example.com', includeContent: true, includeAriaTree: true, includeScreenshot: true, includeConsole: true } }],
    handler: () => jsonResponse({
      url: 'https://example.com', title: '', pageType: 'login', metadata: { httpStatusCode: 200 },
      actions: [{ intent: 'login', elementIds: ['e1', 'e2', 'e3'] }],
      elements: [
        { id: 'e1', role: 'textbox', type: 'email', name: 'Email', state: ['required'], selector: '#email' },
        { id: 'e2', role: 'textbox', type: 'password', selector: '#pw' },
        { id: 'e3', role: 'link', name: 'Help', selector: 'a.help', href: '/help' },
      ],
      forms: [{ selector: 'form', method: 'POST', fieldIds: ['e1', 'e2'] }],
      headings: [{ level: 1, text: 'Sign in' }, { level: 2, text: 'Welcome' }],
      content: { markdown: '# Sign in\n' + 'x'.repeat(4100), wordCount: 3 },
      ariaTree: { role: 'WebArea', name: 'Sign in', children: [{ role: 'button', name: 'Go' }] },
      console: { messages: [{ type: 'warn', text: 'deprecated' }], truncated: false },
      screenshot: { base64: PNG, format: 'jpeg' },
      duration_ms: 777,
    }),
  },
  {
    name: 'observe_page missing source',
    calls: [{ tool: 'observe_page', args: {} }],
    handler: () => jsonResponse({}),
  },
  {
    name: 'act_on_page full',
    calls: [{ tool: 'act_on_page', args: { url: 'https://app.example.com', goal: 'Log in and open billing', credentials: { username: 'u', password: 'p' } } }],
    handler: () => jsonResponse({
      status: 'success', goal: 'Log in and open billing', steps_taken: 3, final_url: 'https://app.example.com/billing', summary: 'Opened billing.',
      trace: [
        { step: 1, action: 'fill', target: '#email', value: '<redacted>', result: 'ok', thought: 'fill email' },
        { step: 2, action: 'click', target: '#login', result: 'ok' },
        { step: 3, action: 'navigate', result: 'ok' },
      ],
      final_observation: { title: 'Billing', pageType: 'generic', elementCount: 12 },
      usage: { plannerCalls: 3, inputTokens: 1200, outputTokens: 300, act_cost: 5, remaining: 90 },
    }),
  },
  {
    name: 'act_on_page minimal',
    calls: [{ tool: 'act_on_page', args: { url: 'https://example.com', goal: 'Find pricing' } }],
    handler: () => jsonResponse({ status: 'failed', goal: 'Find pricing', steps_taken: 0, final_observation: {}, usage: { plannerCalls: 1, inputTokens: 10, outputTokens: 5, act_cost: 2 } }),
  },
  {
    name: 'visual_diff',
    calls: [
      { tool: 'visual_diff', args: { url_a: 'https://a.example.com', url_b: 'https://b.example.com', fullPage: true } },
      { tool: 'visual_diff', args: { html_a: '<p>a</p>', html_b: '<p>a</p>' } },
    ],
    handler: ({ body }) => jsonResponse(body.url_a
      ? { diff_image: `data:image/png;base64,${PNG}`, changed_pct: 12.5, changed_pixels: 115200, total_pixels: 921600, url_a: body.url_a, url_b: body.url_b, duration_ms: 2100 }
      : { diff_image: PNG, changed_pct: 0.5, changed_pixels: 4608, total_pixels: 921600, duration_ms: 900 }),
  },
  {
    name: 'visual_diff missing sides',
    calls: [
      { tool: 'visual_diff', args: { url_b: 'https://b.example.com' } },
      { tool: 'visual_diff', args: { url_a: 'https://a.example.com' } },
    ],
    handler: () => jsonResponse({}),
  },
  {
    name: 'list_devices',
    calls: [{ tool: 'list_devices', args: {} }],
    handler: () => jsonResponse({ devices: [
      { id: 'iphone_14_pro', name: 'iPhone 14 Pro', width: 393, height: 852, deviceScaleFactor: 3, mobile: true },
      { id: 'macbook_pro_14', name: 'MacBook Pro 14"', width: 1512, height: 982, deviceScaleFactor: 2, mobile: false },
    ] }),
  },
  {
    name: 'check_usage',
    calls: [{ tool: 'check_usage', args: {} }],
    handler: () => jsonResponse({ plan: 'starter', usage: { current: 1234, limit: 5000, remaining: 3766 } }),
  },
  {
    name: 'check_usage zero limit',
    calls: [{ tool: 'check_usage', args: {} }],
    handler: () => jsonResponse({ plan: 'payg', usage: { current: 0, limit: 0, remaining: 0 } }),
  },
  {
    name: 'list_jobs empty (array shape)',
    calls: [{ tool: 'list_jobs', args: {} }],
    handler: () => jsonResponse([]),
  },
  {
    name: 'get_job failed + processing',
    calls: [{ tool: 'get_job', args: { job_id: 'job_f' } }, { tool: 'get_job', args: { job_id: 'job_p' } }],
    handler: ({ url }) => (url.endsWith('job_f')
      ? jsonResponse({ id: 'job_f', type: 'video', status: 'failed', error: 'Navigation timeout', created_at: 't0', completed_at: 't1' })
      : jsonResponse({ id: 'job_p', status: 'processing', created_at: 't0' })),
  },
  {
    name: 'sessions lifecycle',
    calls: [
      { tool: 'create_session', args: { viewport: { width: 1280, height: 720 } } },
      { tool: 'create_session', args: {} },
      { tool: 'list_sessions', args: {} },
      { tool: 'destroy_session', args: { session_id: 'ses_1' } },
    ],
    handler: ({ url, method, body }) => {
      if (method === 'POST') return jsonResponse(body && body.viewport ? { session_id: 'ses_1', expires_at: '2026-12-17T12:10:00Z', note: 'Idle timeout 10 min.' } : { session_id: 'ses_2', expires_at: '2026-12-17T12:11:00Z' }, { status: 201 });
      if (method === 'GET') return jsonResponse({ sessions: [{ session_id: 'ses_1', expires_at: 'e1', created_at: 'c1' }, { session_id: 'ses_2', expires_at: 'e2', created_at: 'c2' }] });
      if (method === 'DELETE' && url.endsWith('/sessions/ses_1')) return jsonResponse({ ok: true });
      throw new Error('unexpected');
    },
  },
  {
    name: 'list_sessions empty',
    calls: [{ tool: 'list_sessions', args: {} }],
    handler: () => jsonResponse({ sessions: [] }),
  },
  {
    name: 'destroy_session 404',
    calls: [{ tool: 'destroy_session', args: { session_id: 'nope' } }],
    handler: () => jsonResponse({ error: 'Session not found' }, { status: 404 }),
  },
  {
    name: 'list_elevenlabs_voices without key',
    calls: [{ tool: 'list_elevenlabs_voices', args: {} }],
    handler: () => jsonResponse({}),
  },
  {
    name: 'record_video job failed',
    calls: [{ tool: 'record_video', args: { steps: NAV } }],
    handler: ({ url, method }) => (url.endsWith('/api/v1/video') && method === 'POST'
      ? jsonResponse({ job_id: 'job_bad', status: 'queued' }, { status: 202 })
      : jsonResponse({ id: 'job_bad', status: 'failed', error: 'Selector #x not found' })),
  },
  {
    name: 'record_video async hosted, private download fails',
    calls: [{ tool: 'record_video', args: { steps: NAV, async: true, saveTo: 'priv.webm', format: 'webm' } }],
    handler: ({ url, method }) => {
      if (url.endsWith('/api/v1/video') && method === 'POST') return jsonResponse({ id: 'job_w', status: 'queued' }, { status: 202 });
      if (url.endsWith('/api/v1/jobs/job_w')) return jobDone('job_w', { format: 'webm', size_bytes: 52000, duration_ms: 9000, frames: 270, steps_completed: 1, total_steps: 1, url: 'https://pagebolt.dev/v/job_w', file_url: 'https://pagebolt.dev/v/job_w/file' });
      if (url.endsWith('/file')) return bytesResponse(Buffer.from('x'), { status: 403 });
      throw new Error('unexpected');
    },
  },
  {
    name: 'record_video server returns inline data on async',
    calls: [{ tool: 'record_video', args: { steps: NAV, format: 'gif' } }],
    handler: () => jsonResponse({ data: Buffer.from('GIF').toString('base64'), format: 'gif', size_bytes: 3, duration_ms: 2000, frames: 40, usage: { video_cost: 3, remaining: 7 } }),
  },
  {
    name: 'record_video poll timeout returns job id',
    clock: true,
    calls: [{ tool: 'record_video', args: { steps: NAV, pollTimeoutMs: 10000 } }],
    handler: ({ url, method }, st) => {
      if (url.endsWith('/api/v1/video') && method === 'POST') return jsonResponse({ job_id: 'job_slow', status: 'queued', status_url: '/api/v1/jobs/job_slow' }, { status: 202 });
      st.advance(6000);
      return jsonResponse({ id: 'job_slow', status: 'processing' });
    },
  },

  // ── HTTP error classes (actionable guidance is additive on these) ─────
  {
    name: 'check_usage 401 invalid key',
    calls: [{ tool: 'check_usage', args: {} }],
    handler: () => jsonResponse({ error: 'Invalid API key.' }, { status: 401 }),
  },
  {
    name: 'take_screenshot 402 quota',
    calls: [{ tool: 'take_screenshot', args: { url: 'https://example.com' } }],
    handler: () => jsonResponse({ error: 'Monthly request limit reached (500/500).', usage: 500, limit: 500, plan: 'hobby', upgrade: true, upgrade_url: 'https://pagebolt.dev/settings#billing' }, { status: 402 }),
  },
  {
    name: 'create_session 403 scope',
    calls: [{ tool: 'create_session', args: {} }],
    handler: () => jsonResponse({ error: 'This endpoint requires capture:full scope. Pre-claim keys are limited to basic capture endpoints.', type: 'scope_limit', hint: 'Verify your email in the dashboard to unlock full API access.' }, { status: 403 }),
  },
  {
    name: 'inspect_page 429 rate limit',
    calls: [{ tool: 'inspect_page', args: { url: 'https://example.com' } }],
    handler: () => jsonResponse({ error: 'Rate limit exceeded. Upgrade your plan for higher limits.', limit: 60, retryAfterMs: 1500, upgrade_url: 'https://pagebolt.dev/settings#billing' }, { status: 429, headers: { 'retry-after': '1' } }),
  },
  {
    name: 'list_devices 500 (non-JSON body)',
    calls: [{ tool: 'list_devices', args: {} }],
    handler: () => bytesResponse(Buffer.from('<html>oops</html>'), { status: 500 }),
  },
  {
    name: 'get_job network error',
    calls: [{ tool: 'get_job', args: { job_id: 'j' } }],
    handler: () => { throw new TypeError('fetch failed'); },
  },
  {
    name: 'act_on_page 402 payg balance',
    calls: [{ tool: 'act_on_page', args: { url: 'https://example.com', goal: 'Find pricing' } }],
    handler: () => jsonResponse({ error: 'Insufficient PAYG balance. Top up your account to continue.', balance_dollars: '0.001', cost_dollars: '0.010' }, { status: 402 }),
  },

  // ── input validation ──────────────────────────────────────────────────
  {
    name: 'take_screenshot invalid url (input validation)',
    calls: [{ tool: 'take_screenshot', args: { url: 'not a url' } }],
    handler: () => jsonResponse({}),
  },
  {
    name: 'unknown tool',
    calls: [{ tool: 'no_such_tool', args: {} }],
    handler: () => jsonResponse({}),
  },
  {
    // tools/call with the `arguments` member omitted (not {}): SDK 1.26 refused
    // it as an input-validation error on every tool, before any HTTP request.
    // Added after the base recording; its fixture entry was recorded from
    // 31fb519 (see scripts/probe-stdio.mjs and .notes/PROGRESS-fix1.md).
    name: 'omitted arguments (every tool)',
    calls: [
      'act_on_page', 'check_usage', 'create_og_image', 'create_session', 'destroy_session',
      'export_sequence', 'generate_pdf', 'get_job', 'import_agent_trace', 'inspect_page',
      'list_devices', 'list_elevenlabs_voices', 'list_jobs', 'list_sessions', 'observe_page',
      'record_video', 'run_sequence', 'take_screenshot', 'visual_diff',
    ].map((tool) => ({ tool, omitArgs: true })),
    handler: ({ method, url }) => { throw new Error(`no HTTP request expected, got ${method} ${url}`); },
  },

  // ── prompts and resource ──────────────────────────────────────────────
  {
    name: 'prompts',
    calls: [
      { prompt: 'capture-page', args: { url: 'https://example.com', device: 'iphone_14_pro', dark_mode: 'true', full_page: 'true', style_theme: 'glass' } },
      { prompt: 'capture-page', args: { url: 'https://example.com' } },
      { prompt: 'record-demo', args: { url: 'https://example.com', description: 'Sign in', pace: 'slow', format: 'gif', frame: 'macos', background: 'ocean' } },
      { prompt: 'record-demo', args: { url: 'https://example.com', description: 'Tour' } },
      { prompt: 'audit-page', args: { url: 'https://example.com' } },
      { prompt: 'capture-authenticated', args: { url: 'https://app.example.com', capture: 'screenshot', credential: 'sid=1', credential_type: 'cookie' } },
      { prompt: 'capture-authenticated', args: { url: 'https://app.example.com' } },
      { prompt: 'capture-authenticated', args: { url: 'https://app.example.com', credential_type: 'header' } },
    ],
    handler: () => jsonResponse({}),
  },
  {
    name: 'resource api-docs (fetched + fallback)',
    calls: [{ resource: 'pagebolt://api-docs' }, { resource: 'pagebolt://api-docs' }],
    handler: (_c, st) => (++st.n === 1 ? { ok: true, status: 200, text: async () => '# PageBolt docs' } : { ok: false, status: 500, text: async () => '' }),
  },
];

/**
 * Run one scenario against a connected client. Returns one record per call.
 * Tool calls record { content, isError }; protocol errors record { thrown }.
 */
export async function runScenarioCalls(scenario, client, { full = false } = {}) {
  const out = [];
  if (full) await client.listTools(); // lets the SDK client validate structuredContent like a real client
  for (const c of scenario.calls) {
    try {
      if (c.tool) {
        const r = await client.callTool(c.omitArgs ? { name: c.tool } : { name: c.tool, arguments: c.args });
        out.push(full ? { ...r, isError: r.isError === true } : { content: r.content, isError: r.isError === true });
      } else if (c.prompt) {
        const r = await client.getPrompt({ name: c.prompt, arguments: c.args });
        out.push({ messages: r.messages });
      } else if (c.resource) {
        const r = await client.readResource({ uri: c.resource });
        out.push({ contents: r.contents });
      }
    } catch (err) {
      out.push({ thrown: { code: err.code ?? null, message: String(err.message) } });
    }
  }
  return out;
}
