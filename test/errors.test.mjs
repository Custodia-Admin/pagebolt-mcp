// Actionable guidance for PageBolt HTTP errors (401/402/403/429/500-599): appended
// as ONE extra text item after the unchanged error text, never containing the
// API key, and skipped where it would be wrong or redundant.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv, withClient, jsonResponse, textOf } from './helpers/harness.mjs';

setTestEnv();
const KEY = process.env.PAGEBOLT_API_KEY;

async function callWith(response, tool = 'check_usage', args = {}) {
  let out;
  await withClient(async () => response(), async (client) => {
    out = await client.callTool({ name: tool, arguments: args });
  });
  return out;
}

const guidanceOf = (r) => r.content.slice(1).map((c) => c.text).join('\n');

test('401: keeps the old error text, then says how to set the key (without the key)', async () => {
  const r = await callWith(() => jsonResponse({ error: 'Invalid API key.' }, { status: 401 }));
  assert.equal(r.isError, true);
  assert.equal(r.content[0].text, 'Usage check error: PageBolt API error (401): Invalid API key.');
  assert.equal(r.content.length, 2);
  assert.match(guidanceOf(r), /^How to fix: .*PAGEBOLT_API_KEY.*https:\/\/pagebolt\.dev\/settings#api-keys/);
  assert.ok(!JSON.stringify(r).includes(KEY), 'API key must never appear in a result');
});

test('402: points at the upgrade URL the server sent, and at check_usage', async () => {
  const r = await callWith(() => jsonResponse({ error: 'Monthly request limit reached.', upgrade_url: 'https://pagebolt.dev/settings#billing?x=1' }, { status: 402 }), 'take_screenshot', { url: 'https://example.com' });
  assert.equal(r.content[0].text, 'Screenshot error: PageBolt API error (402): Monthly request limit reached.');
  assert.match(guidanceOf(r), /settings#billing\?x=1/);
  assert.match(guidanceOf(r), /check_usage/);
});

test('402: a non-http upgrade_url from the server is ignored', async () => {
  const r = await callWith(() => jsonResponse({ error: 'No balance', upgrade_url: 'javascript:alert(1)' }, { status: 402 }));
  assert.doesNotMatch(guidanceOf(r), /javascript:/);
  assert.match(guidanceOf(r), /https:\/\/pagebolt\.dev\/settings#billing/);
});

test('403: plan/scope guidance', async () => {
  const r = await callWith(() => jsonResponse({ error: 'Persistent sessions require Starter.' }, { status: 403 }), 'create_session');
  assert.match(guidanceOf(r), /plan or key scope.*Starter\+/);
});

test('429: uses Retry-After (header first, then retryAfterMs) and the plan limit', async () => {
  const withHeader = await callWith(() => jsonResponse({ error: 'Rate limit exceeded.', limit: 60 }, { status: 429, headers: { 'retry-after': '1' } }));
  assert.match(guidanceOf(withHeader), /Wait 1s/);
  assert.match(guidanceOf(withHeader), /60 requests\/minute/);
  const withBody = await callWith(() => jsonResponse({ error: 'Rate limit exceeded.', retryAfterMs: 1500 }, { status: 429 }));
  assert.match(guidanceOf(withBody), /Wait 2s/);
  const neither = await callWith(() => jsonResponse({ error: 'Rate limit exceeded.' }, { status: 429 }));
  assert.match(guidanceOf(neither), /Wait about a minute/);
});

test('5xx: server-side error guidance (non-JSON body too)', async () => {
  const r = await callWith(() => ({ ok: false, status: 503, statusText: 'Service Unavailable', headers: { get: () => null }, json: async () => { throw new Error('html'); } }));
  assert.equal(r.content[0].text, 'Usage check error: PageBolt API error (503): HTTP 503 Service Unavailable');
  assert.match(guidanceOf(r), /server-side error \(HTTP 503\)/);
});

test('no guidance when the server already sent a hint, for ElevenLabs refusals, other 4xx, or local errors', async () => {
  const hinted = await callWith(() => jsonResponse({ error: 'Target timed out', code: 'target_connection_timeout', hint: 'Check the site.' }, { status: 504 }), 'observe_page', { url: 'https://example.com' });
  assert.equal(hinted.content.length, 1);
  const el = await callWith(() => jsonResponse({ error: 'ElevenLabs rejected your API key.', code: 'elevenlabs_invalid_key', provider: 'elevenlabs' }, { status: 401 }));
  assert.equal(el.content.length, 1);
  const bad = await callWith(() => jsonResponse({ error: 'Bad request' }, { status: 400 }));
  assert.equal(bad.content.length, 1);
  const local = await callWith(() => jsonResponse({}), 'take_screenshot', {});
  assert.equal(local.content.length, 1);
  assert.equal(textOf(local), 'Error: One of "url", "html", or "markdown" is required.');
});

test('a 4xx on the async enqueue that the sync fallback recovers from leaves no guidance', async () => {
  let n = 0;
  await withClient(async (call) => {
    n++;
    if (call.body && call.body.async === true) return jsonResponse({ error: 'Payment required for async' }, { status: 402 });
    return jsonResponse({ data: Buffer.from('v').toString('base64'), format: 'mp4', duration_ms: 1000 });
  }, async (client) => {
    const r = await client.callTool({ name: 'record_video', arguments: { steps: [{ action: 'navigate', url: 'https://example.com' }], async: true, saveTo: '../x.mp4' } });
    assert.notEqual(r.isError, true);
    assert.ok(r.content.every((c) => c.type !== 'text' || !c.text.startsWith('How to fix')));
  });
  assert.ok(n >= 2);
});

test('guidance follows the FINAL attempt only: a 401 then a retry that times out gets no 401 guidance', async () => {
  const prev = process.env.PAGEBOLT_MCP_REQUEST_TIMEOUT_MS;
  process.env.PAGEBOLT_MCP_REQUEST_TIMEOUT_MS = '200';
  let n = 0;
  try {
    let r;
    await withClient(async (call) => {
      n++;
      if (n === 1) return jsonResponse({ error: 'Invalid API key.' }, { status: 401 });
      // The retry never answers: it ends when the request deadline aborts it.
      return new Promise((_, reject) => call.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    }, async (client) => {
      r = await client.callTool({ name: 'check_usage', arguments: {} });
    });
    assert.equal(n, 2, 'base retries a 4xx once');
    assert.deepEqual(r.content, [{ type: 'text', text: 'Usage check error: PageBolt API error: request timed out after 0.2s. The target site may be slow or unresponsive.' }]);
  } finally {
    if (prev === undefined) delete process.env.PAGEBOLT_MCP_REQUEST_TIMEOUT_MS; else process.env.PAGEBOLT_MCP_REQUEST_TIMEOUT_MS = prev;
  }
});

test('guidance follows the FINAL attempt only: a 401 then a network error gets no 401 guidance', async () => {
  let n = 0;
  const r = await callWith(() => {
    n++;
    if (n === 1) return jsonResponse({ error: 'Invalid API key.' }, { status: 401 });
    throw new TypeError('fetch failed');
  });
  assert.equal(n, 2);
  assert.equal(r.content.length, 1, JSON.stringify(r.content));
});

test('server-error guidance is for HTTP 500-599 only', async () => {
  const odd = await callWith(() => jsonResponse({ error: 'odd' }, { status: 600 }));
  assert.equal(odd.content[0].text, 'Usage check error: PageBolt API error (600): odd');
  assert.equal(odd.content.length, 1, 'no guidance for a status above 599');
  const s599 = await callWith(() => jsonResponse({ error: 'edge' }, { status: 599 }));
  assert.match(guidanceOf(s599), /server-side error \(HTTP 599\)/);
});
