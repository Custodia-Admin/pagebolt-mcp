// Large API answers for the message-budget tests (review round 2, MUST 1).
// Exports only (node --test loads every .mjs under test/). Used both as an
// in-memory fetch handler (caseApi) and by the loopback upstream of the real
// Streamable HTTP tests (caseAnswer).
import { reply } from './hosted.mjs';

const b64 = (n, fill = 0x5a) => Buffer.alloc(n, fill).toString('base64');

/** An /api/v1/inspect answer whose JSON is exactly `total` bytes: one image with a data URI. */
export function inspectBody(total) {
  const make = (n) => ({ title: 'Big', url: 'https://example.com/', metadata: { lang: 'en' }, headings: [], elements: [], forms: [], links: [], images: [{ alt: 'hero', src: `data:image/png;base64,${'A'.repeat(n)}`, selector: 'img.hero' }], duration_ms: 12 });
  const base = JSON.stringify(make(0)).length;
  return make(total - base);
}

function inspectLinks(totalChars) {
  const links = [];
  let n = 0;
  for (let i = 0; n < totalChars; i++) {
    const l = { text: `Link ${i} — ünïcödé "quoted" text`, href: `https://example.com/section/${i}/${'p'.repeat(40)}`, selector: `a:nth-of-type(${i + 1})` };
    links.push(l);
    n += JSON.stringify(l).length;
  }
  return { title: 'Huge', url: 'https://example.com/', headings: [], elements: [], forms: [], links, images: [], duration_ms: 30 };
}

function sequenceBody(sizes) {
  return {
    outputs: sizes.map((n, i) => ({ type: 'screenshot', name: `shot${i + 1}`, data: b64(n, 0x40 + i), content_type: 'image/png', format: 'png', size_bytes: n, step_index: i + 1 })),
    step_results: [{ step_index: 0, action: 'navigate', status: 'ok' }, ...sizes.map((_, i) => ({ step_index: i + 1, action: 'screenshot', status: 'ok' }))],
    steps_completed: sizes.length + 1, total_steps: sizes.length + 1, total_duration_ms: 50, usage: { outputs_charged: sizes.length, remaining: 90 },
  };
}

function observeBody() {
  const elements = [];
  for (let i = 0; i < 2500; i++) elements.push({ id: `e${i}`, role: 'link', name: `Element number ${i} ${'n'.repeat(120)}`, selector: `#el-${i}` });
  return { title: 'Obs', url: 'https://example.com/', pageType: 'generic', elements, actions: [], stats: { elementCount: 2500, estimatedTokens: 99999 }, duration_ms: 5, screenshot: { base64: b64(600_000), format: 'png' } };
}

/** The reviewer's cases (and a few more): tool arguments per case. */
export const CASES = {
  screenshot787: { tool: 'take_screenshot', args: { url: 'https://example.com' } },
  screenshot393: { tool: 'take_screenshot', args: { url: 'https://example.com' } },
  sequence2x393: { tool: 'run_sequence', args: { steps: [{ action: 'navigate', url: 'https://example.com' }, { action: 'screenshot' }, { action: 'screenshot' }] } },
  inspect525: { tool: 'inspect_page', args: { url: 'https://example.com' } },
  inspect3mb: { tool: 'inspect_page', args: { url: 'https://example.com' } },
  error3mb: { tool: 'take_screenshot', args: { url: 'https://example.com' } },
  observeShotAndText: { tool: 'observe_page', args: { url: 'https://example.com', includeScreenshot: true } },
  billing402: { tool: 'take_screenshot', args: { url: 'https://example.com' } },
};

/**
 * Review round 3, item A: an HTTP 402 whose error text is long and whose
 * billing URL is multibyte (2,000 characters but 6,000+ UTF-8 bytes, so a
 * check on string .length lets it through). The guidance item that carries
 * the URL is what pushed the message over the budget.
 */
export const BILLING_URL_MULTIBYTE = `https://pagebolt.dev/upgrade?plan=${'€'.repeat(2000)}`;
export function billing402Body() {
  return { error: `Out of requests: ${'ü'.repeat(1_200_000)}`, upgrade_url: BILLING_URL_MULTIBYTE };
}

/**
 * { status, body } the synthetic API answers for `path` in case `name`
 * (anything the case does not cover: the small stub answers).
 */
export function caseAnswer(name, path, opts = {}) {
  if (path.startsWith('/api/v1/usage')) return { status: 200, body: { plan: 'scale', usage: { current: 1, limit: 100000, remaining: 99999 } } };
  switch (name) {
    case 'screenshot787': if (path.startsWith('/api/v1/screenshot')) return { status: 200, body: { data: b64(787_127), size_bytes: 787_127, duration_ms: 40 } }; break;
    case 'screenshot393': if (path.startsWith('/api/v1/screenshot')) return { status: 200, body: { data: b64(393_595), size_bytes: 393_595, duration_ms: 40 } }; break;
    case 'sequence2x393': if (path.startsWith('/api/v1/sequence')) return { status: 200, body: sequenceBody([393_595, 393_595]) }; break;
    case 'sequenceN': if (path.startsWith('/api/v1/sequence')) return { status: 200, body: sequenceBody(Array(opts.n).fill(opts.bytes)) }; break;
    case 'inspect525': if (path.startsWith('/api/v1/inspect')) return { status: 200, body: inspectBody(524_950) }; break;
    case 'inspect3mb': if (path.startsWith('/api/v1/inspect')) return { status: 200, body: inspectLinks(3_000_000) }; break;
    case 'error3mb': if (path.startsWith('/api/v1/screenshot')) return { status: 500, body: { error: `Render failed: ${'x'.repeat(3_000_000)}` } }; break;
    case 'billing402': if (path.startsWith('/api/v1/screenshot')) return { status: 402, body: billing402Body() }; break;
    case 'observeShotAndText': if (path.startsWith('/api/v1/observe')) return { status: 200, body: observeBody() }; break;
    default: break;
  }
  return null;
}

/** In-memory fetch handler for case `name` (falls back to the small stub answers). */
export function caseApi(name, opts) {
  return async (call) => {
    const path = call.url.replace(/^https?:\/\/[^/]+/, '');
    const a = caseAnswer(name, path, opts);
    if (a) return reply(a.body, { status: a.status });
    const { stubApi } = await import('./hosted.mjs');
    return stubApi()(call);
  };
}
