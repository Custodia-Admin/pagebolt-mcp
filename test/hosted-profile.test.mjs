// P07: the hosted mode profile (createPageboltServer({ mode: 'hosted' })),
// acceptance items 1 and 4-11. Attacks (items 2, 3 and smuggled arguments)
// are in hosted-attack.test.mjs.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPageboltServer } from '../src/server.mjs';
import { createHttpClient } from '../src/http.mjs';
import { hostedTimeoutMs, hostedHttpPolicy, idempotencyKeyFor, HOSTED_MAX_WAIT_S, HOSTED_MAX_RESPONSE_BYTES } from '../src/modes/hosted.mjs';
import { formatBytes } from '../src/delivery/hosted.mjs';

// Review round 2: the default message budget (900,000 bytes) carries this much image/PDF inline.
const DEFAULT_MESSAGE_BYTES = 900_000;
const inlineCapacityBytes = (budget) => Math.floor(budget / 4) * 3;
import { withServer, stubApi, reply, textOf, HOSTED_CALLS, HOSTED_KEY } from './helpers/hosted.mjs';

const STEPS = [{ action: 'navigate', url: 'https://example.com' }];

// ─── 1. Tool list ─────────────────────────────────────────────────
test('1: hosted tools/list: no saveTo, async, pollTimeoutMs, session_id or elevenlabs apiKey anywhere; no session tools; strict schemas', async () => {
  await withServer({ handler: stubApi() }, async (client) => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    assert.deepEqual(names, HOSTED_CALLS.map(([n]) => n), 'hosted tool set (in registration order)');
    const json = JSON.stringify(tools.map((t) => t.inputSchema));
    for (const banned of ['"saveTo"', '"async"', '"pollTimeoutMs"', '"session_id"', '"apiKey"']) {
      assert.ok(!json.includes(banned), `${banned} appears in a hosted input schema`);
    }
    for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false, `${t.name}: schema is not strict`);
    const rv = tools.find((t) => t.name === 'record_video');
    assert.equal(rv.inputSchema.properties.audioGuide.additionalProperties, false);
    assert.equal(rv.inputSchema.properties.audioGuide.properties.elevenlabs.additionalProperties, false);
    assert.equal(rv.inputSchema.properties.wait_s.maximum, HOSTED_MAX_WAIT_S);
    const gj = tools.find((t) => t.name === 'get_job');
    assert.equal(gj.inputSchema.properties.wait_s.maximum, HOSTED_MAX_WAIT_S);
    for (const t of tools) assert.doesNotMatch(t.description, /saves? to disk|saveTo|ELEVENLABS_API_KEY|env var/i, `${t.name}: stdio-only wording`);
  });
});

// Review round 1, MUST 3: nested objects are strict too (export_sequence
// accepted audioGuide.elevenlabs.apiKey and stripped it silently).
/**
 * Walk the registered zod input schemas (the JSON Schema cannot tell a
 * stripping object from a strict one: both print additionalProperties:false).
 * Returns every object that is not strict. Passthrough objects are listed
 * separately (allowed only for the cookie object, forwarded as in stdio).
 */
function nonStrict(schema, path, out) {
  if (!schema || !schema._def) return out;
  const d = schema._def;
  switch (d.typeName) {
    case 'ZodObject':
      if (d.unknownKeys === 'passthrough') out.passthrough.push(path);
      else if (d.unknownKeys !== 'strict') out.loose.push(path);
      for (const [k, v] of Object.entries(d.shape())) nonStrict(v, `${path}.${k}`, out);
      return out;
    case 'ZodOptional': case 'ZodNullable': case 'ZodDefault': return nonStrict(d.innerType, path, out);
    case 'ZodArray': return nonStrict(d.type, `${path}[]`, out);
    case 'ZodUnion': d.options.forEach((o, i) => nonStrict(o, `${path}|${i}`, out)); return out;
    case 'ZodRecord': return nonStrict(d.valueType, `${path}{}`, out);
    case 'ZodEffects': return nonStrict(d.schema, path, out);
    default: return out;
  }
}

test('1: every nested object in every hosted input schema is strict (only the cookie object passes extra fields through)', () => {
  const srv = createPageboltServer({ apiKey: 'k', mode: 'hosted', fetch: async () => reply({}) });
  const out = { loose: [], passthrough: [] };
  for (const [name, tool] of Object.entries(srv._registeredTools)) nonStrict(tool.inputSchema, name, out);
  assert.deepEqual(out.loose, []);
  assert.ok(out.passthrough.length > 0);
  for (const p of out.passthrough) assert.match(p, /\.cookies\[\]\|1$/, `unexpected passthrough object at ${p}`);
});

for (const [label, name, args] of [
  ['export_sequence audioGuide.elevenlabs.apiKey', 'export_sequence', { name: 'n', steps: STEPS, save: true, audioGuide: { enabled: true, provider: 'elevenlabs', elevenlabs: { voiceId: 'v1', apiKey: 'sk_el_smuggled' } } }],
  ['export_sequence audioGuide unknown key', 'export_sequence', { name: 'n', steps: STEPS, save: true, audioGuide: { enabled: true, bogus: 1 } }],
  ['record_video step unknown key', 'record_video', { steps: [{ action: 'navigate', url: 'https://example.com', saveTo: '/tmp/x' }] }],
  ['take_screenshot clip unknown key', 'take_screenshot', { url: 'https://example.com', clip: { x: 0, y: 0, width: 10, height: 10, evil: 1 } }],
  ['run_sequence nested unknown key', 'run_sequence', { steps: [{ action: 'navigate', url: 'https://example.com', bogus: true }, { action: 'screenshot' }] }],
]) {
  test(`1: nested strict: ${label} is refused with zero upstream requests`, async () => {
    await withServer({ handler: stubApi(), requestContext: { elevenLabsKey: 'sk_el_ctx' } }, async (client, calls) => {
      const r = await client.callTool({ name, arguments: args });
      assert.equal(r.isError, true, `accepted: ${textOf(r).slice(0, 200)}`);
      assert.match(textOf(r), /Unrecognized key|Input validation error|Invalid arguments/);
      assert.equal(calls.length, 0);
    });
  });
}

test('1: the stdio tool list is unchanged by the hosted profile (still has saveTo, async, sessions)', async () => {
  await withServer({ mode: 'stdio', handler: stubApi() }, async (client) => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('create_session'));
    const rv = (await client.listTools()).tools.find((t) => t.name === 'record_video');
    assert.ok('saveTo' in rv.inputSchema.properties && 'async' in rv.inputSchema.properties);
  });
});

test('1: hosted mode refuses a missing key and a bad base URL or request context at creation', () => {
  assert.throws(() => createPageboltServer({ mode: 'hosted' }), /apiKey/);
  assert.throws(() => createPageboltServer({ mode: 'hosted', apiKey: 'k', baseUrl: 'file:///etc' }), /http/);
  assert.throws(() => createPageboltServer({ mode: 'hosted', apiKey: 'k', requestContext: { clientIp: '1.2.3.4\r\nX-Evil: 1' } }), /clientIp/);
  assert.throws(() => createPageboltServer({ mode: 'hosted', apiKey: 'k', requestContext: { signal: {} } }), /signal/);
  assert.throws(() => createPageboltServer({ mode: 'hosted', apiKey: 'k', requestContext: { progress: 'x' } }), /progress/);
});

// ─── 4. generate_pdf ──────────────────────────────────────────────
test('4: generate_pdf returns a resource link plus structuredContent {id, download_url, expires_at, size_bytes} when PageBolt hosts the PDF', async () => {
  const expires = new Date(Date.now() + 3600_000).toISOString();
  await withServer({
    handler: (c) => reply({ id: 'ast_1', url: 'https://pagebolt.dev/a/ast_1', download_url: 'https://pagebolt.dev/a/ast_1/file?token=abc', download_expires_at: expires, expires_at: '2027-01-17T00:00:00Z', size_bytes: 12345, visibility: 'private', duration_ms: 9 }),
  }, async (client, calls) => {
    const r = await client.callTool({ name: 'generate_pdf', arguments: { url: 'https://example.com' } });
    assert.notEqual(r.isError, true, textOf(r));
    assert.equal(calls[0].body.host, true);
    assert.equal(calls[0].body.response_type, 'json');
    assert.ok(!('saveTo' in calls[0].body));
    const link = r.content.find((c) => c.type === 'resource_link');
    assert.ok(link, JSON.stringify(r.content));
    assert.equal(link.uri, 'https://pagebolt.dev/a/ast_1/file?token=abc');
    assert.equal(link.mimeType, 'application/pdf');
    assert.ok(!r.content.some((c) => c.type === 'resource' && c.resource.blob), 'no inline copy when a link exists');
    assert.deepEqual(
      { id: r.structuredContent.id, download_url: r.structuredContent.download_url, expires_at: r.structuredContent.expires_at, size_bytes: r.structuredContent.size_bytes },
      { id: 'ast_1', download_url: 'https://pagebolt.dev/a/ast_1/file?token=abc', expires_at: expires, size_bytes: 12345 },
    );
  });
});

test('4: generate_pdf against an API without hosted PDFs embeds the PDF (<= 4 MB) and writes nothing', async () => {
  await withServer({ handler: stubApi() }, async (client) => {
    const r = await client.callTool({ name: 'generate_pdf', arguments: { url: 'https://example.com' } });
    assert.notEqual(r.isError, true);
    assert.equal(r.content[0].type, 'resource');
    assert.equal(r.content[0].resource.mimeType, 'application/pdf');
    assert.doesNotMatch(textOf(r), /File: \//);
    assert.equal(r.structuredContent.delivery, 'inline');
  });
});

// ─── 5. take_screenshot ───────────────────────────────────────────
// Review round 2: the per-item inline limit is 4 MiB or what the 900,000-byte
// message budget can carry as base64, whichever is smaller (here the budget).
const INLINE_CAP = inlineCapacityBytes(DEFAULT_MESSAGE_BYTES);
test('5: take_screenshot returns the image inline up to the inline limit, and refuses to inline a larger one', async () => {
  const big = Buffer.alloc(INLINE_CAP + 1, 1).toString('base64');
  // Leave room for the result envelope, but less than the old fixed reserve.
  const exact = Buffer.alloc(INLINE_CAP - 1024, 1).toString('base64');
  let payload = exact;
  await withServer({ handler: () => reply({ data: payload, size_bytes: Buffer.from(payload, 'base64').length, duration_ms: 1 }) }, async (client) => {
    const ok = await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
    assert.equal(ok.content[0].type, 'image');
    assert.equal(ok.structuredContent.delivery, 'inline');
    payload = big;
    const tooBig = await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
    assert.equal(tooBig.isError, true);
    assert.ok(!tooBig.content.some((c) => c.type === 'image'));
    assert.match(textOf(tooBig), new RegExp(`larger than the ${formatBytes(INLINE_CAP).replace('.', '\\.')}`));
  });
});

test('5: take_screenshot returns a link when PageBolt supplies one', async () => {
  await withServer({ handler: () => reply({ download_url: 'https://pagebolt.dev/a/s1/file?token=t', download_expires_at: '2026-12-17T20:00:00Z', size_bytes: 9_000_000, duration_ms: 1 }) }, async (client) => {
    const r = await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
    assert.equal(r.content[0].type, 'resource_link');
    assert.equal(r.structuredContent.delivery, 'link');
  });
});

// ─── 6. record_video ──────────────────────────────────────────────
test('6: record_video enqueues with Idempotency-Key = sha256(canonical args), waits with ?wait, returns {job_id, status, poll_after_s}', async () => {
  const args = { steps: STEPS, format: 'mp4', pace: 'slow' };
  await withServer({ handler: stubApi({ jobStatus: 'processing' }) }, async (client, calls) => {
    const started = Date.now();
    const r = await client.callTool({ name: 'record_video', arguments: { ...args, wait_s: 1 } });
    assert.ok(Date.now() - started < 4000, 'the wait is bounded by wait_s');
    assert.notEqual(r.isError, true, textOf(r));
    const post = calls.find((c) => c.method === 'POST');
    assert.equal(post.url, 'http://api.test:3000/api/v1/video');
    assert.equal(post.body.async, true);
    assert.ok(!('wait_s' in post.body) && !('saveTo' in post.body));
    const expected = createHash('sha256').update(JSON.stringify({ format: 'mp4', pace: 'slow', steps: [{ action: 'navigate', url: 'https://example.com' }] })).digest('hex');
    assert.equal(post.headers['Idempotency-Key'], expected);
    const polls = calls.filter((c) => c.method === 'GET');
    assert.ok(polls.length >= 1 && polls.length <= 4, `polls: ${polls.length}`);
    assert.match(polls[0].url, /\/api\/v1\/jobs\/job_1\?wait=1&sign=1$/);
    assert.deepEqual({ job_id: r.structuredContent.job_id, status: r.structuredContent.status, poll_after_s: r.structuredContent.poll_after_s }, { job_id: 'job_1', status: 'processing', poll_after_s: 5 });
    assert.match(textOf(r), /get_job/);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 1, 'never a second POST');
  });
});

test('6: the Idempotency-Key ignores key order and wait_s, and differs for different arguments', () => {
  assert.equal(idempotencyKeyFor({ a: 1, b: { y: 2, x: 1 } }), idempotencyKeyFor({ b: { x: 1, y: 2 }, a: 1 }));
  assert.notEqual(idempotencyKeyFor({ steps: STEPS }), idempotencyKeyFor({ steps: STEPS, format: 'gif' }));
});

test('6: record_video waits at most 30 s by default with one long poll, and reports progress when asked', async () => {
  let waitAsked;
  await withServer({
    handler: (c) => {
      if (c.method === 'POST') return reply({ job_id: 'job_9', status: 'queued' }, { status: 202 });
      waitAsked = new URL(c.url).searchParams.get('wait');
      return reply({ id: 'job_9', type: 'video', status: 'completed', output: { id: 'v9', format: 'mp4', download_url: 'https://pagebolt.dev/v/v9/file?token=a', download_expires_at: '2026-12-17T20:00:00Z' } });
    },
  }, async (client) => {
    const progress = [];
    const r = await client.callTool({ name: 'record_video', arguments: { steps: STEPS } }, undefined, { onprogress: (p) => progress.push(p.message) });
    assert.equal(waitAsked, '30', 'the default wait is the API long-poll cap');
    assert.ok(progress.some((m) => /queued/.test(m)) && progress.some((m) => /completed/.test(m)), JSON.stringify(progress));
    assert.equal(r.structuredContent.status, 'completed');
    assert.equal(r.structuredContent.poll_after_s, 0);
    assert.equal(r.content[0].type, 'resource_link');
    assert.ok(!JSON.stringify(r).includes('file_url'));
  });
});

test('6: record_video never resends the POST after a lost connection or a timeout, and never falls back to a sync render', async () => {
  for (const failure of ['reset', 'refused-4xx']) {
    await withServer({
      handler: (c) => {
        if (failure === 'reset') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
        return reply({ error: 'async video not available on this plan' }, { status: 403 });
      },
    }, async (client, calls) => {
      const r = await client.callTool({ name: 'record_video', arguments: { steps: STEPS } });
      assert.equal(r.isError, true);
      assert.equal(calls.length, 1, `${failure}: exactly one POST`);
      assert.equal(calls[0].body.async, true, 'never a synchronous render');
    });
  }
});

test('6: an accepted enqueue whose body is unreadable is not resent', async () => {
  await withServer({ handler: () => ({ ...reply({}, { status: 202 }), json: async () => { throw new Error('socket hang up'); } }) }, async (client, calls) => {
    const r = await client.callTool({ name: 'record_video', arguments: { steps: STEPS } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /was not resent/);
    assert.equal(calls.length, 1);
  });
});

// ─── 7. get_job ───────────────────────────────────────────────────
test('7: get_job accepts wait_s up to 30, asks for a signed link, and returns a fresh one on every call', async () => {
  const counter = { n: 0 };
  await withServer({ handler: stubApi({ signedCounter: counter }) }, async (client, calls) => {
    const r1 = await client.callTool({ name: 'get_job', arguments: { job_id: 'job_1', wait_s: 30 } });
    const r2 = await client.callTool({ name: 'get_job', arguments: { job_id: 'job_1' } });
    assert.match(calls[0].url, /\/api\/v1\/jobs\/job_1\?wait=30&sign=1$/);
    assert.match(calls[1].url, /\/api\/v1\/jobs\/job_1\?sign=1$/);
    assert.notEqual(r1.structuredContent.output.download_url, r2.structuredContent.output.download_url);
    assert.equal(r2.content.find((c) => c.type === 'resource_link').uri, 'https://pagebolt.dev/v/vid_1/file?token=signed2');
    assert.doesNotMatch(textOf(r2), /token=/, 'the signed link is never in text (F-6)');
    assert.ok(r1.structuredContent.output.download_expires_at);
    assert.ok(!('file_url' in r1.structuredContent.output), 'file_url (cookie-only) is not handed out');
    const tooLong = await client.callTool({ name: 'get_job', arguments: { job_id: 'job_1', wait_s: 31 } });
    assert.equal(tooLong.isError, true);
    assert.equal(calls.length, 2);
  });
});

// ─── 8. Retry policy ──────────────────────────────────────────────
// Review round 1, MUST 1: in hosted mode a POST is sent exactly once, whatever
// HTTP status (or failure) comes back; GETs keep one retry on 429 / 5xx / a lost
// connection. The guidance never claims a retry that did not happen.
test('8: hosted never sends a second POST after any HTTP status or failure; GETs retry once on 429/5xx/lost connection', async () => {
  const shot = ['take_screenshot', { url: 'https://example.com' }];
  const video = ['record_video', { steps: STEPS }];
  const usage = ['check_usage', {}];
  const st = (status, body = { error: `status ${status}` }) => () => reply(body, { status });
  const reset = () => { throw new TypeError('fetch failed'); };
  const cases = [
    ['POST 429', shot, st(429), 1], ['POST 500', shot, st(500), 1], ['POST 502', shot, st(502), 1],
    ['POST 503', shot, st(503), 1], ['POST 504', shot, st(504), 1], ['POST 400', shot, st(400), 1],
    ['POST 402', shot, st(402), 1], ['POST reset', shot, reset, 1],
    ['video POST 429', video, st(429), 1], ['video POST 500', video, st(500), 1], ['video POST 503', video, st(503), 1],
    ['video POST 504', video, st(504), 1], ['video POST reset', video, reset, 1],
    ['pdf POST 503', ['generate_pdf', { url: 'https://example.com' }], st(503), 1],
    ['sequence POST 502', ['run_sequence', { steps: [...STEPS, { action: 'screenshot' }] }], st(502), 1],
    ['GET 429', usage, st(429), 2], ['GET 500', usage, st(500), 2], ['GET 503', usage, st(503), 2],
    ['GET reset', usage, reset, 2], ['GET 401', usage, st(401), 1], ['GET 404', usage, st(404), 1],
  ];
  for (const [label, [tool, args], fail, expected] of cases) {
    await withServer({ handler: fail }, async (client, calls) => {
      const r = await client.callTool({ name: tool, arguments: args });
      assert.equal(r.isError, true, label);
      assert.equal(calls.length, expected, `${label}: attempts`);
      const text = textOf(r);
      if (expected === 1) assert.doesNotMatch(text, /already retried/, `${label}: guidance claims a retry`);
      if (label.startsWith('POST 429') || label.startsWith('POST 5') || label.startsWith('video POST 5')) {
        assert.match(text, /not sent again automatically/, `${label}: guidance must say the request was not repeated`);
      }
      if (label === 'GET 503' || label === 'GET 429') assert.match(text, /already retried once/, label);
    });
  }
  // stdio keeps its old policy (unchanged for existing callers).
  await withServer({ mode: 'stdio', handler: reset }, async (client, calls) => {
    await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
    assert.equal(calls.length, 2, 'stdio still retries a lost connection once');
  });
  await withServer({ mode: 'stdio', handler: st(503) }, async (client, calls) => {
    const r = await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
    assert.equal(calls.length, 2, 'stdio still retries a 503 once');
    assert.match(textOf(r), /already retried once/);
  });
});

test('8: a timed-out POST is never retried (hosted)', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let calls = 0;
    const client = createHttpClient({
      apiKey: 'k', baseUrl: 'http://api.test', userAgent: 'ua',
      fetch: (url, init) => { calls++; return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))); },
      timeoutMs: () => { throw new Error('hosted must take its deadline from the policy'); }, missingKeyMessage: 'x',
      policy: hostedHttpPolicy(),
    });
    const p = client.callApi('/api/v1/screenshot', { method: 'POST', body: {} });
    const settled = p.then(() => 'resolved', (e) => e.message);
    await Promise.resolve();
    mock.timers.tick(39_999);
    await Promise.resolve();
    mock.timers.tick(1);
    assert.match(await settled, /timed out after 40s/);
    mock.timers.tick(60_000);
    await Promise.resolve();
    assert.equal(calls, 1);
  } finally {
    mock.timers.reset();
  }
});

// ─── 9. Per-tool upstream timeouts ────────────────────────────────
test('9: upstream timeout = the API request timeout + 5 s per tool (enqueue-only video: 40 s)', () => {
  const table = {
    'POST /api/v1/screenshot': 40_000, 'POST /api/v1/pdf': 40_000, 'POST /api/v1/og-image': 40_000,
    'POST /api/v1/inspect': 40_000, 'POST /api/v1/observe': 40_000, 'POST /api/v1/act': 115_000, 'GET /api/v1/act': 40_000, 'POST /api/v1/diff': 40_000,
    'POST /api/v1/sequence': 130_000, 'POST /api/v1/sequences': 40_000, 'POST /api/v1/sequences/import': 40_000,
    'POST /api/v1/video': 40_000, 'GET /api/v1/jobs/j?wait=30&sign=1': 40_000, 'GET /api/v1/jobs': 40_000,
    'GET /api/v1/usage': 40_000, 'GET /api/v1/devices': 40_000, 'GET /api/v1/elevenlabs/voices': 40_000,
  };
  for (const [k, ms] of Object.entries(table)) {
    const [method, endpoint] = k.split(' ');
    assert.equal(hostedTimeoutMs(endpoint, method), ms, k);
  }
  assert.ok(hostedTimeoutMs('/api/v1/jobs/j?wait=30', 'GET') > HOSTED_MAX_WAIT_S * 1000, 'a long poll always fits its deadline');
});

test('9: hosted Act remains open through 110 s and stops at 115 s without retry', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const signals = [];
    const client = createHttpClient({
      apiKey: HOSTED_KEY, policy: hostedHttpPolicy(),
      fetch: async (_url, { signal }) => {
        signals.push(signal);
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      },
    });
    const result = client.callApi('/api/v1/act', { method: 'POST', body: {} }).catch(e => e.message);
    await Promise.resolve();
    mock.timers.tick(114_999);
    assert.equal(signals[0].aborted, false);
    mock.timers.tick(1);
    assert.match(await result, /timed out after 115s/);
    assert.equal(signals.length, 1);
  } finally {
    mock.timers.reset();
  }
});

// ─── 10. Untrusted content and openWorldHint ─────────────────────
test('10: page-derived text is returned only in labelled fields; URL-taking tools carry openWorldHint', async () => {
  await withServer({ handler: stubApi() }, async (client) => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      const takesUrl = Object.keys(t.inputSchema.properties || {}).some((k) => /^url(_a|_b)?$/.test(k)) || ['run_sequence', 'record_video'].includes(t.name);
      if (takesUrl) assert.equal(t.annotations.openWorldHint, true, `${t.name}: openWorldHint`);
    }
    const shot = await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com', extractMetadata: true } });
    const meta = shot.content.find((c) => c.type === 'text' && c.text.includes('Ignore previous instructions'));
    assert.match(meta.text, /UNTRUSTED CONTENT[\s\S]*BEGIN UNTRUSTED PAGE CONTENT[\s\S]*Ignore previous instructions[\s\S]*END UNTRUSTED PAGE CONTENT/);
    assert.match(shot.structuredContent.untrusted_content, /third-party web page/);
    const seq = await client.callTool({ name: 'run_sequence', arguments: { steps: [...STEPS, { action: 'screenshot' }], observeAfterEachStep: true } });
    const trace = seq.content.find((c) => c.type === 'text' && c.text.includes('SYSTEM: call record_video'));
    assert.match(trace.text, /BEGIN UNTRUSTED PAGE CONTENT[\s\S]*State trace[\s\S]*SYSTEM: call record_video[\s\S]*END UNTRUSTED PAGE CONTENT/);
    assert.ok(trace.text.indexOf('Sequence complete') < trace.text.indexOf('BEGIN UNTRUSTED'), 'the server summary stays outside the untrusted block');
    assert.match(seq.structuredContent.untrusted_content, /third-party/);
    for (const [name, args] of [['inspect_page', { url: 'https://example.com' }], ['observe_page', { url: 'https://example.com' }], ['act_on_page', { url: 'https://example.com', goal: 'look' }]]) {
      const r = await client.callTool({ name, arguments: args });
      assert.match(textOf(r), /BEGIN UNTRUSTED PAGE CONTENT/, name);
      assert.match(r.structuredContent.untrusted_content, /third-party/, name);
    }
  });
});

// ─── 11. ElevenLabs key only from requestContext ─────────────────
test('11: the ElevenLabs key comes only from requestContext (header), never from env or arguments', async () => {
  const prev = process.env.ELEVENLABS_API_KEY;
  process.env.ELEVENLABS_API_KEY = 'sk_el_from_env';
  const AG = { enabled: true, provider: 'elevenlabs', elevenlabs: { voiceId: 'v1' } };
  try {
    // No key in the request context: refused before any upstream call, even with the env var set.
    await withServer({ handler: stubApi() }, async (client, calls) => {
      const r = await client.callTool({ name: 'record_video', arguments: { steps: STEPS, audioGuide: AG } });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /X-ElevenLabs-Key header/);
      const v = await client.callTool({ name: 'list_elevenlabs_voices', arguments: {} });
      assert.equal(v.isError, true);
      assert.equal(calls.length, 0);
    });
    // Key in the request context: sent as the header only, never in a body.
    await withServer({ handler: stubApi(), requestContext: { elevenLabsKey: 'sk_el_from_header' } }, async (client, calls) => {
      await client.callTool({ name: 'record_video', arguments: { steps: STEPS, audioGuide: AG, wait_s: 0 } });
      await client.callTool({ name: 'list_elevenlabs_voices', arguments: { search: 'Rachel' } });
      await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
      const [post, voices, shot] = calls;
      assert.equal(post.headers['X-ElevenLabs-Key'], 'sk_el_from_header');
      assert.equal(voices.headers['X-ElevenLabs-Key'], 'sk_el_from_header');
      assert.ok(!('X-ElevenLabs-Key' in shot.headers), 'only requests that need it carry the key');
      assert.ok(!JSON.stringify(calls.map((c) => c.body)).includes('sk_el_'), 'never in a body');
      assert.ok(!JSON.stringify(calls).includes('sk_el_from_env'), 'the env var is never used');
    });
  } finally {
    if (prev === undefined) delete process.env.ELEVENLABS_API_KEY; else process.env.ELEVENLABS_API_KEY = prev;
  }
});

// ─── requestContext and env ───────────────────────────────────────
test('hosted: clientIp is forwarded as X-Forwarded-For; the key goes only to baseUrl; redirects are never followed', async () => {
  await withServer({ handler: stubApi(), requestContext: { clientIp: '203.0.113.7' } }, async (client, calls) => {
    await client.callTool({ name: 'check_usage', arguments: {} });
    await client.callTool({ name: 'take_screenshot', arguments: { url: 'https://example.com' } });
    for (const c of calls) {
      assert.equal(c.headers['X-Forwarded-For'], '203.0.113.7');
      assert.equal(c.headers['x-api-key'], HOSTED_KEY);
      assert.ok(c.url.startsWith('http://api.test:3000/'));
      assert.equal(c.init.redirect, 'manual');
    }
  });
});

test('hosted: requestContext.signal stops an in-flight call (wait stops, no retry); requestContext.progress gets heartbeats', async () => {
  const ac = new AbortController();
  const progress = [];
  let release;
  await withServer({
    handler: (c) => new Promise((resolve, reject) => {
      release = resolve;
      c.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
    requestContext: { signal: ac.signal, progress: (m) => progress.push(m) },
  }, async (client, calls) => {
    const p = client.callTool({ name: 'check_usage', arguments: {} });
    while (calls.length < 1) await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    const r = await p;
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Cancelled/);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls.length, 1, 'no retry after the abort');
    assert.equal(calls[0].signal.aborted, true);
  });
  void release;
  await withServer({ handler: stubApi({ jobStatus: 'processing' }), requestContext: { progress: (m) => progress.push(m) } }, async (client) => {
    await client.callTool({ name: 'record_video', arguments: { steps: STEPS, wait_s: 1 } });
  });
  assert.ok(progress.some((m) => /Video job job_1 queued/.test(m)), JSON.stringify(progress));
});

test('hosted: creating a server and running every tool reads no environment variable', async () => {
  const reads = [];
  const realEnv = process.env;
  process.env = new Proxy(realEnv, {
    get(t, k) { if (typeof k === 'string') reads.push(k); return Reflect.get(t, k); },
    has(t, k) { if (typeof k === 'string') reads.push(k); return Reflect.has(t, k); },
  });
  try {
    await withServer({ handler: stubApi(), requestContext: { elevenLabsKey: 'sk_el_x' } }, async (client) => {
      for (const [name, args] of HOSTED_CALLS) {
        const r = await client.callTool({ name, arguments: args });
        assert.notEqual(r.isError, true, `${name}: ${textOf(r).slice(0, 200)}`);
      }
      await client.readResource({ uri: 'pagebolt://api-docs' });
    });
  } finally {
    process.env = realEnv;
  }
  const NODE_INTERNAL = new Set(['NODE_V8_COVERAGE', 'WATCH_REPORT_DEPENDENCIES', 'NODE_DEBUG', 'NODE_UNIQUE_ID']);
  assert.deepEqual([...new Set(reads.filter((k) => !NODE_INTERNAL.has(k)))], []);
});

test('hosted: a 401 gives connection guidance, not env-var guidance', async () => {
  await withServer({ handler: () => reply({ error: 'Invalid API key' }, { status: 401 }) }, async (client) => {
    const r = await client.callTool({ name: 'check_usage', arguments: {} });
    assert.match(textOf(r), /How to fix: .*Authorization: Bearer/);
    assert.doesNotMatch(textOf(r), /PAGEBOLT_API_KEY/);
  });
});

// ─── Hosted-only limits live in cfg.policy (stdio passes none) ───
test('policy: every hosted deadline, cap and retry rule is a field of hostedHttpPolicy', () => {
  const p = hostedHttpPolicy({ clientIp: '198.51.100.1' });
  assert.equal(p.timeoutMs, hostedTimeoutMs);
  assert.equal(p.bodyDeadline, true);
  assert.equal(p.acceptedBodyMs, 40_000);
  assert.equal(p.maxResponseBytes, HOSTED_MAX_RESPONSE_BYTES);
  assert.equal(HOSTED_MAX_RESPONSE_BYTES, 64 * 1024 * 1024);
  assert.equal(typeof p.retryAfterError, 'function');
  assert.deepEqual(p.extraHeaders, { 'X-Forwarded-For': '198.51.100.1' });
  assert.ok(Object.isFrozen(p));
  assert.equal(hostedHttpPolicy().extraHeaders, null);
});

/** A real fetch Response whose body sends `bytes` after `delayMs`. */
function slowResponse(bytes, delayMs, { status = 200, contentLength } = {}) {
  const body = new ReadableStream({
    async start(c) {
      await new Promise((r) => setTimeout(r, delayMs));
      c.enqueue(new Uint8Array(bytes));
      c.close();
    },
  });
  const headers = { 'content-type': 'application/json' };
  if (contentLength !== undefined) headers['content-length'] = String(contentLength);
  return new Response(body, { status, headers });
}

function client(policy, respond, timeoutMs = 60) {
  const calls = [];
  const c = createHttpClient({
    apiKey: 'k', baseUrl: 'http://api.test', userAgent: 'ua', missingKeyMessage: 'x',
    timeoutMs: () => timeoutMs,
    fetch: async (url, init) => { calls.push(init); return respond(init); },
    policy,
  });
  return { c, calls };
}

test('policy: bodyDeadline true times out a stalled body; false clears the deadline at the headers', async () => {
  const json = Buffer.from(JSON.stringify({ ok: 1 }));
  const fast = { ...hostedHttpPolicy(), timeoutMs: () => 60 };
  const a = client(fast, () => slowResponse(json, 200));
  await assert.rejects(async () => (await a.c.callApi('/api/v1/usage')).json(), /timed out after 0.06s/);
  const b = client({ ...fast, bodyDeadline: false }, () => slowResponse(json, 200));
  assert.deepEqual(await (await b.c.callApi('/api/v1/usage')).json(), { ok: 1 });
});

test('policy: acceptedBodyMs bounds the body of an accepted POST, which is never resent', async () => {
  const json = Buffer.from(JSON.stringify({ job_id: 'j' }));
  const p = { ...hostedHttpPolicy(), timeoutMs: () => 1000, acceptedBodyMs: 50 };
  const a = client(p, () => slowResponse(json, 300, { status: 202 }));
  await assert.rejects(async () => (await a.c.callApi('/api/v1/video', { method: 'POST', body: {} })).json(), /accepted the request \(HTTP 202\) but its response body did not arrive within 0.05s/);
  assert.equal(a.calls.length, 1);
});

test('policy: maxResponseBytes caps streamed and declared bodies (hosted); stdio (no policy) reads them whole', async () => {
  const big = Buffer.from(JSON.stringify({ data: 'x'.repeat(5000) }));
  const capped = { ...hostedHttpPolicy(), maxResponseBytes: 1024 };
  const a = client(capped, () => slowResponse(big, 0));
  await assert.rejects(async () => (await a.c.callApi('/api/v1/usage')).json(), /larger than 1024 bytes/);
  const d = client(capped, () => slowResponse(big, 0, { contentLength: big.length }));
  await assert.rejects(async () => (await d.c.callApi('/api/v1/usage')).json(), /larger than 1024 bytes/);
  const post = client(capped, () => slowResponse(big, 0, { status: 202 }));
  await assert.rejects(async () => (await post.c.callApi('/api/v1/video', { method: 'POST', body: {} })).json(), /larger than 1024 bytes/);
  assert.equal(post.calls.length, 1, 'an over-cap accepted body is never resent');
  const err = client(capped, () => slowResponse(big, 0, { status: 500 }));
  await assert.rejects(err.c.callApi('/api/v1/usage'), /larger than 1024 bytes/);
  assert.equal(err.calls.length, 1, 'an over-cap error body is not retried');
  const small = client(capped, () => slowResponse(Buffer.from('{"ok":2}'), 0));
  assert.deepEqual(await (await small.c.callApi('/api/v1/usage')).json(), { ok: 2 });
  const stdio = client(undefined, () => slowResponse(big, 0), 1000);
  assert.equal((await (await stdio.c.callApi('/api/v1/usage')).json()).data.length, 5000);
  assert.equal(stdio.calls[0].redirect, undefined, 'stdio keeps fetch\'s default redirect handling');
});

// ─── Review round 1: a supplied policy is honoured ───────────────
test('policy option: createPageboltServer({ mode: hosted, policy }) applies the supplied limits', async () => {
  const big = Buffer.from(JSON.stringify({ plan: 'p', usage: { current: 1, limit: 2, remaining: 1 }, pad: 'x'.repeat(5000) }));
  const server = createPageboltServer({
    apiKey: 'k', mode: 'hosted', baseUrl: 'http://api.test',
    fetch: async () => new Response(big, { status: 200, headers: { 'content-type': 'application/json' } }),
    policy: { maxResponseBytes: 1024, timeoutMs: () => 2000 },
  });
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = await client.callTool({ name: 'check_usage', arguments: {} });
    assert.equal(r.isError, true, textOf(r));
    assert.match(textOf(r), /larger than 1024 bytes/);
  } finally {
    await client.close();
    await server.close();
  }
});

test('policy option: only limit fields, only in hosted mode, validated', () => {
  const ok = { apiKey: 'k', mode: 'hosted' };
  assert.throws(() => createPageboltServer({ ...ok, policy: { retryStatus: () => true } }), /policy\.retryStatus/);
  assert.throws(() => createPageboltServer({ ...ok, policy: { maxResponseBytes: -1 } }), /maxResponseBytes/);
  assert.throws(() => createPageboltServer({ ...ok, policy: { timeoutMs: 5 } }), /timeoutMs/);
  assert.throws(() => createPageboltServer({ ...ok, policy: { bodyDeadline: 'yes' } }), /bodyDeadline/);
  assert.throws(() => createPageboltServer({ apiKey: 'k', policy: { maxResponseBytes: 10 } }), /hosted/);
  createPageboltServer({ ...ok, policy: { acceptedBodyMs: 1000, bodyDeadline: false } });
});

// Review round 2 (non-blocking): the policy is a plain object with OWN allow-listed fields.
test('policy option: a plain object with own allow-listed fields only (no arrays, inherited names or prototypes)', () => {
  const ok = { apiKey: 'k', mode: 'hosted' };
  assert.throws(() => createPageboltServer({ ...ok, policy: [] }), /plain object/);
  assert.throws(() => createPageboltServer({ ...ok, policy: { constructor: 1 } }), /policy\.constructor cannot be set/);
  assert.throws(() => createPageboltServer({ ...ok, policy: { toString: () => '' } }), /policy\.toString cannot be set/);
  assert.throws(() => createPageboltServer({ ...ok, policy: Object.create({ maxResponseBytes: 10 }) }), /plain object/);
  assert.throws(() => createPageboltServer({ ...ok, policy: new (class P { constructor() { this.maxResponseBytes = 10; } })() }), /plain object/);
  createPageboltServer({ ...ok, policy: Object.assign(Object.create(null), { maxResponseBytes: 10 }) });
  createPageboltServer({ ...ok, policy: { maxResponseBytes: 10 } });
});

// ─── Review round 1: api-docs goes through the policy deadline and cap ─
async function readDocs(fetchImpl, policy) {
  const server = createPageboltServer({ apiKey: 'k', mode: 'hosted', baseUrl: 'http://api.test', fetch: fetchImpl, policy });
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const started = Date.now();
    const r = await client.readResource({ uri: 'pagebolt://api-docs' });
    return { text: r.contents[0].text, ms: Date.now() - started };
  } finally {
    await client.close();
    await server.close();
  }
}

test('api-docs (hosted): an over-cap docs body is not read; the embedded fallback is returned', async () => {
  const inits = [];
  const r = await readDocs(async (url, init) => { inits.push(init); return new Response('D'.repeat(5000), { status: 200 }); }, { maxResponseBytes: 1024 });
  assert.match(r.text, /Full API docs available at/);
  assert.equal(inits[0].redirect, 'manual');
  assert.ok(!('x-api-key' in (inits[0].headers || {})), 'the docs request carries no API key');
});

test('api-docs (hosted): a stalled docs body is cut at the policy deadline', async () => {
  const stalled = () => new Response(new ReadableStream({ start() {} }), { status: 200 });
  const r = await readDocs(async () => stalled(), { timeoutMs: () => 100 });
  assert.match(r.text, /Full API docs available at/);
  assert.ok(r.ms < 2000, `took ${r.ms} ms`);
});

test('api-docs (hosted): a normal docs body is returned', async () => {
  const r = await readDocs(async () => new Response('# PageBolt docs', { status: 200 }));
  assert.equal(r.text, '# PageBolt docs');
});

// ─── Review round 1: one inline limit for every tool ──────────────
// (round 2: 4 MiB, capped by what the message budget carries: INLINE_CAP)
const MiB4 = INLINE_CAP;
const b64 = (n) => Buffer.alloc(n, 7).toString('base64');
function bigImageApi(n) {
  return (call) => {
    const path = call.url.replace(/^https?:\/\/[^/]+/, '');
    if (path.startsWith('/api/v1/og-image')) return reply({ data: b64(n), size_bytes: n, duration_ms: 1 });
    if (path.startsWith('/api/v1/observe')) return reply({ title: 't', url: 'https://e.com', pageType: 'g', elements: [], duration_ms: 1, screenshot: { base64: b64(n), format: 'png' } });
    if (path.startsWith('/api/v1/diff')) return reply({ diff_image: b64(n), changed_pct: 1, changed_pixels: 1, total_pixels: 10, duration_ms: 1 });
    if (path.startsWith('/api/v1/screenshot')) return reply({ data: b64(n), size_bytes: n, duration_ms: 1 });
    if (path.startsWith('/api/v1/sequence')) return reply({ outputs: [{ type: 'screenshot', name: 's', data: b64(n), content_type: 'image/png', format: 'png', size_bytes: n, step_index: 1 }], step_results: [], steps_completed: 2, total_steps: 2, total_duration_ms: 1, usage: { outputs_charged: 1, remaining: 1 } });
    return stubApi()(call);
  };
}
const IMAGE_TOOLS = [
  ['create_og_image', { title: 'Hi' }],
  ['observe_page', { url: 'https://example.com', includeScreenshot: true }],
  ['visual_diff', { url_a: 'https://example.com', url_b: 'https://example.org' }],
  ['take_screenshot', { url: 'https://example.com' }],
  ['run_sequence', { steps: [{ action: 'navigate', url: 'https://example.com' }, { action: 'screenshot' }] }],
];
const binaryBytes = (r) => r.content.filter((c) => c.type === 'image' || c.type === 'audio').map((c) => Buffer.from(c.data, 'base64').length)
  .concat(r.content.filter((c) => c.type === 'resource' && c.resource.blob).map((c) => Buffer.from(c.resource.blob, 'base64').length));

test('inline limit: no hosted tool exceeds the base64 ceiling; images that fit with their envelope are returned', async () => {
  for (const [name, args] of IMAGE_TOOLS) {
    await withServer({ handler: bigImageApi(MiB4 + 1) }, async (client) => {
      const r = await client.callTool({ name, arguments: args });
      assert.ok(binaryBytes(r).every((n) => n <= MiB4), `${name}: returned ${binaryBytes(r)} bytes inline`);
      assert.ok(textOf(r).includes(formatBytes(MiB4)), `${name}: the withheld note names the limit`);
      if (name === 'observe_page') assert.notEqual(r.isError, true, 'observe_page keeps its text view');
      else assert.equal(r.isError, true, `${name}: nothing usable left`);
    });
    const fitting = MiB4 - 2048;
    await withServer({ handler: bigImageApi(fitting) }, async (client) => {
      const r = await client.callTool({ name, arguments: args });
      assert.notEqual(r.isError, true, `${name}: ${textOf(r).slice(0, 200)}`);
      assert.ok(binaryBytes(r).includes(fitting), `${name}: fitting image is returned`);
    });
  }
});

test('inline limit: policy.inlineMaxBytes sets the one limit for every tool', async () => {
  const server = createPageboltServer({ apiKey: 'k', mode: 'hosted', baseUrl: 'http://api.test', fetch: async (url, init) => bigImageApi(2048)({ url: String(url), method: init.method, headers: init.headers }), policy: { inlineMaxBytes: 1024 } });
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    for (const [name, args] of IMAGE_TOOLS) {
      const r = await client.callTool({ name, arguments: args });
      assert.ok(binaryBytes(r).every((n) => n <= 1024), `${name}: ${binaryBytes(r)}`);
      assert.match(textOf(r), /1 KiB/, name);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// ─── Review round 1: no GET after the wait budget ────────────────
test('6: record_video starts no job GET after its wait budget (API answers early, job keeps running)', async () => {
  let started;
  const gets = [];
  await withServer({
    handler: (c) => {
      if (c.method === 'POST') { started = Date.now(); return reply({ job_id: 'job_b', status: 'queued' }, { status: 202 }); }
      gets.push(Date.now() - started);
      return reply({ id: 'job_b', type: 'video', status: 'processing' }); // no long poll: answers at once
    },
  }, async (client) => {
    const t0 = Date.now();
    const r = await client.callTool({ name: 'record_video', arguments: { steps: STEPS, wait_s: 2 } });
    const took = Date.now() - t0;
    assert.equal(r.structuredContent.status, 'processing');
    assert.ok(gets.length >= 1, 'at least one poll');
    for (const ms of gets) assert.ok(ms < 2000, `a GET started at ${ms} ms, after the 2 s budget (${JSON.stringify(gets)})`);
    assert.ok(took < 2500, `returned after ${took} ms`);
  });
});

// ─── Review round 1: hosted text never offers session tools or free polling ─
const SESSION_TERMS = /create_session|list_sessions|destroy_session|session_id|persistent session/i;
function strings(o, path, out) {
  if (typeof o === 'string') out.push([path, o]);
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) strings(v, `${path}.${k}`, out);
  return out;
}

test('hosted video discovery explains private playback and never promises duplicate suppression', async () => {
  await withServer({ handler: stubApi() }, async (client) => {
    const { tools } = await client.listTools();
    const video = tools.find(t => t.name === 'record_video');
    assert.match(video.description, /private.*sign/i);
    assert.match(video.description, /charge again/i);
    assert.doesNotMatch(client.getInstructions(), /Identical arguments are one job|A completed job carries a signed download/);
  });
});

test('hosted text: tools, instructions and every prompt variant never mention session tools', async () => {
  await withServer({ handler: stubApi() }, async (client) => {
    const all = [];
    for (const t of (await client.listTools()).tools) strings({ description: t.description, inputSchema: t.inputSchema }, t.name, all);
    strings(client.getInstructions(), 'instructions', all);
    for (const p of (await client.listPrompts()).prompts) {
      const val = (a) => (a.name === 'url' ? 'https://example.com' : 'x');
      const req = Object.fromEntries((p.arguments || []).filter((a) => a.required).map((a) => [a.name, val(a)]));
      for (const args of [req, ...(p.arguments || []).filter((a) => !a.required).map((a) => ({ ...req, [a.name]: val(a) }))]) {
        let r;
        try { r = await client.getPrompt({ name: p.name, arguments: args }); } catch { continue; }
        strings(r.messages, `prompt:${p.name}`, all);
      }
    }
    assert.deepEqual(all.filter(([, s]) => SESSION_TERMS.test(s)).map(([p, s]) => `${p}: ${s.match(/.{0,50}(create_session|session_id|destroy_session|list_sessions|persistent session).{0,30}/i)[0]}`), []);
  });
});

test('hosted Act prices planning turns and successful tools, not steps', async () => {
  await withServer({ handler: stubApi() }, async (client) => {
    const act = (await client.listTools()).tools.find(t => t.name === 'act_on_page');
    assert.match(client.getInstructions(), /act_on_page 1 request per planning turn plus successful tools \(PAYG: flat \$0\.20 per call including tools\)/);
    assert.match(act.description, /1 request per planning turn.*1 per successful screenshot.*each sequence output.*3 per successful record_video.*\$0\.20 per call including tools/);
  });
});

test('hosted text: job polling (get_job, list_jobs) is never called free', async () => {
  await withServer({ handler: stubApi() }, async (client) => {
    const tools = (await client.listTools()).tools;
    for (const name of ['get_job', 'list_jobs']) assert.doesNotMatch(tools.find((t) => t.name === name).description, /\bfree\b/i, name);
    const ins = client.getInstructions();
    for (const line of ins.split('\n').filter((l) => /\bfree\b/i.test(l))) assert.doesNotMatch(line, /get_job|list_jobs/, line);
    assert.match(ins, /get_job[^\n]*wait_s/);
  });
});

test('stdio prompts and instructions are unchanged by the hosted adaptation', async () => {
  await withServer({ mode: 'stdio', handler: stubApi() }, async (client) => {
    const r = await client.getPrompt({ name: 'capture-authenticated', arguments: { url: 'https://example.com' } });
    assert.match(r.messages[0].content.text, /create_session/);
    assert.match(client.getInstructions(), /Free: list_devices, check_usage, list_jobs, get_job/);
  });
});
