// structuredContent / outputSchema (opt-in: PAGEBOLT_MCP_STRUCTURED=1): every
// successful tool result carries structuredContent that validates against the
// tool's advertised outputSchema (checked twice: by the SDK client, as a real
// client would after tools/list, and explicitly with AJV), alongside the
// unchanged `content`. Off by default (last test): see structuredEnabled().
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { setTestEnv, withClient, jsonResponse } from './helpers/harness.mjs';

setTestEnv();
process.env.PAGEBOLT_MCP_STRUCTURED = '1';
const { runGolden, listEverything } = await import('./helpers/golden-runner.mjs');
const golden = JSON.parse(readFileSync(new URL('./fixtures/golden-content.json', import.meta.url), 'utf8'));

const { tools } = await listEverything();
const ajv = new Ajv({ strict: false, allErrors: true });
const validators = Object.fromEntries(tools.filter((t) => t.outputSchema).map((t) => [t.name, ajv.compile(t.outputSchema)]));
const toolOf = Object.fromEntries(
  (await import('./helpers/golden-scenarios.mjs')).SCENARIOS.map((s) => [s.name, s.calls.map((c) => c.tool)]),
);

test('every tool advertises an outputSchema', () => {
  assert.equal(Object.keys(validators).length, tools.length);
});

const withSuccess = Object.keys(golden).filter((name) => golden[name].some((r) => r.content && !r.isError));
const results = await runGolden({ only: withSuccess, full: true });

test('every successful golden call returns schema-valid structuredContent next to the unchanged content', () => {
  let checked = 0;
  for (const name of withSuccess) {
    results[name].forEach((r, i) => {
      const tool = toolOf[name][i];
      if (!tool) return; // prompt/resource
      assert.ok(!r.thrown, `${name}: client rejected the result: ${r.thrown && r.thrown.message}`);
      assert.deepEqual(r.content, golden[name][i].content, `${name}: content changed`);
      if (r.isError) {
        assert.equal(r.structuredContent, undefined, `${name}: error results carry no structuredContent`);
        return;
      }
      assert.ok(r.structuredContent && typeof r.structuredContent === 'object', `${name} [${i}]: missing structuredContent`);
      const validate = validators[tool];
      assert.ok(validate(r.structuredContent), `${name} [${i}] ${tool}: ${ajv.errorsText(validate.errors)}`);
      checked++;
    });
  }
  assert.ok(checked >= 50, `only ${checked} results checked`);
});

const sc = (name, i = 0) => results[name][i].structuredContent;

test('structuredContent values: capture, pdf, usage, devices, jobs, sessions', () => {
  assert.deepEqual(sc('take_screenshot with metadata'), { format: 'jpeg', mime_type: 'image/jpeg', size_bytes: 12345, duration_ms: 812, metadata: { title: 'Example', og: { image: 'x.png' }, httpStatusCode: 200 } });
  assert.equal(sc('generate_pdf saved in cwd').saved_path, '<CWD>/output.pdf');
  assert.equal(sc('generate_pdf saveTo outside cwd').saved_path, null);
  assert.deepEqual(sc('check_usage'), { plan: 'starter', usage: { current: 1234, limit: 5000, remaining: 3766 }, percent_used: 25 });
  assert.equal(sc('list_devices').devices[0].id, 'iphone_14_pro');
  assert.equal(sc('list_jobs').jobs.length, 2);
  assert.deepEqual(sc('list_jobs empty (array shape)'), { jobs: [] });
  assert.equal(sc('get_job completed').output.embed_url, 'https://pagebolt.dev/embed/v/job_1');
  assert.deepEqual(sc('sessions lifecycle', 3), { session_id: 'ses_1', destroyed: true });
  assert.equal(sc('sessions lifecycle', 2).sessions.length, 2);
  assert.equal(sc('visual_diff').changed_pct, 12.5);
  const seq = sc('run_sequence outputs + failed step + state trace');
  assert.equal(seq.outputs.length, 5);
  assert.ok(seq.outputs.every((o) => !('data' in o)), 'no base64 in structuredContent');
  assert.deepEqual(seq.failed_steps, [{ step_index: 1, action: 'click', error: 'No element matches #a' }]);
  assert.deepEqual(seq.usage, { outputs_charged: 3, remaining: 96 });
});

test('structuredContent values: record_video inline / hosted / pending', () => {
  const inline = sc('record_video async:false sync inline');
  assert.equal(inline.delivery, 'inline');
  assert.equal(inline.saved_path, null);
  assert.equal(inline.frames, 120);
  assert.deepEqual(inline.usage, { video_cost: 3, remaining: 100 });
  assert.ok(!('data' in inline), 'no base64 in structuredContent');
  const downloaded = sc('record_video async + saveTo downloads and embeds');
  assert.equal(downloaded.delivery, 'inline');
  assert.equal(downloaded.job_id, 'job_9');
  assert.equal(downloaded.saved_path, '<CWD>/rec.mp4');
  const hosted = sc('record_video default async hosted (no saveTo)');
  assert.equal(hosted.delivery, 'hosted');
  assert.equal(hosted.url, 'https://pagebolt.dev/v/job_x');
  assert.equal(hosted.saved_path, null);
  const pending = sc('record_video poll timeout returns job id');
  assert.deepEqual(pending, { delivery: 'pending', job_id: 'job_slow', status: 'processing' });
});

test('structuredContent from page-derived tools is flagged untrusted', () => {
  for (const name of ['observe_page flatdomtree', 'inspect_page full', 'act_on_page full']) {
    assert.match(sc(name).untrusted_content, /third-party web page/);
  }
  const obs = sc('observe_page everything + screenshot');
  assert.equal(obs.content.markdown.length, 4000, 'same cap as the text view');
  assert.deepEqual(obs.screenshot, { format: 'jpeg' }, 'no base64 in structuredContent');
  assert.deepEqual(sc('observe_page flatdomtree').selectors, { 1: '#signin', 2: '#email' });
});

test('structuredContent values: export_sequence / import_agent_trace', () => {
  const ex = sc('export_sequence JSON (no save)');
  assert.equal(ex.saved, false);
  assert.equal(ex.sequence.pace, 1.2);
  assert.equal(ex.sequence.steps.length, 2);
  const saved = sc('export_sequence save:true');
  assert.equal(saved.id, 'seq_1');
  assert.equal(saved.saved, true);
  assert.ok(!JSON.stringify(sc('export_sequence strips elevenlabs key')).includes('sk_a1b2'), 'no ElevenLabs key');
  assert.equal(sc('import_agent_trace dry run').saved, false);
  assert.equal(sc('import_agent_trace saved').id, 'seq_abc123');
});

test('hostile backend values (wrong types, NaN, nulls) never turn a success into an error', async () => {
  await withClient(
    () => jsonResponse({ plan: 7, usage: { current: '12', limit: 100, remaining: 5 }, extra: { nested: true } }),
    async (client) => {
      await client.listTools();
      const r = await client.callTool({ name: 'check_usage', arguments: {} });
      assert.notEqual(r.isError, true);
      assert.deepEqual(r.structuredContent, { usage: { limit: 100, remaining: 5 }, percent_used: 12 });
    },
  );
  await withClient(
    () => jsonResponse({ devices: [{ id: 1, name: 'x', width: 'wide', height: 2, deviceScaleFactor: 1, mobile: 'yes' }, 'junk'] }),
    async (client) => {
      await client.listTools();
      const r = await client.callTool({ name: 'list_devices', arguments: {} });
      assert.notEqual(r.isError, true);
      assert.deepEqual(r.structuredContent, { devices: [{ name: 'x', height: 2, deviceScaleFactor: 1 }] });
    },
  );
});

for (const value of [undefined, '0', 'true', '']) {
  test(`structured output is off unless PAGEBOLT_MCP_STRUCTURED=1 (value ${JSON.stringify(value)}): no outputSchema, no structuredContent`, async () => {
    if (value === undefined) delete process.env.PAGEBOLT_MCP_STRUCTURED; else process.env.PAGEBOLT_MCP_STRUCTURED = value;
    try {
      await withClient(() => jsonResponse({ plan: 'starter', usage: { current: 1, limit: 2, remaining: 1 } }), async (client) => {
        const { tools: listed } = await client.listTools();
        assert.equal(listed.length, 19);
        assert.ok(listed.every((t) => !t.outputSchema));
        const r = await client.callTool({ name: 'check_usage', arguments: {} });
        assert.equal(r.structuredContent, undefined);
        assert.match(r.content[0].text, /Plan:\s+starter/);
      });
    } finally {
      process.env.PAGEBOLT_MCP_STRUCTURED = '1';
    }
  });
}
