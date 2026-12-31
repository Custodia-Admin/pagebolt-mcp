// tools/list and prompts/list compatibility with base commit 31fb519
// (test/fixtures/listing.json). Tool names, input-schema structure (types,
// required, enums, bounds, defaults, formats) and prompt arguments must be
// identical, except the three act_on_page inputs the API refuses (removed
// after 1.18.1); only human text (`description`) may change, and only new
// top-level keys (title, annotations, outputSchema, ...) may be added.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTestEnv } from './helpers/harness.mjs';

setTestEnv();
const { listEverything } = await import('./helpers/golden-runner.mjs');
const base = JSON.parse(readFileSync(new URL('./fixtures/listing.json', import.meta.url), 'utf8'));

/** Drop human-text `description` strings at every depth (a property NAMED description is an object and survives). */
export function stripDescriptions(v) {
  if (Array.isArray(v)) return v.map(stripDescriptions);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === 'description' && typeof val === 'string') continue;
      out[k] = stripDescriptions(val);
    }
    return out;
  }
  return v;
}

const now = await listEverything();

test('tools/list: same tool names, input schemas identical apart from descriptions and the removed act inputs', () => {
  assert.deepEqual(now.tools.map((t) => t.name), base.tools.map((t) => t.name));
  for (const b of base.tools) {
    const t = now.tools.find((x) => x.name === b.name);
    const expected = stripDescriptions(b.inputSchema);
    if (b.name === 'act_on_page') for (const k of ['allowedDomains', 'credentials', 'session_id']) delete expected.properties[k];
    assert.deepEqual(stripDescriptions(t.inputSchema), expected, `${b.name}: inputSchema structure changed`);
    for (const k of Object.keys(b)) assert.ok(k in t, `${b.name}: top-level key ${k} removed`);
  }
});

test('prompts/list: same prompts and arguments (name, required)', () => {
  const shape = (ps) => ps.map((p) => ({ name: p.name, args: (p.arguments || []).map((a) => ({ name: a.name, required: !!a.required })) }));
  assert.deepEqual(shape(now.prompts), shape(base.prompts));
});

test('resources/list: same resources', () => {
  assert.deepEqual(now.resources.map((r) => [r.uri, r.name, r.mimeType]), base.resources.map((r) => [r.uri, r.name, r.mimeType]));
});
