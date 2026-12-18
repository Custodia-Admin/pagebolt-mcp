// Review round 2, MUST 3: the hosted forbidden-argument contract holds inside
// open containers too (export_sequence.steps, import_agent_trace.trace, every
// z.record / z.any, the passthrough cookie object): apiKey, saveTo,
// session_id, async, file_url and pollTimeoutMs are refused at any depth with
// zero upstream requests, while real trace, step, cookie, header and variable
// shapes pass unchanged. Plus the round-2 wording fixes (no session_id in
// shared validation errors, no ELEVENLABS_API_KEY in any hosted schema text).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withServer, stubApi, textOf } from './helpers/hosted.mjs';

const FX = JSON.parse(readFileSync(new URL('./fixtures/hosted-open-containers.json', import.meta.url), 'utf8'));
const NAV = { action: 'navigate', url: 'https://example.com' };
const STEPS = [NAV];

// ─── Refused at any depth, nothing sent upstream ─────────────────
const REFUSED = [
  ['export_sequence steps[0].apiKey', 'export_sequence', { name: 'n', save: true, steps: [{ ...NAV, apiKey: 'sk_x' }] }, 'apiKey'],
  ['export_sequence steps[0].saveTo', 'export_sequence', { name: 'n', save: true, steps: [{ ...NAV, saveTo: '/tmp/x' }] }, 'saveTo'],
  ['export_sequence steps[0].meta.session_id (nested)', 'export_sequence', { name: 'n', save: true, steps: [{ ...NAV, meta: { session_id: 's1' } }] }, 'session_id'],
  ['export_sequence steps[0].a.b[1].async (deep in an array)', 'export_sequence', { name: 'n', save: true, steps: [{ ...NAV, a: { b: [{}, { async: true }] } }] }, 'async'],
  ['export_sequence steps[0].file_url', 'export_sequence', { name: 'n', save: true, steps: [{ ...NAV, file_url: 'http://x/f' }] }, 'file_url'],
  ['export_sequence steps[0].audioGuide.elevenlabs.apiKey', 'export_sequence', { name: 'n', save: true, steps: [{ ...NAV, audioGuide: { elevenlabs: { apiKey: 'sk_el' } } }] }, 'apiKey'],
  ['export_sequence steps[0].api_key (variant)', 'export_sequence', { name: 'n', save: true, steps: [{ ...NAV, api_key: 'sk_x' }] }, 'api_key'],
  ['export_sequence steps[0].pollTimeoutMs', 'export_sequence', { name: 'n', save: true, steps: [{ ...NAV, pollTimeoutMs: 1 }] }, 'pollTimeoutMs'],
  ['import_agent_trace trace[0].input_text.apiKey', 'import_agent_trace', { save: false, trace: [{ input_text: { index: 1, text: 'x', apiKey: 'sk_x' } }] }, 'apiKey'],
  ['import_agent_trace trace[0].session_id', 'import_agent_trace', { save: false, trace: [{ ...NAV, session_id: 's1' }] }, 'session_id'],
  ['import_agent_trace trace[1].go_to_url.saveTo', 'import_agent_trace', { save: false, trace: [NAV, { go_to_url: { url: 'https://e.com', saveTo: '/tmp/x' } }] }, 'saveTo'],
  ['import_agent_trace trace[0].x.API-KEY (variant, deep)', 'import_agent_trace', { save: false, trace: [{ ...NAV, x: [{ 'API-KEY': 'k' }] }] }, 'API-KEY'],
  ['import_agent_trace trace[0].sessionId (variant)', 'import_agent_trace', { save: false, trace: [{ ...NAV, sessionId: 's' }] }, 'sessionId'],
  ['take_screenshot cookies[0].apiKey (passthrough cookie)', 'take_screenshot', { url: 'https://example.com', cookies: [{ name: 'a', value: 'b', apiKey: 'sk_x' }] }, 'apiKey'],
  ['take_screenshot cookies[0].saveTo (passthrough cookie)', 'take_screenshot', { url: 'https://example.com', cookies: [{ name: 'a', value: 'b', saveTo: '/tmp/x' }] }, 'saveTo'],
  ['run_sequence authState.cookies[0].session_id', 'run_sequence', { steps: [NAV, { action: 'screenshot' }], authState: { cookies: [{ name: 'a', value: 'b', session_id: 's' }] } }, 'session_id'],
  ['take_screenshot headers.apiKey', 'take_screenshot', { url: 'https://example.com', headers: { apiKey: 'x' } }, 'apiKey'],
  ['record_video variables.saveTo', 'record_video', { steps: STEPS, wait_s: 0, variables: { saveTo: '/tmp/x' } }, 'saveTo'],
  ['import_agent_trace selectors.session_id', 'import_agent_trace', { save: false, trace: [NAV], selectors: { session_id: '#x' } }, 'session_id'],
  ['record_video audioGuide.pronunciations.async', 'record_video', { steps: STEPS, wait_s: 0, audioGuide: { enabled: true, pronunciations: { async: 'a sink' } } }, 'async'],
];

for (const [label, name, args, key] of REFUSED) {
  test(`forbidden in an open container: ${label} is refused with zero upstream requests`, async () => {
    await withServer({ handler: stubApi(), requestContext: { elevenLabsKey: 'sk_el_ctx' } }, async (client, calls) => {
      const r = await client.callTool({ name, arguments: args });
      assert.equal(r.isError, true, `accepted: ${textOf(r).slice(0, 300)}`);
      assert.match(textOf(r), /Input validation error/);
      // The issue list is JSON inside the message, so the quotes are escaped.
      assert.ok(textOf(r).includes(`\\"${key}\\" is not accepted`), textOf(r).slice(0, 400));
      assert.equal(calls.length, 0, `${calls.length} upstream request(s)`);
    });
  });
}

// ─── Real shapes pass unchanged ─────────────────────────────────
for (const [format, trace] of Object.entries(FX.traces)) {
  test(`legitimate trace format passes hosted validation unchanged: ${format}`, async () => {
    await withServer({ handler: stubApi() }, async (client, calls) => {
      const r = await client.callTool({ name: 'import_agent_trace', arguments: { trace, selectors: FX.selectors, save: false } });
      assert.notEqual(r.isError, true, textOf(r).slice(0, 300));
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body.trace, trace);
      assert.deepEqual(calls[0].body.selectors, FX.selectors);
    });
  });
}

test('legitimate export_sequence steps (notes, narration, highlight, placeholders) pass unchanged', async () => {
  await withServer({ handler: stubApi() }, async (client, calls) => {
    const r = await client.callTool({ name: 'export_sequence', arguments: { name: 'Login demo', steps: FX.exportSteps, save: true } });
    assert.notEqual(r.isError, true, textOf(r).slice(0, 300));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body.steps, FX.exportSteps);
  });
});

test('legitimate cookie exports, header names and variables pass unchanged', async () => {
  await withServer({ handler: stubApi() }, async (client, calls) => {
    const r = await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com', cookies: FX.cookies, headers: FX.headers } });
    assert.notEqual(r.isError, true, textOf(r).slice(0, 300));
    assert.deepEqual(calls[0].body.cookies, FX.cookies);
    assert.deepEqual(calls[0].body.headers, FX.headers);
    const v = await client.callTool({ name: 'record_video', arguments: { steps: STEPS, wait_s: 0, variables: FX.variables } });
    assert.notEqual(v.isError, true, textOf(v).slice(0, 300));
    assert.deepEqual(calls[1].body.variables, FX.variables);
  });
});

// ─── Wording ───────────────────────────────────────────────────────
test('hosted validation errors of inspect_page / observe_page do not mention session_id', async () => {
  await withServer({ handler: stubApi() }, async (client, calls) => {
    for (const name of ['inspect_page', 'observe_page']) {
      const r = await client.callTool({ name, arguments: {} });
      assert.equal(r.isError, true);
      assert.equal(textOf(r), 'Error: Either "url" or "html" is required.');
    }
    assert.equal(calls.length, 0);
  });
});

test('no hosted tool schema or description mentions ELEVENLABS_API_KEY (export_sequence audioGuide.provider included)', async () => {
  await withServer({ handler: stubApi() }, async (client) => {
    const json = JSON.stringify((await client.listTools()).tools);
    assert.doesNotMatch(json, /ELEVENLABS_API_KEY/);
    const ex = (await client.listTools()).tools.find((t) => t.name === 'export_sequence');
    assert.match(ex.inputSchema.properties.audioGuide.properties.provider.description, /X-ElevenLabs-Key/);
  });
});
