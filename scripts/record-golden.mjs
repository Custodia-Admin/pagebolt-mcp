#!/usr/bin/env node
// Record the golden compatibility fixtures from the CURRENT source tree.
//
//   PATH=/usr/bin:$PATH node scripts/record-golden.mjs [outDir]
//
// Writes <outDir>/golden-content.json (tools/call content, prompts/get
// messages, resources/read contents for every scenario in
// test/helpers/golden-scenarios.mjs) and <outDir>/listing.json (tools/list,
// prompts/list, resources/list). The committed fixtures in test/fixtures/ were
// recorded on base commit 31fb519 (SDK 1.26.0) BEFORE any source change, and
// must never be re-recorded from a later tree: they are the compatibility
// contract for the paying customer's scripts.
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTestEnv } from '../test/helpers/harness.mjs';

setTestEnv();
const { runGolden, listEverything } = await import('../test/helpers/golden-runner.mjs');
const outDir = resolve(process.argv[2] || 'test/fixtures');
mkdirSync(outDir, { recursive: true });
const golden = await runGolden();
writeFileSync(resolve(outDir, 'golden-content.json'), JSON.stringify(golden, null, 2) + '\n');
const listing = await listEverything();
writeFileSync(resolve(outDir, 'listing.json'), JSON.stringify(listing, null, 2) + '\n');
console.log(`recorded ${Object.keys(golden).length} scenarios, ${listing.tools.length} tools -> ${outDir}`);
