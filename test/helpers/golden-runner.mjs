// Runs the golden scenarios (golden-scenarios.mjs) in a scratch working
// directory and returns normalised results. Used by scripts/record-golden.mjs
// (to write the fixture) and test/golden.test.mjs (to compare against it).
// Side-effect free: exports only.

import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withClient } from './harness.mjs';
import { SCENARIOS, runScenarioCalls } from './golden-scenarios.mjs';

function normalise(value, cwd) {
  // The untrusted-content markers carry a random per-call tag (MCP-DIST-3).
  return JSON.parse(JSON.stringify(value).split(cwd).join('<CWD>').replace(/pbu_[0-9a-f]{24}/g, 'pbu_<TAG>'));
}

/**
 * Expected content per scenario: the base-commit recording (never re-recorded)
 * with the documented security changes applied on top. Each entry of
 * golden-security-changes.json replaces one scenario and names the finding
 * that required it; test/golden.test.mjs checks the list stays exact.
 */
export function loadGoldenExpectations() {
  const base = JSON.parse(readFileSync(new URL('../fixtures/golden-content.json', import.meta.url), 'utf8'));
  const changes = JSON.parse(readFileSync(new URL('../fixtures/golden-security-changes.json', import.meta.url), 'utf8'));
  const expected = { ...base };
  for (const [name, change] of Object.entries(changes.scenarios)) expected[name] = change.content;
  return { base, changes, expected };
}

export async function runGolden({ only, full = false } = {}) {
  const prevCwd = process.cwd();
  const work = mkdtempSync(join(tmpdir(), 'pagebolt-golden-'));
  process.chdir(work);
  const cwd = process.cwd();
  const results = {};
  try {
    for (const s of SCENARIOS) {
      if (only && !only.includes(s.name)) continue;
      const saved = {};
      for (const [k, v] of Object.entries(s.env || {})) { saved[k] = process.env[k]; process.env[k] = v; }
      if (!s.env || !('ELEVENLABS_API_KEY' in s.env)) { saved.ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY; delete process.env.ELEVENLABS_API_KEY; }
      const realNow = Date.now;
      let offset = 0;
      const state = { n: 0, advance: (ms) => { offset += ms; } };
      if (s.clock) Date.now = () => realNow() + offset;
      try {
        await withClient((call) => s.handler(call, state), async (client) => {
          results[s.name] = normalise(await runScenarioCalls(s, client, { full }), cwd);
        });
      } finally {
        Date.now = realNow;
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      }
    }
  } finally {
    process.chdir(prevCwd);
    rmSync(work, { recursive: true, force: true });
  }
  return results;
}

/** tools/list, prompts/list, resources/list exactly as a client sees them. */
export async function listEverything() {
  let out;
  await withClient(() => { throw new Error('no HTTP expected'); }, async (client) => {
    const tools = (await client.listTools()).tools;
    const prompts = (await client.listPrompts()).prompts;
    const resources = (await client.listResources()).resources;
    out = { tools, prompts, resources };
  });
  return out;
}
