// One act_on_page call sends at most one POST /api/v1/act, whatever comes back:
// a second request can start, and charge for, a second run. A 503 is no
// exception: the API sends the same "restarting" text before a run starts and
// after it stopped one midway. Real server process, real HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withStdioServer } from './helpers/stdio-client.mjs';
import { withServer, stubApi, reply, textOf } from './helpers/hosted.mjs';

const ARGS = { url: 'https://example.com', goal: 'Find pricing' };
const NOT_RESENT = 'How to fix: PageBolt may have started this run and may charge for it, so it was not sent again. See check_usage before you call act_on_page again.';
const json = (status, body, headers = {}) => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

/** Run one tool call against `answer`; every request is answered the same way. */
async function oneCall(answer, { name = 'act_on_page', args = ARGS, env = {} } = {}) {
  let out;
  await withStdioServer(answer, async (srv, stub) => {
    const r = await srv.request('tools/call', { name, arguments: args }, { timeoutMs: 15_000 });
    out = { result: r.result, text: textOf(r.result), posts: stub.requests.filter((q) => q.method === 'POST').map((q) => q.url) };
  }, { env });
  return out;
}

const STATUSES = [
  [504, json(504, { error: 'The run took longer than 110 seconds. It was stopped. Completed work was charged, including the current model turn.', code: 'request_timeout' })],
  ['504 HTML from a proxy', (_req, res) => { res.writeHead(504, { 'content-type': 'text/html' }); res.end('<h1>Gateway Timeout</h1>'); }],
  [503, json(503, { error: 'The server is restarting. Nothing was charged.' }, { 'retry-after': '1' })],
  [502, json(502, { error: 'bad gateway' })],
  [500, json(500, { error: 'boom' })],
  [429, json(429, { error: 'Rate limit exceeded.', limit: 60, retryAfterMs: 1000 })],
  [402, json(402, { error: 'Insufficient PAYG balance.' })],
];
for (const [label, answer] of STATUSES) {
  test(`stdio act: HTTP ${label} is never resent`, async () => {
    const { result, text, posts } = await oneCall(answer);
    assert.deepEqual(posts, ['/api/v1/act']);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, new RegExp(`^Act error: PageBolt API error \\(${String(label).slice(0, 3)}\\)`));
    assert.doesNotMatch(text, /already retried/);
    if (label !== 402) assert.match(text, /this request was not sent again automatically, because it may start billable work/);
  });
}

const NO_ANSWER = [
  ['the connection breaks before the headers', (req) => { req.socket.destroy(); }],
  ['the connection breaks inside the body', (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"status":"succ'); setTimeout(() => res.socket.destroy(), 30); }],
  ['the answer is not JSON', (_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>ok</h1>'); }],
  ['the deadline passes', () => {}, { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '300' }],
];
for (const [label, answer, env] of NO_ANSWER) {
  test(`stdio act: when ${label}, it is not resent and the caller is told a run may exist`, async () => {
    const { result, posts } = await oneCall(answer, { env });
    assert.deepEqual(posts, ['/api/v1/act']);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^Act error: /);
    assert.deepEqual(result.content.slice(1), [{ type: 'text', text: NOT_RESENT }]);
  });
}

test('stdio act: an error whose body stalls is reported at the request deadline, not after minutes', async () => {
  const { text, posts } = await oneCall((_req, res) => { res.writeHead(503, { 'content-type': 'application/json' }); res.write('{'); }, { env: { PAGEBOLT_MCP_REQUEST_TIMEOUT_MS: '500' } });
  assert.deepEqual(posts, ['/api/v1/act']);
  assert.match(text, /^Act error: PageBolt API error \(503\): HTTP 503/);
});

test('stdio act: without an API key nothing is sent, and the error does not say a run may exist', async () => {
  const { result, posts } = await oneCall(json(200, {}), { env: { PAGEBOLT_API_KEY: '' } });
  assert.deepEqual(posts, []);
  assert.equal(result.content.length, 1);
  assert.match(result.content[0].text, /^Act error: PAGEBOLT_API_KEY environment variable is required/);
});

test('stdio: other tools still retry once', async () => {
  for (const status of [504, 503, 500]) {
    const { posts, text } = await oneCall(json(status, { error: 'x' }), { name: 'observe_page', args: { url: 'https://example.com' } });
    assert.deepEqual(posts, ['/api/v1/observe', '/api/v1/observe'], String(status));
    assert.match(text, /this call was already retried once/);
  }
});

test('stdio act waits at least 115 seconds (the API stops a run after 110)', async (t) => {
  const delays = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => { delays.push(ms); return real(fn, ms, ...rest); });
  let armed;
  await withServer({ mode: 'stdio', handler: () => { armed = [...delays]; return reply({ status: 'succeeded' }); } }, async (client) => {
    delays.length = 0;
    await client.callTool({ name: 'act_on_page', arguments: ARGS }, undefined, { timeout: 600_000 }); // not the client's own 60 s
  });
  assert.ok(armed.length > 0, 'a deadline is armed');
  assert.ok(Math.min(...armed) >= 115_000, `shortest timer: ${Math.min(...armed)} ms`);
});

const RETIRED = /allowedDomains|credentials|session_id|log in/i;
for (const mode of ['stdio', 'hosted']) {
  test(`${mode}: act_on_page offers only the inputs the API accepts`, async () => {
    await withServer({ mode, handler: stubApi() }, async (client) => {
      const { tools } = await client.listTools();
      const act = tools.find((t) => t.name === 'act_on_page');
      assert.deepEqual(Object.keys(act.inputSchema.properties).sort(), ['goal', 'maxSteps', 'url']);
      assert.doesNotMatch(JSON.stringify(act.inputSchema) + act.description, RETIRED);
      assert.match(act.description, /may visit any public host/);
      const lines = client.getInstructions().split('\n').filter((l) => l.startsWith('- Act:'));
      assert.equal(lines.length, 1);
      assert.doesNotMatch(lines[0], RETIRED);
      if (mode === 'stdio') assert.doesNotMatch(tools.find((t) => t.name === 'create_session').description, /act_on_page/);
    });
  });

  // Zod drops unknown inputs silently: without this refusal an old client's
  // allowedDomains would vanish and the run would start without the limit.
  test(`${mode}: an old client that still sends a removed input is refused before anything is sent`, async () => {
    await withServer({ mode, handler: stubApi() }, async (client, calls) => {
      for (const [key, value] of [['allowedDomains', ['example.com']], ['allowedDomains', []], ['credentials', { username: 'u', password: 'canary-pass' }], ['session_id', 'ses_1']]) {
        const r = await client.callTool({ name: 'act_on_page', arguments: { ...ARGS, [key]: value } });
        assert.equal(r.isError, true);
        assert.equal(textOf(r), `MCP error -32602: ${key} is not supported by act_on_page. Nothing was run or charged.`);
        assert.equal(calls.length, 0);
      }
      const ok = await client.callTool({ name: 'act_on_page', arguments: { ...ARGS, maxSteps: 3 } });
      assert.ok(!ok.isError);
      assert.deepEqual(calls.map((c) => c.body), [{ ...ARGS, maxSteps: 3 }]);
    });
  });

  test(`${mode}: the usage line shows the API's numbers, never undefined or null`, async () => {
    const line = async (usage) => {
      let text;
      await withServer({ mode, handler: () => reply({ status: 'succeeded', goal: 'g', steps_taken: 1, usage }) }, async (client) => {
        text = textOf(await client.callTool({ name: 'act_on_page', arguments: ARGS }));
      });
      assert.doesNotMatch(text, /undefined|null/);
      return text.split('\n').find((l) => l.startsWith('Usage:'));
    };
    // The shape the API sends (agent.js usage + act_cost and remaining).
    const real = { inputTokens: 77, outputTokens: 22, turns: 2, toolCalls: 1, requestsCharged: 3, act_cost: 3, remaining: 90 };
    assert.equal(await line(real), 'Usage: 2 planner calls, 77/22 tokens, cost 3 requests, 90 remaining.');
    // PAYG has no monthly limit: Infinity travels as null.
    assert.equal(await line({ ...real, remaining: null }), 'Usage: 2 planner calls, 77/22 tokens, cost 3 requests.');
    // Fields an answer does not carry are dropped.
    assert.equal(await line({ act_cost: 3, remaining: 9 }), 'Usage: cost 3 requests, 9 remaining.');
    // The older shape keeps its text.
    assert.equal(await line({ plannerCalls: 3, inputTokens: 1200, outputTokens: 300, act_cost: 5, remaining: 90 }), 'Usage: 3 planner calls, 1200/300 tokens, cost 5 requests, 90 remaining.');
  });
}

test('README says what act does with removed inputs and that it is never resent', () => {
  const section = readFileSync(new URL('../README.md', import.meta.url), 'utf8').split('### `act_on_page`')[1].split('\n### ')[0];
  assert.match(section, /sends one request to pagebolt\.dev/);
  assert.match(section, /Not supported:\*\* `allowedDomains`, `credentials` and `session_id`/);
  assert.doesNotMatch(section, /still list some of them/);
});
