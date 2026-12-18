// Review round 2, MUST 2: record_video's job polls carry the absolute wait
// deadline into the HTTP retry decision. No GET (first or retry) starts after
// the budget, a single slow GET is cut at the budget, and when the budget runs
// out the call returns the job handle it already has. GETs without a wait
// budget (get_job, check_usage, ...) keep their one retry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withServer, reply, textOf } from './helpers/hosted.mjs';
import { hostedHttpPolicy, waitForJob } from '../src/modes/hosted.mjs';
import { createHttpClient } from '../src/http.mjs';

const STEPS = [{ action: 'navigate', url: 'https://example.com' }];

test('a hosted attempt with no time left never enters fetch', async (t) => {
  let calls = 0;
  const { callApi } = createHttpClient({ apiKey: 'test', baseUrl: 'http://api.test', policy: hostedHttpPolicy(), fetch: async () => { calls++; return reply({}); } });
  let now = 1999;
  t.mock.method(Date, 'now', () => now++);
  await assert.rejects(callApi('/api/v1/jobs/example', { deadline: 2000 }), { waitBudget: true });
  assert.equal(calls, 0);
});

/**
 * record_video with wait_s against an API whose job GETs answer with
 * `firstGet(call)` the first time (then a running job). Returns
 * { r, took, gets: [ms after the POST], posts }.
 */
async function recordWith(firstGet, waitS) {
  let posted = 0;
  const gets = [];
  let n = 0;
  let r;
  let took;
  await withServer({
    handler: (c) => {
      if (c.method === 'POST') { posted = Date.now(); return reply({ job_id: 'job_d', status: 'queued' }, { status: 202 }); }
      gets.push(Date.now() - posted);
      n += 1;
      if (n === 1) return firstGet(c);
      return reply({ id: 'job_d', type: 'video', status: 'processing' });
    },
  }, async (client, calls) => {
    const t0 = Date.now();
    r = await client.callTool({ name: 'record_video', arguments: { steps: STEPS, wait_s: waitS } });
    took = Date.now() - t0;
    assert.equal(calls.filter((c) => c.method === 'POST').length, 1, 'one POST');
  });
  return { r, took, gets };
}

const lostConnection = () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }));
const neverAnswers = (c) => new Promise((resolve, reject) => {
  c.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
});

const HANDLE = (r) => {
  assert.notEqual(r.isError, true, `an error instead of the handle: ${textOf(r).slice(0, 300)}`);
  assert.equal(r.structuredContent.job_id, 'job_d');
  assert.equal(r.structuredContent.status, 'queued');
  assert.equal(r.structuredContent.poll_after_s, 5);
  assert.match(textOf(r), /Call get_job with job_id "job_d"/);
};

for (const [label, firstGet] of [
  ['503 with Retry-After: 2', () => reply({ error: 'busy' }, { status: 503, headers: { 'retry-after': '2' } })],
  ['500', () => reply({ error: 'boom' }, { status: 500 })],
  ['a lost connection', lostConnection],
]) {
  test(`record_video wait_s:1: after ${label} on the job GET, no GET starts after the budget; the job handle comes back`, async () => {
    const { r, took, gets } = await recordWith(firstGet, 1);
    for (const ms of gets) assert.ok(ms < 1050, `a GET started at ${ms} ms, after the 1 s budget (${JSON.stringify(gets)})`);
    assert.equal(gets.length, 1, `GETs at ${JSON.stringify(gets)}`);
    assert.ok(took < 1500, `returned after ${took} ms`);
    // A retry that cannot start inside the budget is not waited for either.
    if (label !== '503 with Retry-After: 2') assert.ok(took < 700, `returned after ${took} ms (slept for a retry it could not make)`);
    HANDLE(r);
  });
}

// ─── Poll spacing (review round 3): waitForJob as a pure function ─────
// A scripted clock: `now` reads a variable, `sleep(ms)` advances it, and each
// GET takes `getMs[i]` (default 0) of scripted time. No real timers and no
// tolerance windows: the start times are exact.
async function scripted({ maxS, getMs = [], statuses = [], offsetMs = 0, pollAfterS = 5, t0 = 0, wake = (ms) => ms }) {
  let t = t0;
  let firstRead = true;
  const starts = [];
  const asked = [];
  const sleeps = [];
  const now = () => {
    // offsetMs: the clock moves this much between the first reading and the next
    // (the reviewer's "one-millisecond difference").
    if (firstRead) { firstRead = false; return t; }
    return t + offsetMs;
  };
  const job = await waitForJob({
    maxS,
    pollAfterS,
    now,
    // wake(ms): how much scripted time a sleep(ms) actually lets pass.
    sleep: async (ms) => { sleeps.push(ms); t += wake(ms); },
    getJob: async ({ waitS, remainingMs }) => {
      const i = starts.length;
      starts.push(now());
      asked.push({ waitS, remainingMs });
      t += getMs[i] || 0;
      return { id: 'job_s', status: statuses[i] || 'processing' };
    },
  });
  return { job, starts, asked, sleeps };
}

for (const offsetMs of [0, 1]) {
  test(`waitForJob wait_s:2, clock offset ${offsetMs} ms: exactly one GET, no pause (round-3 repro C)`, async () => {
    const r = await scripted({ maxS: 2, offsetMs });
    assert.equal(r.starts.length, 1, `GETs at ${JSON.stringify(r.starts)}`);
    assert.deepEqual(r.sleeps, []);
    assert.equal(r.asked[0].waitS, 2);
    assert.equal(r.job.status, 'processing');
  });
}

for (const maxS of [1, 3, 5]) {
  test(`waitForJob wait_s:${maxS}: exactly one GET (the next one could start only at 5,000 ms)`, async () => {
    for (const getMs of [[0], [maxS * 1000 - 1], [maxS * 1000]]) {
      const r = await scripted({ maxS, getMs });
      assert.equal(r.starts.length, 1, `GET took ${getMs[0]} ms: GETs at ${JSON.stringify(r.starts)}`);
      assert.deepEqual(r.sleeps, []);
    }
  });
}

test('waitForJob wait_s:30, a job that stays running and answers at once: GETs start at 0 / 5,000 / 10,000 / 15,000 ms (cap of 4)', async () => {
  const r = await scripted({ maxS: 30 });
  assert.deepEqual(r.starts, [0, 5000, 10000, 15000]);
  assert.deepEqual(r.asked.map((a) => a.waitS), [30, 25, 20, 15]);
  assert.deepEqual(r.sleeps, [5000, 5000, 5000]);
});

test('waitForJob wait_s:30: a long poll that held 5 s or more re-polls at once; one that held less waits out the rest of 5 s', async () => {
  const held = await scripted({ maxS: 30, getMs: [7000, 5000, 6000] });
  assert.deepEqual(held.starts, [0, 7000, 12000, 18000]);
  assert.deepEqual(held.sleeps, []);
  const short = await scripted({ maxS: 30, getMs: [1200, 4999] });
  assert.deepEqual(short.starts, [0, 5000, 10000, 15000]);
  assert.deepEqual(short.sleeps, [3800, 1, 5000]);
});

test('waitForJob: a sleep that wakes 1 ms early never lets a GET start early (GETs take 1.25 ms): starts exactly 0 / 5,000 / 10,000 / 15,000', async () => {
  // Review of #15 (clock.mjs "30 wakes 1ms early" gave 0 / 4,999 / 9,998 / 14,997).
  // Early by 1 ms; a sleep of 1 ms or less is exact (a real timer never fires before it was set).
  const early = (ms) => (ms > 1 ? ms - 1 : ms);
  const r = await scripted({ maxS: 30, getMs: [1.25, 1.25, 1.25, 1.25], wake: early });
  assert.deepEqual(r.starts, [0, 5000, 10000, 15000]);
  assert.deepEqual(r.asked.map((a) => a.waitS), [30, 25, 20, 15]);
  // The same on a fractional clock, and for the 1 s spacing floor.
  const f = await scripted({ maxS: 30, getMs: [1.25, 1.25, 1.25, 1.25], wake: early, t0: 1234.5678 });
  assert.deepEqual(f.starts.map((x) => Math.round((x - 1234.5678) * 1e6) / 1e6), [0, 5000, 10000, 15000]);
  const floor = await scripted({ maxS: 30, pollAfterS: 0, getMs: [1.25, 1.25, 1.25, 1.25], wake: early });
  assert.deepEqual(floor.starts, [0, 1000, 2000, 3000]);
});

test('waitForJob: an integer-millisecond timer (Node rounds a sub-ms delay up to 1 ms) never starts a GET before the spacing', async () => {
  // clock.mjs "30 fractional 1.25ms, integer timer" gave 0 / 4,999.25 / 9,998.5 / 14,997.75.
  const integer = (ms) => Math.max(1, Math.trunc(ms));
  const r = await scripted({ maxS: 30, getMs: [1.25, 1.25, 1.25, 1.25], wake: integer });
  const gaps = r.starts.slice(1).map((x, i) => x - r.starts[i]);
  assert.equal(r.starts.length, 4);
  for (const g of gaps) assert.ok(g >= 5000 && g < 5002, `gap ${g}`);
});

test('waitForJob: the budget is rechecked after the sleep: a sleep that overran leaves less than 1,000 ms, no GET', async () => {
  // wait_s:7: the second GET is due at 5,000 ms (2,000 ms left) but the sleep wakes at 6,001 ms.
  const r = await scripted({ maxS: 7, wake: (ms) => ms + 1001 });
  assert.deepEqual(r.starts, [0]);
});

test('waitForJob: a GET needs 1,000 ms of budget left at its start, else the handle comes back with no further GET', async () => {
  // wait_s:7: the second GET would start at 5,000 ms with 2,000 ms left: it starts.
  assert.deepEqual((await scripted({ maxS: 7 })).starts, [0, 5000]);
  // wait_s:6: 1,000 ms left at 5,000 ms: it starts (exactly 1,000).
  assert.deepEqual((await scripted({ maxS: 6 })).starts, [0, 5000]);
  // The first GET held 5,001 ms of a 6 s budget: 999 ms left, no second GET.
  const r = await scripted({ maxS: 6, getMs: [5001] });
  assert.deepEqual(r.starts, [0]);
  assert.deepEqual(r.sleeps, []);
});

test('waitForJob: a terminal status ends the wait at once; the 1 s floor of the spacing holds for poll_after_s 0', async () => {
  const done = await scripted({ maxS: 30, statuses: ['processing', 'completed'] });
  assert.deepEqual(done.starts, [0, 5000]);
  assert.equal(done.job.status, 'completed');
  const floor = await scripted({ maxS: 30, pollAfterS: 0 });
  assert.deepEqual(floor.starts, [0, 1000, 2000, 3000]);
});

test('waitForJob: on a fractional clock (1234.5678 + 1000 - 1234.5678 = 999.99...) the first GET still asks for the whole wait_s', async () => {
  // Seen as an intermittent ?sign=1 without wait=1 on wait_s:1 (cat-bed, 4 of 20 runs).
  for (const maxS of [1, 2, 30]) {
    const r = await scripted({ maxS, t0: 1234.5678 });
    assert.equal(r.asked[0].waitS, maxS, `wait_s:${maxS}`);
    assert.equal(r.asked[0].remainingMs, maxS * 1000);
  }
  const r = await scripted({ maxS: 30, t0: 1234.5678 });
  assert.deepEqual(r.starts.map((s) => Math.round((s - 1234.5678) * 1000) / 1000), [0, 5000, 10000, 15000]);
});

test('waitForJob: an error marked waitBudget returns what the call already has; any other error is thrown', async () => {
  let n = 0;
  const job = await waitForJob({
    maxS: 30, now: () => n * 5000, sleep: async () => {},
    getJob: async () => { n += 1; if (n === 2) throw Object.assign(new Error('budget'), { waitBudget: true }); return { status: 'processing' }; },
  });
  assert.deepEqual(job, { status: 'processing' });
  await assert.rejects(waitForJob({ maxS: 30, now: () => 0, sleep: async () => {}, getJob: async () => { throw new Error('boom'); } }), /boom/);
});

test('record_video wait_s:1: a slow job GET is cut when the budget runs out; the job handle comes back', async () => {
  const { r, took, gets } = await recordWith(neverAnswers, 1);
  assert.equal(gets.length, 1);
  assert.ok(took < 1500, `returned after ${took} ms (the GET was not bounded by the budget)`);
  HANDLE(r);
});

test('bounded retries share the four physical GET slots and respect Retry-After', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const starts = [];
  const { callApi } = createHttpClient({
    apiKey: 'test', baseUrl: 'http://api.test', policy: hostedHttpPolicy(),
    fetch: async () => {
      starts.push(now);
      if (starts.length === 1) return reply({}, { status: 503, headers: { 'retry-after': '7' } });
      if (starts.length === 3) return reply({}, { status: 500 });
      return reply({ status: 'processing' });
    },
  });
  await waitForJob({ maxS: 30, now: () => now, sleep: async (ms) => { now += Math.max(1, ms - 1); },
    getJob: async ({ remainingMs, dispatch }) => (await callApi('/api/v1/jobs/example', { deadline: now + remainingMs, dispatch })).json(),
  });
  assert.deepEqual(starts, [0, 7000, 12000, 17000]);
});

test('record_video wait_s:4: a retry cannot fit the five-second physical poll spacing', async () => {
  let n = 0;
  let posted = 0;
  const gets = [];
  await withServer({
    handler: (c) => {
      if (c.method === 'POST') { posted = Date.now(); return reply({ job_id: 'job_e', status: 'queued' }, { status: 202 }); }
      gets.push(Date.now() - posted);
      n += 1;
      if (n === 1) return reply({ error: 'busy' }, { status: 503, headers: { 'retry-after': '1' } });
      return reply({ id: 'job_e', type: 'video', status: 'completed', output: { format: 'mp4', download_url: 'https://pagebolt.dev/v/x/file?token=t', download_expires_at: '2026-12-18T00:00:00Z' } });
    },
  }, async (client) => {
    const r = await client.callTool({ name: 'record_video', arguments: { steps: STEPS, wait_s: 4 } });
    assert.equal(gets.length, 1, `GETs at ${JSON.stringify(gets)}`);
    assert.equal(r.structuredContent.status, 'queued');
  });
});

test('GETs without a wait budget keep their one retry (get_job after 503 Retry-After: 1; check_usage after 500)', async () => {
  for (const [name, args, status] of [['get_job', { job_id: 'job_f' }, 503], ['check_usage', {}, 500]]) {
    let n = 0;
    await withServer({
      handler: () => {
        n += 1;
        if (n === 1) return reply({ error: 'x' }, { status, headers: status === 503 ? { 'retry-after': '1' } : {} });
        return name === 'get_job' ? reply({ id: 'job_f', type: 'video', status: 'processing' }) : reply({ plan: 'scale', usage: { current: 1, limit: 10, remaining: 9 } });
      },
    }, async (client, calls) => {
      const r = await client.callTool({ name, arguments: args });
      assert.notEqual(r.isError, true, `${name}: ${textOf(r).slice(0, 200)}`);
      assert.equal(calls.length, 2, `${name}: ${calls.length} GETs`);
    });
  }
});
