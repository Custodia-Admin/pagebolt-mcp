// Release metadata must agree: package.json version, both server.json version
// fields, the version the MCP server reports in initialize, and the HTTP
// user agent it sends to PageBolt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTestEnv, withClient, jsonResponse } from './helpers/harness.mjs';

setTestEnv();
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const serverJson = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));

test('package.json, server.json (top level + npm package) and initialize agree on the version', async () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(serverJson.version, pkg.version, 'server.json version');
  const npmPkg = serverJson.packages.find((p) => p.registryType === 'npm');
  assert.equal(npmPkg.identifier, pkg.name);
  assert.equal(npmPkg.version, pkg.version, 'server.json packages[npm].version');
  assert.equal(serverJson.name, pkg.mcpName, 'server.json name vs package.json mcpName');
  const { PKG_VERSION } = await import('../src/index.mjs');
  assert.equal(PKG_VERSION, pkg.version);
  await withClient(() => jsonResponse({}), async (client) => {
    const info = client.getServerVersion();
    assert.equal(info.name, 'pagebolt');
    assert.equal(info.version, pkg.version);
    assert.equal(info.title, 'PageBolt');
  });
});

test('the PageBolt user agent carries the package version', async () => {
  await withClient(() => jsonResponse({ plan: 'free', usage: { current: 0, limit: 100, remaining: 100 } }), async (client, calls) => {
    await client.callTool({ name: 'check_usage', arguments: {} });
    assert.equal(calls[0].headers['user-agent'], `pagebolt-mcp/${pkg.version}`);
  });
});
