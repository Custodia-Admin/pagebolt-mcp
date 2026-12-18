#!/usr/bin/env node

/**
 * PageBolt MCP Server — stdio CLI (`npx pagebolt-mcp`).
 *
 * A Model Context Protocol (MCP) server that exposes PageBolt's API as tools
 * for AI coding assistants (Claude, Cursor, Windsurf, Cline). The tools, their
 * schemas and behaviour live in ./server.mjs (also exported as
 * `pagebolt-mcp/server`); this file only reads the environment, builds the
 * server and connects it to stdio.
 *
 * Get your free API key at https://pagebolt.dev
 *
 * Configuration (environment variables):
 *   PAGEBOLT_API_KEY   — Required. Your PageBolt API key.
 *   PAGEBOLT_BASE_URL  — Optional. Defaults to https://pagebolt.dev
 *   ELEVENLABS_API_KEY — Optional. Your own ElevenLabs key for narration (read per call).
 */

import { createPageboltServer, PKG_VERSION } from './server.mjs';
import { PageBoltStdioTransport } from './stdio-transport.mjs';

export { PKG_VERSION };

// ─── Configuration ───────────────────────────────────────────────
const API_KEY = process.env.PAGEBOLT_API_KEY;
const BASE_URL = process.env.PAGEBOLT_BASE_URL;

// ─── Smithery sandbox export ─────────────────────────────────────
export function createSandboxServer() {
  return createPageboltServer({ apiKey: API_KEY, baseUrl: BASE_URL, mode: 'stdio' });
}

// ─── Start ──────────────────────────────────────────────────────
async function main() {
  const server = createSandboxServer();
  // Not the SDK's StdioServerTransport: SDK >= 1.30 closes it once an incoming
  // message passes 10 MiB, while 1.17.1 (SDK 1.26) read messages of any size.
  // src/stdio-transport.mjs has no size limit, drains on stdin EOF and
  // survives EPIPE (see there).
  const transport = new PageBoltStdioTransport();
  await server.connect(transport);
}

// Auto-start over stdio when run as the CLI entry point. Tests import this
// module to exercise the tool handlers in-process and set
// PAGEBOLT_MCP_NO_AUTOSTART=1 to skip connecting a stdio transport.
if (process.env.PAGEBOLT_MCP_NO_AUTOSTART !== '1') {
  main();
}
