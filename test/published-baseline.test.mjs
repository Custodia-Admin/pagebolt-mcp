// The PUBLISHED npm package pagebolt-mcp@1.17.1 (tarball src = commit
// eeeccbb, 18 tools) as a second compatibility baseline, next to the pinned
// main-branch base 31fb519. npm 1.17.1 declares @modelcontextprotocol/sdk
// ^1.26.0, so what its users run depends on when they installed:
//   - with SDK 1.26.x (older installs): omitted tool `arguments` are refused
//     and prompt validation errors carry the zod issue list as JSON. This
//     server matches that exactly.
//   - with SDK 1.32.x (a fresh install today resolves 1.32.3): the SDK runs a
//     tools/call without `arguments` as `{}` for the six tools whose inputs are
//     all optional, and prompt errors use the SDK's newer text. This server
//     deliberately keeps 1.26's refusal (no silent work) and 1.26's prompt
//     errors: a documented difference; callers send `arguments: {}`.
//
// Runs only when PAGEBOLT_EXTRA_BASES="label=dir,label=dir" names installed
// copies of the npm tarball (dir holds src/index.mjs and node_modules).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { withStdioServer, SERVER_ENTRY } from './helpers/stdio-client.mjs';

const ALL_OPTIONAL = ['check_usage', 'create_og_image', 'create_session', 'list_devices', 'list_jobs', 'list_sessions'];
const PROMPT_CASES = [
  ['capture-page', undefined], ['capture-page', {}], ['capture-page', { url: 'https://example.com', dark_mode: 'yes' }],
  ['record-demo', undefined], ['record-demo', { url: 'https://example.com' }],
  ['audit-page', {}], ['capture-authenticated', { url: 'https://example.com', capture: 'video' }],
  ['capture-page', { url: 'https://example.com' }],
];

const bases = (process.env.PAGEBOLT_EXTRA_BASES || '').split(',').filter(Boolean).map((pair) => {
  const [label, dir] = pair.split('=');
  const entry = join(dir, 'src', 'index.mjs');
  const sdk = JSON.parse(readFileSync(join(dir, 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json'), 'utf8')).version;
  return { label, dir, entry, sdk };
});

const anyJson = (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ plan: 'starter', usage: { current: 1, limit: 2, remaining: 1 }, devices: [], jobs: [], sessions: [], session_id: 's', data: 'UE5H', success: true }));
};

/** Omitted-arguments result and HTTP requests for every tool the server lists. */
async function omittedArgs(entry) {
  const out = {};
  await withStdioServer(anyJson, async (srv, api) => {
    const tools = (await srv.request('tools/list', {})).result.tools.map((t) => t.name);
    for (const name of tools) {
      const before = api.requests.length;
      const r = await srv.request('tools/call', { name }, { timeoutMs: 20_000 });
      out[name] = { answer: r.result ? { content: r.result.content, isError: r.result.isError === true } : { rpcError: r.error }, requests: api.requests.slice(before).map((q) => `${q.method} ${q.url}`) };
    }
  }, { entry });
  return out;
}

async function prompts(entry) {
  const out = [];
  await withStdioServer(anyJson, async (srv) => {
    for (const [name, args] of PROMPT_CASES) {
      const r = await srv.request('prompts/get', { name, ...(args === undefined ? {} : { arguments: args }) });
      out.push(r.error ? { code: r.error.code, message: r.error.message } : { ok: true });
    }
  }, { entry });
  return out;
}

const minor = (v) => Number(v.split('.')[1]);
const isJsonIssueList = (msg) => { try { return Array.isArray(JSON.parse(msg.slice(msg.indexOf(': [') + 2))); } catch { return false; } };

if (bases.length) {
  const headOmitted = await omittedArgs(SERVER_ENTRY);
  const headPrompts = await prompts(SERVER_ENTRY);

  test('this server refuses omitted `arguments` for every tool, with no HTTP request (SDK 1.26 behaviour)', () => {
    for (const [name, r] of Object.entries(headOmitted)) {
      assert.equal(r.answer.isError, true, name);
      assert.deepEqual(r.requests, [], name);
    }
  });

  for (const b of bases) {
    test(`published baseline ${b.label} (SDK ${b.sdk}): omitted tool arguments`, async () => {
      const pub = await omittedArgs(b.entry);
      assert.equal(Object.keys(pub).length, 18, 'npm 1.17.1 lists 18 tools (no list_elevenlabs_voices)');
      const ran = Object.keys(pub).filter((n) => JSON.stringify(pub[n]) !== JSON.stringify(headOmitted[n])).sort();
      if (minor(b.sdk) < 32) {
        assert.deepEqual(ran, [], 'identical refusal for every tool');
      } else {
        // Documented differences: SDK 1.32 runs every call as {}. The six
        // all-optional tools then succeed (this server refuses them); the
        // others are refused by their own handler or by SDK 1.32's schema
        // check with a different text than 1.26's (this server: 1.26's text).
        // No request for any refused call.
        const executed = Object.keys(pub).filter((n) => pub[n].answer.isError !== true).sort();
        assert.deepEqual(executed, ALL_OPTIONAL);
        for (const n of ran.filter((x) => !ALL_OPTIONAL.includes(x))) {
          assert.equal(pub[n].answer.isError, true, n);
          assert.deepEqual(pub[n].requests, [], n);
          assert.notEqual(pub[n].answer.content[0].text, headOmitted[n].answer.content[0].text, n);
        }
      }
    });

    test(`published baseline ${b.label} (SDK ${b.sdk}): prompts/get validation errors`, async () => {
      const pub = await prompts(b.entry);
      if (minor(b.sdk) < 30) {
        assert.deepEqual(headPrompts, pub, 'identical prompt answers and errors');
      } else {
        // Documented difference: same outcomes and codes; SDK 1.30+'s message text.
        assert.deepEqual(headPrompts.map((p) => p.code ?? 'ok'), pub.map((p) => p.code ?? 'ok'));
        for (const [i, p] of pub.entries()) {
          if (p.code !== -32602 || !headPrompts[i].message.includes('Invalid arguments for prompt')) continue;
          assert.ok(isJsonIssueList(headPrompts[i].message), 'this server: zod issue list as JSON');
          assert.ok(!isJsonIssueList(p.message), `published + SDK ${b.sdk}: the newer text (${p.message.slice(0, 80)})`);
        }
      }
    });
  }
} else {
  test('published npm 1.17.1 baselines: set PAGEBOLT_EXTRA_BASES to run', { skip: 'PAGEBOLT_EXTRA_BASES not set' }, () => {});
}
