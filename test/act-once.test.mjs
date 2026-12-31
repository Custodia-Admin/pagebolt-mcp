// act_on_page in 1.17.2: one request per call, and an honest answer about the
// run after an error. Real server process, real HTTP (wire counts: act-wire).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withStdioServer } from './helpers/stdio-client.mjs';

const ARGS = { url: 'https://example.com', goal: 'Find pricing' };
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const tail = (check) => ` Do not call act_on_page again automatically. Check ${check}, then ask the user before starting another run.`;
const UNKNOWN = `This run may have started and may be charged.${tail('the target and billing')}`;
const CHARGED = `This run started, and completed work was charged.${tail('the target')}`;
const FREE = `This run may have started. Nothing was charged.${tail('the target')}`;
const json = (status, body, headers = {}) => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

const TIMEOUT = 'The run took longer than 110 seconds. It was stopped.';
const html = (status) => (_req, res) => { res.writeHead(status, { 'content-type': 'text/html' }); res.end('<h1>Gateway</h1>'); };
// [name, answer, the API's own words (first item), what follows; null = nothing about a run]
const ANSWERS = [
  ['504, charged', json(504, { error: `${TIMEOUT} Completed work was charged, including the current model turn.`, code: 'request_timeout' }), /\(504\): .*Completed work was charged, including the current model turn\./, CHARGED],
  ['504, refunded', json(504, { error: `${TIMEOUT} Nothing was charged.`, code: 'request_timeout' }), /\(504\): .*Nothing was charged\./, FREE],
  ['504, charge not known', json(504, { error: `${TIMEOUT} Check your usage for the final charge.`, code: 'request_timeout' }), /\(504\): .*final charge\./, UNKNOWN],
  ['504 from a proxy', html(504), /\(504\): HTTP 504/, UNKNOWN],
  ['503 restart, refunded', json(503, { error: 'The server is restarting. Nothing was charged.' }, { 'retry-after': '1' }), /\(503\): .*Nothing was charged\./, FREE],
  ['503 restart, no refund stated', json(503, { error: 'The server is restarting.' }), /\(503\): .*restarting\./, UNKNOWN],
  ['502 after a lost browser', json(502, { error: 'The browser session was interrupted. This is usually transient \u2014 retry the request.', code: 'browser_session_lost' }), /\(502\): .*interrupted\./, UNKNOWN],
  ['504 with a retry hint', json(504, { error: 'The target site timed out.', code: 'target_timeout', hint: 'Retry later or try a different URL on the same site.' }), /\(504\): .*timed out\./, UNKNOWN],
  ['500', json(500, { error: 'boom' }), /\(500\): .*boom/, UNKNOWN],
  ['400 from inside a run', json(400, { error: 'Could not find the requested element on the page.', code: 'selector_not_found' }), /\(400\)/, UNKNOWN],
  ['429 from a proxy', html(429), /\(429\)/, UNKNOWN],
  ['200 with another shape', json(200, { unexpected: true }), /answered HTTP 200, but the answer is not a run result\./, UNKNOWN],
  ['200 with an array', json(200, []), /not a run result/, UNKNOWN],
  ['200 with null', json(200, null), /not a run result/, UNKNOWN],
  ['200 without a goal', json(200, { status: 'succeeded', steps_taken: 1 }), /not a run result/, UNKNOWN],
  ['200 with a broken item in it', json(200, { status: 'succeeded', goal: 'g', steps_taken: 1, trace: [null] }), /./, UNKNOWN],
  ['200 that is not JSON', html(200), /answered HTTP 200, but the answer could not be read\./, UNKNOWN],
  ['200 that breaks off', (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"status":"succ'); setTimeout(() => res.socket.destroy(), 30); }, /could not be read/, UNKNOWN],
  ['204', (_req, res) => { res.writeHead(204); res.end(); }, /answered HTTP 204/, UNKNOWN],
  // Refused before a run: no word about one.
  ['400', json(400, { error: 'maxSteps must be a positive safe integer in the JSON body.', type: 'validation_error' }), /\(400\)/, null],
  ['401', json(401, { error: 'Invalid API key.' }), /\(401\)/, null],
  ['402', json(402, { error: 'Insufficient PAYG balance.' }), /\(402\)/, null],
  ['402, free sessions used', json(402, { error: "You've used all 3.", code: 'agent_trial_used' }), /\(402\)/, null],
  ['403', json(403, { error: 'Verify your email.' }), /\(403\)/, null],
  ['429', json(429, { error: 'Rate limit exceeded.', limit: 60, retryAfterMs: 1000 }), /\(429\)/, null],
  ['429, too many runs', json(429, { code: 'act_concurrency', error: 'Your account can have 1 Act run at a time. Wait for a run to finish and try again. Nothing was charged.' }), /\(429\).*Wait for a run to finish/, null],
];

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

for (const [label, answer, said, advice] of ANSWERS) {
  test(`act: HTTP ${label}: one request, the facts first, then what to do`, async () => {
    const { r, sent } = await call(answer, 'act_on_page', ARGS);
    assert.deepEqual(sent, ['POST /api/v1/act']);
    assert.equal(r.isError, true);
    const [first, ...rest] = texts(r);
    assert.match(first, /^Act error: /);
    assert.match(first, said);
    assert.deepEqual(rest, advice === null ? [] : [advice]);
    if (!label.startsWith('429')) assert.doesNotMatch(texts(r).join(), /undefined|try again|retry|in a minute/i);
  });
}

test('act: no answer before the 120 s deadline, or an error body that stalls', async () => {
  const fast = 'const t = setTimeout; globalThis.setTimeout = (f, ms, ...a) => t(f, ms === 120000 ? 300 : ms, ...a);';
  const env = { NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(fast)}` };
  const hang = await call(() => {}, 'act_on_page', ARGS, env);
  assert.deepEqual(hang.sent, ['POST /api/v1/act']);
  assert.deepEqual(texts(hang.r), ['Act error: PageBolt API error: request timed out after 120s. The target site may be slow or unresponsive.', UNKNOWN]);
  const stall = await call((_req, res) => { res.writeHead(503, { 'content-type': 'application/json' }); res.write('{'); }, 'act_on_page', ARGS, env);
  assert.deepEqual(texts(stall.r), ['Act error: PageBolt API error (503): HTTP 503 Service Unavailable', UNKNOWN]);
});

test('act: nothing sent (no key, nothing listening) says nothing about a run', async () => {
  const noKey = await call(json(200, {}), 'act_on_page', ARGS, { PAGEBOLT_API_KEY: '' });
  assert.deepEqual(noKey.sent, []);
  assert.deepEqual(texts(noKey.r), ['Act error: PAGEBOLT_API_KEY environment variable is required. Get your free API key at https://pagebolt.dev']);
  const { createServer } = await import('node:net');
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const down = await call(json(200, {}), 'act_on_page', ARGS, { PAGEBOLT_BASE_URL: `http://127.0.0.1:${port}` });
  assert.deepEqual(texts(down.r), ['Act error: PageBolt API error: could not connect to PageBolt (ECONNREFUSED). Nothing was sent, so no run started.']);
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

test('act: price, 110 seconds, and no trace of the old terms', async () => {
  await withStdioServer(json(200, {}), async (srv) => {
    const act = (await srv.request('tools/list', {})).result.tools.find((t) => t.name === 'act_on_page');
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').split('### `act_on_page`')[1].split('\n### ')[0];
    const { instructions } = srv.messages.find((m) => m.id === 'init').result;
    for (const text of [act.description, readme, instructions]) {
      assert.match(text, /1 request per planning turn/);
      assert.match(text, /\$0\.20 per call including tools/);
      assert.match(text, /110 seconds/);
      assert.doesNotMatch(text, /2 requests base|1 per step|2 \+ 1\/step/);
    }
    assert.doesNotMatch(act.description + instructions, /allowedDomains|credentials object/);
  });
});

test('initialize reports the package version, the same as server.json and the lock file', async () => {
  await withStdioServer(json(200, {}), async (srv) => {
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
