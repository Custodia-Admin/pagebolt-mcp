// Shared test harness: an in-memory MCP client/server pair with the PageBolt
// HTTP layer (global fetch) mocked. Import this module only from test files
// that have already set PAGEBOLT_MCP_NO_AUTOSTART=1 (or call loadServer()).
//
// Note: `node --test` also executes every .mjs file under test/, so this
// module must stay side-effect free (exports only).

export function setTestEnv() {
  process.env.PAGEBOLT_MCP_NO_AUTOSTART = '1';
  process.env.PAGEBOLT_API_KEY = 'pf_test_key';
  process.env.PAGEBOLT_BASE_URL = 'https://pagebolt.dev';
}

export async function loadServer() {
  setTestEnv();
  const { createSandboxServer } = await import('../../src/index.mjs');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  return { createSandboxServer, Client, InMemoryTransport };
}

export function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => Buffer.from(JSON.stringify(body)),
  };
}

export function bytesResponse(buffer, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    headers: { get: () => null },
    arrayBuffer: async () => buffer,
    json: async () => { throw new Error('not json'); },
    text: async () => buffer.toString(),
  };
}

export const textOf = (r) => (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

/**
 * Connect a fresh client/server pair. `handler(call)` receives
 * { url, method, body, headers, rawBody, signal } and returns a fake Response.
 * `fn(client, calls)` runs the test. `clientOptions` go to the MCP Client.
 */
export async function withClient(handler, fn, { clientCapabilities = {} } = {}) {
  const { createSandboxServer, Client, InMemoryTransport } = await loadServer();
  const prevFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options = {}) => {
    let body;
    if (options.body) { try { body = JSON.parse(options.body); } catch { body = options.body; } }
    const call = {
      url: String(url),
      method: options.method || 'GET',
      body,
      headers: options.headers || {},
      rawBody: options.body || '',
      signal: options.signal,
    };
    calls.push(call);
    return handler(call);
  };
  const server = createSandboxServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' }, { capabilities: clientCapabilities });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    await fn(client, calls);
  } finally {
    global.fetch = prevFetch;
    await client.close();
    await server.close();
  }
}
