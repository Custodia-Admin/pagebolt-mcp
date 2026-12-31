// act_on_page in 1.17.2: one request per call. After an error: the API's own
// message, then always the same sentence. Real server process, real HTTP (wire
// counts: act-wire).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SERVER_ENTRY, startStubApi, withStdioServer } from './helpers/stdio-client.mjs';

const ARGS = { url: 'https://example.com', goal: 'Find pricing' };
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const AFTER = 'Do not call act_on_page again automatically. If the message above does not say what was charged, the run may have started and may be charged: check the target and your usage, then ask the user.';
const UNREADABLE = 'PageBolt answered HTTP 200, but the answer could not be read.';
const json = (status, body, headers = {}) => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
const html = (status) => (_req, res) => { res.writeHead(status, { 'content-type': 'text/html' }); res.end('<h1>Gateway</h1>'); };
const api = (status, error, more = {}) => [json(status, { error, ...more }), `PageBolt API error (${status}): ${error}${more.code ? ` [${more.code}]` : ''}${more.hint ? ` Hint: ${more.hint}` : ''}`];

const TIMEOUT = 'The run took longer than 110 seconds. It was stopped.';
// name: [answer, the whole first text after "Act error: "]
const ERRORS = {
  '504, charged': api(504, `${TIMEOUT} Completed work was charged, including the current model turn.`, { code: 'request_timeout' }),
  '504, refunded': api(504, `${TIMEOUT} Nothing was charged.`, { code: 'request_timeout' }),
  '504, charge not known': api(504, `${TIMEOUT} Check your usage for the final charge.`, { code: 'request_timeout' }),
  '504, charge and a retry hint': api(504, 'Completed work was charged. Try again in a minute. Contact support if this continues.', { hint: 'Retry later.' }),
  '503, about two runs': api(503, 'Completed work was charged on the previous run. For this request: Nothing was charged.'),
  '504, negated': api(504, 'We could not confirm whether Completed work was charged.'),
  '502, lost browser': api(502, 'The browser session was interrupted. This is usually transient \u2014 retry the request.', { code: 'browser_session_lost' }),
  '400': api(400, 'maxSteps must be a positive safe integer in the JSON body.', { type: 'validation_error' }),
  '400 from a proxy': api(400, 'Failed to decode upstream response'),
  '401': api(401, 'Invalid API key.'),
  '402, free sessions used': api(402, "You've used all 3.", { code: 'agent_trial_used' }),
  '403': api(403, 'Verify your email.', { hint: 'Verify your email in the dashboard.' }),
  '429, too many runs': api(429, 'Wait for a run to finish and try again. Nothing was charged.', { code: 'act_concurrency' }),
  '429 from a proxy': api(429, 'Exceeded response bandwidth after forwarding the request.'),
  '504 page': [html(504), 'PageBolt API error (504): HTTP 504 Gateway Timeout'],
  '500, error is an object': [json(500, { error: { message: 'boom' }, code: 'x' }), 'PageBolt API error (500): {"error":{"message":"boom"},"code":"x"}'],
  '500, code and hint are objects': [json(500, { error: 'boom', code: {}, hint: ['x'] }), 'PageBolt API error (500): {"error":"boom","code":{},"hint":["x"]}'],
  '200, not JSON': [html(200), UNREADABLE],
  '200, breaks off': [(_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"status":"succ'); setTimeout(() => res.socket.destroy(), 30); }, UNREADABLE],
  '204': [(_req, res) => { res.writeHead(204); res.end(); }, UNREADABLE.replace('200', '204')],
};
const run = { status: 'succeeded', steps_taken: 1 };
for (const bad of [null, [], 'x', { unexpected: true }, { steps_taken: 1 }, { status: 'succeeded' },
  ...['', ' ', 1, {}, null].map((status) => ({ ...run, status })),
  ...[-1, 1.5, '1', {}, null].map((steps) => ({ ...run, steps_taken: steps }))]) {
  ERRORS[`200, ${JSON.stringify(bad)}`] = [json(200, bad), UNREADABLE];
}

const texts = (r) => r.content.map((c) => c.text);
/** One tool call against a real API stand-in: { r, sent } */
async function call(answer, name, args, env = {}) {
  let out;
  await withStdioServer(answer, async (srv, stub) => {
    const { result } = await srv.request('tools/call', { name, arguments: args }, { timeoutMs: 15_000 });
    out = { r: result, sent: stub.requests.map((q) => `${q.method} ${q.url}`) };
  }, { env });
  return out;
}

for (const [label, [answer, said]] of Object.entries(ERRORS)) {
  test(`act: HTTP ${label}: one request, the message unchanged, then the fixed sentence`, async () => {
    const { r, sent } = await call(answer, 'act_on_page', ARGS);
    assert.deepEqual(sent, ['POST /api/v1/act']);
    assert.equal(r.isError, true);
    assert.deepEqual(texts(r), [`Act error: ${said}`, AFTER]);
  });
}

test('act: no answer before the 120 s deadline, or an error body that stalls', async () => {
  const fast = 'const t = setTimeout; globalThis.setTimeout = (f, ms, ...a) => t(f, ms === 120000 ? 300 : ms, ...a);';
  const env = { NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(fast)}` };
  const hang = await call(() => {}, 'act_on_page', ARGS, env);
  assert.deepEqual(hang.sent, ['POST /api/v1/act']);
  assert.deepEqual(texts(hang.r), ['Act error: PageBolt API error: request timed out after 120s. The target site may be slow or unresponsive.', AFTER]);
  const stall = await call((_req, res) => { res.writeHead(503, { 'content-type': 'application/json' }); res.write('{'); }, 'act_on_page', ARGS, env);
  assert.deepEqual(texts(stall.r), ['Act error: PageBolt API error (503): HTTP 503 Service Unavailable', AFTER]);
});

test('act: without a key nothing is sent, and the message stays plain', async () => {
  const noKey = await call(json(200, {}), 'act_on_page', ARGS, { PAGEBOLT_API_KEY: '' });
  assert.deepEqual(noKey.sent, []);
  assert.deepEqual(texts(noKey.r), ['Act error: PAGEBOLT_API_KEY environment variable is required. Get your free API key at https://pagebolt.dev']);
});

test('act: a long error reaches the SDK client, which reads 10 MB per message', { timeout: 120_000 }, async () => {
  const MAX = 10 * 1024 * 1024;
  const PREFIX = 'Act error: PageBolt API error (500): ';
  let error;
  const stub = await startStubApi((req, res) => json(500, { error })(req, res));
  const client = new Client({ name: 'boundary', version: '1' });
  const problems = [];
  client.onerror = (e) => problems.push(String(e).slice(0, 120));
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER_ENTRY], env: { PAGEBOLT_API_KEY: 'k', PAGEBOLT_BASE_URL: stub.url } }));
    for (const [char, count, whole, items] of [
      ['x', 1_000_000, true, 2],
      ['x', MAX - 200, true, 1], // 1.17.1 delivered this one; the sentence does not fit
      ['"', MAX / 2 - 200, true, 1], // two bytes each once escaped
      ['\u20ac', Math.floor(MAX / 3) - 200, true, 1], // three bytes each
      ['x', MAX, false, 2], // here 1.17.1 lost the connection: cut, then the sentence
      ['\u0001', MAX / 4, false, 2], // six bytes each once escaped
    ]) {
      error = char.repeat(count);
      stub.requests.length = 0;
      const r = await client.callTool({ name: 'act_on_page', arguments: ARGS });
      assert.equal(stub.requests.length, 1);
      assert.equal(r.isError, true);
      assert.equal(r.content.length, items, `${count} characters`);
      assert.equal(r.content[0].text === PREFIX + error, whole);
      assert.ok(r.content[0].text.startsWith(PREFIX + error.slice(0, 900_000)));
      if (items === 2) assert.equal(r.content[1].text, AFTER);
      await client.ping();
    }
    assert.deepEqual(problems, []);
  } finally {
    await client.close();
    await stub.close();
  }
});

test('act: a result shows only fields of the right type', async () => {
  const shown = async (body) => {
    const { r } = await call(json(200, body), 'act_on_page', ARGS);
    assert.ok(!r.isError);
    return r.content[0].text.split('----- BEGIN UNTRUSTED PAGE CONTENT -----\n')[1].split('\n----- END')[0].split('\n');
  };
  const base = ['Status: succeeded', 'Steps taken: 1'];
  const usage = { turns: 2, toolCalls: 1, inputTokens: 77, outputTokens: 22, requestsCharged: 3, act_cost: 3, remaining: 90 };
  assert.deepEqual(await shown({ ...run, goal: 'g', summary: 'Done.', events: [{}], usage }),
    ['Status: succeeded', 'Goal: g', 'Steps taken: 1', 'Summary: Done.', 'Usage: 2 planner calls, 77/22 tokens, 3 requests used, 90 remaining.']);
  assert.equal((await shown({ ...run, usage: { ...usage, remaining: null } })).at(-1), 'Usage: 2 planner calls, 77/22 tokens, 3 requests used.');
  assert.equal((await shown({ ...run, usage: { ...usage, turns: 0, act_cost: 0, remaining: 0 } })).at(-1), 'Usage: 0 planner calls, 77/22 tokens, 0 requests used, 0 remaining.');
  assert.equal((await shown({ ...run, usage: { ...usage, turns: {}, outputTokens: null } })).at(-1), 'Usage: 3 requests used, 90 remaining.');
  assert.deepEqual(await shown({ ...run, steps_taken: 0, status: 'failed' }), ['Status: failed', 'Steps taken: 0']);
  for (const wrong of [{}, [], 7, null, 'x']) assert.deepEqual(await shown({ ...run, usage: wrong }), base);
  for (const wrong of [{}, [], 7, null, '']) assert.deepEqual(await shown({ ...run, goal: wrong, summary: wrong }), base);
});

test('act: inputs the API refuses are not offered, and refused before anything is sent', async () => {
  await withStdioServer(json(200, { status: 'succeeded', goal: 'g', steps_taken: 1 }), async (srv, stub) => {
    const { tools } = (await srv.request('tools/list', {})).result;
    const act = tools.find((t) => t.name === 'act_on_page');
    assert.deepEqual(Object.keys(act.inputSchema.properties).sort(), ['goal', 'maxSteps', 'url']);
    for (const key of ['allowedDomains', 'credentials', 'session_id']) {
      for (const value of [null, '', {}, [], ['example.com']]) {
        const { result } = await srv.request('tools/call', { name: 'act_on_page', arguments: { ...ARGS, [key]: value } });
        assert.equal(result.isError, true);
        assert.deepEqual(texts(result), [`MCP error -32602: ${key} is not supported by act_on_page. Nothing was run or charged.`]);
      }
    }
    assert.equal(stub.requests.length, 0);
    assert.ok(!(await srv.request('tools/call', { name: 'act_on_page', arguments: ARGS })).result.isError);
  });
});

test('act: the texts say price, 110 seconds and a summary, and none of the old terms', async () => {
  await withStdioServer(json(200, {}), async (srv) => {
    const act = (await srv.request('tools/list', {})).result.tools.find((t) => t.name === 'act_on_page');
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').split('### `act_on_page`')[1].split('\n### ')[0];
    const { instructions } = srv.messages.find((m) => m.id === 'init').result;
    for (const text of [act.description, readme, instructions]) {
      assert.match(text, /1 request per planning turn/);
      assert.match(text, /\$0\.20 per call including tools/);
      assert.match(text, /110 seconds/);
      assert.match(text, /A new call can start another run; it is not a status check\./);
      assert.doesNotMatch(text, /2 requests base|1 per step|2 \+ 1\/step|structured (\*\*)?trace|returns a trace|always starts/);
    }
    assert.doesNotMatch(act.description + instructions, /allowedDomains|credentials object/);
  });
});

test('initialize and the user agent report the package version, the same as server.json and the lock file', async () => {
  await withStdioServer(json(200, { devices: [] }), async (srv, stub) => {
    await srv.request('tools/call', { name: 'list_devices', arguments: {} });
    assert.equal(stub.requests[0].headers['user-agent'], `pagebolt-mcp/${VERSION}`);
    assert.equal(srv.messages.find((m) => m.id === 'init').result.serverInfo.version, VERSION);
  });
  const read = (f) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
  assert.deepEqual([read('server.json').version, read('server.json').packages[0].version, read('package-lock.json').version, read('package-lock.json').packages[''].version], Array(4).fill(VERSION));
});

test('check_usage on pay as you go shows the count without a limit; plans are unchanged', async () => {
  const payg = await call(json(200, { plan: 'payg', usage: { current: 3, limit: null, remaining: null } }), 'check_usage', {});
  assert.deepEqual(texts(payg.r), ['PageBolt Usage\n  Plan:      payg\n  Used:      3 requests']);
  const paid = await call(json(200, { plan: 'starter', usage: { current: 3, limit: 100, remaining: 97 } }), 'check_usage', {});
  assert.deepEqual(texts(paid.r), ['PageBolt Usage\n  Plan:      starter\n  Used:      3 / 100 requests\n  Remaining: 97\n  Usage:     3%']);
});
