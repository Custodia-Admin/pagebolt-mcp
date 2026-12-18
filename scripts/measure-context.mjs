#!/usr/bin/env node
// Measure what the server costs a client's context window:
//   PATH=/usr/bin:$PATH node scripts/measure-context.mjs
// Prints chars and an approximate token count (chars / 4; no tokenizer
// dependency) for the initialize instructions, tools/list, prompts/list and
// each tool definition. Read-only; makes no HTTP calls.
import { setTestEnv } from '../test/helpers/harness.mjs';

setTestEnv();
const { createSandboxServer } = await import('../src/index.mjs');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

const server = createSandboxServer();
const [ct, st] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'measure', version: '0' });
await Promise.all([server.connect(st), client.connect(ct)]);

const tok = (n) => Math.round(n / 4);
const row = (label, chars) => console.log(`${label.padEnd(28)} ${String(chars).padStart(7)} chars  ~${String(tok(chars)).padStart(6)} tokens`);

const instructions = client.getInstructions() || '';
const { tools } = await client.listTools();
const { prompts } = await client.listPrompts();
const toolsJson = JSON.stringify({ tools });
row('instructions', instructions.length);
row('tools/list (JSON)', toolsJson.length);
row('  of which descriptions', tools.reduce((n, t) => n + (t.description || '').length, 0));
row('  of which outputSchemas', tools.reduce((n, t) => n + (t.outputSchema ? JSON.stringify(t.outputSchema).length : 0), 0));
row('prompts/list (JSON)', JSON.stringify({ prompts }).length);
row('TOTAL instr+tools', instructions.length + toolsJson.length);
if (process.argv.includes('--per-tool')) {
  for (const t of tools) row(`  ${t.name}`, JSON.stringify(t).length);
}
await client.close();
await server.close();
