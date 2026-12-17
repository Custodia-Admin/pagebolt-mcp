#!/usr/bin/env node
// Local stand-in for the PageBolt API, for manual runs of the MCP server
// (e.g. with the MCP Inspector) without touching production:
//
//   PATH=/usr/bin:$PATH node scripts/stub-api.mjs 8787 &
//   PAGEBOLT_API_KEY=pf_test_dummy PAGEBOLT_BASE_URL=http://127.0.0.1:8787 \
//     npx @modelcontextprotocol/inspector --cli node src/index.mjs --method tools/list
//
// Answers a few read-only endpoints with canned data; everything else is 404.
import { createServer } from 'node:http';

const port = Number(process.argv[2] || 8787);
const routes = {
  'GET /api/v1/usage': { plan: 'starter', usage: { current: 42, limit: 5000, remaining: 4958 } },
  'GET /api/v1/devices': { devices: [{ id: 'iphone_14_pro', name: 'iPhone 14 Pro', width: 393, height: 852, deviceScaleFactor: 3, mobile: true }] },
  'GET /api/v1/jobs': { jobs: [] },
  'GET /api/v1/sessions': { sessions: [] },
};

createServer((req, res) => {
  const key = `${req.method} ${req.url.split('?')[0]}`;
  if (req.url === '/llms-full.txt') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('# PageBolt API (stub)\n');
    return;
  }
  if (req.headers['x-api-key'] !== 'pf_test_dummy') {
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Invalid API key.' }));
    return;
  }
  const body = routes[key];
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body || { error: `stub: no route for ${key}` }));
}).listen(port, '127.0.0.1', () => console.error(`stub PageBolt API on http://127.0.0.1:${port}`));
