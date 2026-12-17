// Cancellation and the per-request deadline must cover the response BODY, not
// only the headers: a client cancel while the body is still arriving must not
// write a file afterwards, a stalled body must not keep the call (and its
// keep-alive timer) alive, and the 120 s deadline applies until the body is read
// (audit finding MCP-DIST-6). In-memory harness; test/stdio.test.mjs repeats the
// file cases over a real stdio process and real HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTestEnv, withClient, jsonResponse } from './helpers/harness.mjs';

setTestEnv();
process.env.PAGEBOLT_MCP_POLL_INTERVAL_MS = '20';
process.env.PAGEBOLT_MCP_PROGRESS_INTERVAL_MS = '25';
// Distinct values, so the timer bookkeeping below can tell our timers apart.
const DEADLINE_MS = 4321;
process.env.PAGEBOLT_MCP_REQUEST_TIMEOUT_MS = String(DEADLINE_MS);

const NAV = [{ action: 'navigate', url: 'https://example.com' }];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PDF = Buffer.from('%PDF-1.4 fake').toString('base64');

/** A response whose headers are in but whose body resolves only when `gate` does. */
function slowBody(body, gate) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: () => null },
    json: () => gate.then(() => body),
    text: () => gate.then(() => JSON.stringify(body)),
    arrayBuffer: () => gate.then(() => Buffer.from(JSON.stringify(body))),
  };
}

async function inScratchDir(fn) {
  const prev = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'pagebolt-cancel-'));
  process.chdir(dir);
  try { await fn(dir); } finally { process.chdir(prev); rmSync(dir, { recursive: true, force: true }); }
}

/** Track the heartbeat intervals and request-deadline timeouts created while fn runs. */
async function trackTimers(fn) {
  const live = new Set();
  const { setInterval: si, clearInterval: ci, setTimeout: st, clearTimeout: ct } = globalThis;
  globalThis.setInterval = (f, ms, ...a) => { const h = si(f, ms, ...a); if (ms === 25) live.add(h); return h; };
  globalThis.clearInterval = (h) => { live.delete(h); return ci(h); };
  globalThis.setTimeout = (f, ms, ...a) => {
    if (ms !== DEADLINE_MS) return st(f, ms, ...a);
    const h = st((...x) => { live.delete(h); f(...x); }, ms, ...a);
    live.add(h);
    return h;
  };
  globalThis.clearTimeout = (h) => { live.delete(h); return ct(h); };
  try {
    await fn(live);
  } finally {
    Object.assign(globalThis, { setInterval: si, clearInterval: ci, setTimeout: st, clearTimeout: ct });
  }
}

for (const [label, tool, args, file] of [
  ['generate_pdf', 'generate_pdf', { url: 'https://example.com', saveTo: 'out.pdf' }, 'out.pdf'],
  ['record_video (sync, saveTo)', 'record_video', { steps: NAV, saveTo: 'rec.mp4' }, 'rec.mp4'],
]) {
  test(`cancelling ${label} while the response body is still arriving writes no file, and clears its timers`, async () => {
    await inScratchDir(async () => {
      await trackTimers(async (live) => {
        let release;
        const gate = new Promise((r) => { release = r; });
        const controller = new AbortController();
        await withClient(() => {
          setTimeout(() => controller.abort('user pressed stop'), 30); // after the headers arrived
          return slowBody({ data: PDF, format: 'mp4', size_bytes: 13, duration_ms: 5 }, gate);
        }, async (client, calls) => {
          await assert.rejects(client.callTool({ name: tool, arguments: args }, undefined, { signal: controller.signal, onprogress: () => {} }));
          await wait(50);
          assert.equal(live.size, 0, 'heartbeat and request-deadline timers must be cleared on cancel');
          release(); // the body completes after the cancel
          await wait(100);
          assert.equal(existsSync(file), false, `${file} must not be written after cancellation`);
          assert.equal(calls.length, 1, 'no retry after cancellation');
        });
      });
    });
  });
}

test('cancelling record_video while a poll response body is stalled ends the call and its timers', async () => {
  await trackTimers(async (live) => {
    let polls = 0;
    const controller = new AbortController();
    const progressAfterCancel = [];
    let cancelled = false;
    await withClient((call) => {
      if (call.url.endsWith('/api/v1/video')) return jsonResponse({ job_id: 'job_s', status: 'queued' }, { status: 202 });
      polls++;
      if (polls < 2) return jsonResponse({ id: 'job_s', status: 'processing' });
      setTimeout(() => { cancelled = true; controller.abort('stop'); }, 30);
      return slowBody({ id: 'job_s', status: 'processing' }, new Promise(() => {})); // never completes
    }, async (client) => {
      await assert.rejects(client.callTool(
        { name: 'record_video', arguments: { steps: NAV } },
        undefined,
        { signal: controller.signal, onprogress: (p) => { if (cancelled) progressAfterCancel.push(p); } },
      ));
      await wait(150); // six heartbeat intervals
      assert.equal(live.size, 0, 'the heartbeat interval and the request deadline must be cleared');
      assert.equal(polls, 2, 'no further polls');
    });
    assert.deepEqual(progressAfterCancel, []);
  });
});

test('the request deadline covers the response body: a stalled body times out with the usual error', async () => {
  const prev = process.env.PAGEBOLT_MCP_REQUEST_TIMEOUT_MS;
  process.env.PAGEBOLT_MCP_REQUEST_TIMEOUT_MS = '200';
  try {
    await withClient(() => slowBody({ plan: 'starter', usage: { current: 1, limit: 2, remaining: 1 } }, new Promise(() => {})), async (client, calls) => {
      const started = Date.now();
      const r = await Promise.race([
        client.callTool({ name: 'check_usage', arguments: {} }),
        wait(3000).then(() => 'still pending after 3000ms'),
      ]);
      assert.notEqual(r, 'still pending after 3000ms', 'a stalled body must hit the request deadline');
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /PageBolt API error: request timed out after 0\.2s\. The target site may be slow or unresponsive\./);
      assert.ok(Date.now() - started < 2000);
      assert.equal(calls.length, 1, 'a timeout is not retried (same as a header timeout)');
    });
  } finally {
    process.env.PAGEBOLT_MCP_REQUEST_TIMEOUT_MS = prev;
  }
});
