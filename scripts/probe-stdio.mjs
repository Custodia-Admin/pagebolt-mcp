#!/usr/bin/env node
// Stdio compatibility probe: spawns an MCP server entry point over stdio
// against a local stand-in PageBolt API and records, for every tool, what a
// tools/call with the `arguments` member OMITTED returns, what a call with an
// explicit empty object returns, and which HTTP requests each one caused.
// Prompts are probed the same way (prompts/get without `arguments`).
//
//   PATH=/usr/bin:$PATH node scripts/probe-stdio.mjs <path/to/src/index.mjs> <out.json>
//
// Used to record the "omitted arguments" golden scenario from base commit
// 31fb519 (SDK 1.26.0): run it once against a detached checkout of 31fb519 and
// once against this tree, then compare. Never talks to pagebolt.dev.
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnServer, startStubApi } from '../test/helpers/stdio-client.mjs';

const entry = resolve(process.argv[2] || 'src/index.mjs');
const out = process.argv[3] ? resolve(process.argv[3]) : null;

const stub = await startStubApi((req, res) => {
  res.writeHead(200, { 'content-type': req.url === '/llms-full.txt' ? 'text/plain' : 'application/json' });
  res.end(req.url === '/llms-full.txt' ? '# stub' : '{}');
});
const work = mkdtempSync(join(tmpdir(), 'pagebolt-probe-'));
const srv = spawnServer({ entry, cwd: work, env: { PAGEBOLT_API_KEY: 'pf_test_key', PAGEBOLT_BASE_URL: stub.url, ELEVENLABS_API_KEY: '' } });
const record = { entry, sdk: null, tools: {}, toolsEmptyObject: {}, prompts: {} };
try {
  const init = await srv.initialize();
  record.server = init.result && init.result.serverInfo;
  const tools = (await srv.request('tools/list', {})).result.tools.map((t) => t.name).sort();
  const shape = (m) => ('result' in m ? { content: m.result.content, isError: m.result.isError === true } : { thrown: { code: m.error.code, message: m.error.message } });
  for (const name of tools) {
    let before = stub.requests.length;
    const omitted = await srv.request('tools/call', { name }, { timeoutMs: 20_000 });
    record.tools[name] = { ...shape(omitted), http: stub.requests.slice(before).map((r) => `${r.method} ${r.url}`) };
    before = stub.requests.length;
    const empty = await srv.request('tools/call', { name, arguments: {} }, { timeoutMs: 20_000 });
    record.toolsEmptyObject[name] = { ...shape(empty), http: stub.requests.slice(before).map((r) => `${r.method} ${r.url}`) };
  }
  const prompts = (await srv.request('prompts/list', {})).result.prompts.map((p) => p.name).sort();
  for (const name of prompts) {
    const r = await srv.request('prompts/get', { name });
    record.prompts[name] = 'result' in r ? { messages: r.result.messages } : { thrown: { code: r.error.code, message: r.error.message } };
  }
  const ping = await srv.request('ping', {});
  record.pingAfter = 'result' in ping;
} finally {
  await srv.close();
  await stub.close();
  rmSync(work, { recursive: true, force: true });
}
const json = JSON.stringify(record, null, 2) + '\n';
if (out) writeFileSync(out, json);
const http = Object.entries(record.tools).filter(([, v]) => v.http.length).map(([k, v]) => `${k}: ${v.http.join(', ')}`);
console.log(`probed ${Object.keys(record.tools).length} tools, ${Object.keys(record.prompts).length} prompts via stdio (${entry})`);
console.log(`omitted arguments -> HTTP requests: ${http.length ? http.join('; ') : 'none'}`);
