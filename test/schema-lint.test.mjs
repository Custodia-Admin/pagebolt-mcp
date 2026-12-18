// Schema lint for tools/list, prompts/list and resources/list: every tool has
// a unique spec-conformant name, a title, a description, all four annotation
// hints, and input/output schemas that are valid JSON Schema objects.
import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { setTestEnv } from './helpers/harness.mjs';

setTestEnv();
process.env.PAGEBOLT_MCP_STRUCTURED = '1'; // lint the opt-in output schemas too
const { listEverything } = await import('./helpers/golden-runner.mjs');
const { tools, prompts, resources } = await listEverything();
// validateSchema: true checks every schema against its JSON Schema meta-schema.
const ajv = new Ajv({ strict: false, validateSchema: true, allErrors: true });

test('tool names are unique and follow the MCP naming guidance (SEP-986)', () => {
  const names = tools.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const n of names) assert.match(n, /^[A-Za-z0-9_.-]{1,128}$/, n);
  assert.equal(names.length, 19);
});

for (const t of tools) {
  test(`tool ${t.name}: title, description, annotations, schemas`, () => {
    assert.ok(typeof t.title === 'string' && t.title.length >= 3 && t.title.length <= 60, 'title');
    assert.ok(typeof t.description === 'string' && t.description.length >= 40, 'description');
    assert.ok(t.description.length <= 1200, `description is ${t.description.length} chars; keep it lean`);
    const a = t.annotations || {};
    for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.equal(typeof a[k], 'boolean', `annotations.${k}`);
    }
    if (a.readOnlyHint) assert.equal(a.destructiveHint, false, 'a read-only tool cannot be destructive');
    assert.equal(t.inputSchema.type, 'object');
    assert.doesNotThrow(() => ajv.compile(t.inputSchema), 'inputSchema must be valid JSON Schema');
    assert.ok(t.outputSchema, 'outputSchema');
    assert.equal(t.outputSchema.type, 'object');
    assert.doesNotThrow(() => ajv.compile(t.outputSchema), 'outputSchema must be valid JSON Schema');
    assert.ok(ajv.validate(t.outputSchema, {}), 'an empty object must satisfy the output schema (all fields optional)');
  });
}

test('annotations match the documented rationale', () => {
  const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
  const readOnly = ['list_devices', 'list_elevenlabs_voices', 'check_usage', 'list_jobs', 'get_job', 'list_sessions'];
  const destructive = ['take_screenshot', 'inspect_page', 'observe_page', 'visual_diff', 'generate_pdf', 'create_og_image', 'run_sequence', 'record_video', 'act_on_page', 'destroy_session'];
  for (const n of Object.keys(by)) {
    assert.equal(by[n].readOnlyHint, readOnly.includes(n), `${n}.readOnlyHint`);
    assert.equal(by[n].destructiveHint, destructive.includes(n), `${n}.destructiveHint`);
  }
  for (const n of ['check_usage', 'list_devices', 'list_jobs', 'get_job', 'list_sessions', 'create_session', 'destroy_session', 'export_sequence', 'import_agent_trace']) {
    assert.equal(by[n].openWorldHint, false, `${n}.openWorldHint`);
  }
  // Capture/perception tools accept caller JavaScript or clicks (take_screenshot,
  // inspect_page, visual_diff), render caller HTML with its scripts
  // (generate_pdf, create_og_image) or navigate a persistent session
  // (observe_page, and the others via session_id): they must not claim to be
  // read-only or idempotent.
  for (const n of ['take_screenshot', 'inspect_page', 'observe_page', 'visual_diff', 'generate_pdf', 'create_og_image', 'record_video', 'run_sequence', 'act_on_page', 'create_session', 'export_sequence', 'import_agent_trace']) {
    assert.equal(by[n].idempotentHint, false, `${n}.idempotentHint`);
  }
});

test('prompts and resources have titles and descriptions', () => {
  assert.equal(prompts.length, 4);
  for (const p of prompts) {
    assert.ok(p.title, `${p.name} title`);
    assert.ok(p.description, `${p.name} description`);
  }
  assert.equal(resources.length, 1);
  assert.ok(resources[0].title);
  assert.ok(resources[0].description);
});
