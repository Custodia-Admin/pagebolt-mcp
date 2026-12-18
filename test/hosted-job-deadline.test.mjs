// Review round 2, MUST 2: record_video's job polls carry the absolute wait
// deadline into the HTTP retry decision. No GET (first or retry) starts after
// the budget, a single slow GET is cut at the budget, and when the budget runs
// out the call returns the job handle it already has. GETs without a wait
// budget (get_job, check_usage, ...) keep their one retry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withServer, reply, textOf } from './helpers/hosted.mjs';

const STEPS = [{ action: 'navigate', url: 'https://example.com' }];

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

test('record_video wait_s:2: no job GET is planned with less than 1 s of budget; the call returns at ~1 s, not at the deadline', async () => {
  let posted = 0;
  const gets = [];
  let took;
  await withServer({
    handler: (c) => {
      if (c.method === 'POST') { posted = Date.now(); return reply({ job_id: 'job_g', status: 'queued' }, { status: 202 }); }
      gets.push(Date.now() - posted);
      return reply({ id: 'job_g', type: 'video', status: 'processing' });
    },
  }, async (client) => {
    const t0 = Date.now();
    const r = await client.callTool({ name: 'record_video', arguments: { steps: STEPS, wait_s: 2 } });
    took = Date.now() - t0;
    assert.equal(r.structuredContent.job_id, 'job_g');
  });
  // The pause ends with ~1 s of budget left, so whether that second GET
  // starts is a matter of timer jitter; if it does, it is at ~1 s, never later.
  assert.ok(gets.length === 1 || gets.length === 2, `GETs at ${JSON.stringify(gets)}`);
  if (gets.length === 2) assert.ok(gets[1] >= 800 && gets[1] < 1500, `second GET at ${gets[1]} ms`);
  // Without the 1 s rule the call sleeps to the deadline (~2 s) before giving up.
  assert.ok(took < 1800, `returned after ${took} ms`);
});

test('record_video wait_s:1: a slow job GET is cut when the budget runs out; the job handle comes back', async () => {
  const { r, took, gets } = await recordWith(neverAnswers, 1);
  assert.equal(gets.length, 1);
  assert.ok(took < 1500, `returned after ${took} ms (the GET was not bounded by the budget)`);
  HANDLE(r);
});

test('record_video wait_s:4: a retry that fits in the budget still happens (503, Retry-After: 1)', async () => {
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
    assert.equal(gets.length, 2, `GETs at ${JSON.stringify(gets)}`);
    assert.ok(gets[1] >= 900 && gets[1] < 4000, `retry at ${gets[1]} ms`);
    assert.equal(r.structuredContent.status, 'completed');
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
