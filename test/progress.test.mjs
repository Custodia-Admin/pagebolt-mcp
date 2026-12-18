// Progress notifications for long-running calls (notifications only: the
// requests and their timing stay those of 1.17.1).
// Short intervals come from the PAGEBOLT_MCP_POLL_INTERVAL_MS /
// PAGEBOLT_MCP_PROGRESS_INTERVAL_MS test hooks (defaults: 2 s poll, 5 s heartbeat).
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv, withClient, jsonResponse } from './helpers/harness.mjs';

setTestEnv();
process.env.PAGEBOLT_MCP_POLL_INTERVAL_MS = '20';
process.env.PAGEBOLT_MCP_PROGRESS_INTERVAL_MS = '25';

const NAV = [{ action: 'navigate', url: 'https://example.com' }];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('record_video sends a progress notification per job poll when the client asks for progress', async () => {
  let polls = 0;
  const progress = [];
  await withClient((call) => {
    if (call.url.endsWith('/api/v1/video')) return jsonResponse({ job_id: 'job_p', status: 'queued' }, { status: 202 });
    polls++;
    return jsonResponse(polls < 4
      ? { id: 'job_p', status: 'processing' }
      : { id: 'job_p', status: 'completed', output: { format: 'mp4', url: 'https://pagebolt.dev/v/job_p', duration_ms: 1000 } });
  }, async (client) => {
    const r = await client.callTool(
      { name: 'record_video', arguments: { steps: NAV } },
      undefined,
      { onprogress: (p) => progress.push(p) },
    );
    assert.notEqual(r.isError, true);
    assert.match(r.content[0].text, /Video recorded successfully \(hosted\)/);
  });
  assert.equal(polls, 4);
  const pollMsgs = progress.filter((p) => /^Job job_p: /.test(p.message));
  assert.equal(pollMsgs.length, 4);
  assert.match(pollMsgs[0].message, /processing/);
  assert.match(pollMsgs[3].message, /completed/);
  const values = progress.map((p) => p.progress);
  assert.deepEqual(values, [...values].sort((a, b) => a - b), 'progress must increase');
  assert.equal(new Set(values).size, values.length, 'progress must strictly increase');
});

test('no progressToken: no notifications, same result', async () => {
  let notified = 0;
  await withClient((call) => (call.url.endsWith('/api/v1/video')
    ? jsonResponse({ job_id: 'job_q', status: 'queued' }, { status: 202 })
    : jsonResponse({ id: 'job_q', status: 'completed', output: { url: 'https://pagebolt.dev/v/job_q' } })), async (client) => {
    client.setNotificationHandler((await import('@modelcontextprotocol/sdk/types.js')).ProgressNotificationSchema, () => { notified++; });
    const r = await client.callTool({ name: 'record_video', arguments: { steps: NAV } });
    assert.notEqual(r.isError, true);
  });
  assert.equal(notified, 0);
});

test('a cancel stops the progress notifications; the call itself runs on as in 1.17.1 (no answer is sent)', async () => {
  const controller = new AbortController();
  const progress = [];
  let polls = 0;
  let progressAtCancel = -1;
  await withClient((call) => {
    if (call.url.endsWith('/api/v1/video')) return jsonResponse({ job_id: 'job_c', status: 'queued' }, { status: 202 });
    polls++;
    if (polls === 3) { progressAtCancel = progress.length; controller.abort('user pressed stop'); }
    return jsonResponse({ id: 'job_c', status: polls < 6 ? 'processing' : 'completed', output: { format: 'mp4', url: 'https://pagebolt.dev/v/job_c' } });
  }, async (client) => {
    await assert.rejects(
      client.callTool({ name: 'record_video', arguments: { steps: NAV } }, undefined, {
        signal: controller.signal,
        onprogress: (p) => progress.push(p),
      }),
      (err) => /user pressed stop|abort/i.test(String(err && (err.message || err))),
    );
    await wait(300);
    assert.equal(polls, 6, 'polling goes on to completion, as on 1.17.1 (cancel support is a separate change)');
    assert.equal(progress.length, progressAtCancel, 'no progress notification after the cancel');
  });
});

test('a slow single request sends keep-alive progress (heartbeat) while it runs', async () => {
  const progress = [];
  await withClient(async () => {
    await wait(150);
    return jsonResponse({ status: 'success', goal: 'g', steps_taken: 1, trace: [] });
  }, async (client) => {
    const r = await client.callTool(
      { name: 'act_on_page', arguments: { url: 'https://example.com', goal: 'Find pricing' } },
      undefined,
      { onprogress: (p) => progress.push(p), resetTimeoutOnProgress: true },
    );
    assert.notEqual(r.isError, true);
  });
  assert.ok(progress.length >= 2, `expected heartbeats, got ${progress.length}`);
  assert.match(progress[0].message, /^act_on_page: working/);
});
