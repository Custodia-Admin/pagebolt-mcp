// Unit tests for src/stdio-transport.mjs: line splitting with a size limit and
// the top-level id scanner used to answer oversized requests. The end-to-end
// behaviour (real process) is in test/stdio.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { BoundedLineReader, TopLevelIdScanner, PageBoltStdioTransport, MAX_MESSAGE_BYTES, API_MAX_TOOL_BODY_BYTES } from '../src/stdio-transport.mjs';

const scan = (text, chunk = text.length) => {
  const s = new TopLevelIdScanner();
  const buf = Buffer.from(text);
  for (let i = 0; i < buf.length; i += chunk) s.feed(buf.subarray(i, i + chunk));
  s.finishValue(false);
  return s.id;
};

test('limit: 6x the 5 MiB og-image body (every byte as a \\uXXXX escape) plus 1 MiB of envelope', () => {
  assert.equal(API_MAX_TOOL_BODY_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_MESSAGE_BYTES, 31 * 1024 * 1024);
  // The worst case: every byte of the largest body the API accepts, sent as \u0061.
  assert.ok(6 * API_MAX_TOOL_BODY_BYTES + 4096 <= MAX_MESSAGE_BYTES);
});

test('id scanner: finds only the top-level id, wherever it is, across any chunking', () => {
  const cases = [
    ['{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"id":"no"}}', 7],
    ['{"method":"tools/call","params":{"arguments":{"id":1,"html":"\\"id\\":5"},"_meta":{"id":2}},"jsonrpc":"2.0","id":"req-\\"9\\""}', 'req-"9"'],
    ['{ "params" : [ {"id": 3} ], "id" : 0 }', 0],
    ['{"method":"notifications/progress","params":{"id":4}}', undefined],
    ['{"id":{"x":1},"method":"m"}', undefined],
    ['{"id":null,"method":"m"}', undefined],
    // an escaped "id" key is still the id (JSON.parse decodes it)
    ['{"method":"m","\\u0069d":5}', 5],
    ['{"method":"m","\\u0069\\u0064":"e"}', 'e'],
    // long string ids (512 and 5000 characters) are recovered whole
    [`{"method":"m","params":{},"id":"${'L'.repeat(512)}"}`, 'L'.repeat(512)],
    [`{"id":"${'M'.repeat(5000)}","method":"m"}`, 'M'.repeat(5000)],
  ];
  for (const [text, id] of cases) {
    for (const chunk of [1, 2, 3, 7, text.length]) {
      assert.equal(scan(text, chunk), id, `${text} (chunk ${chunk})`);
    }
  }
});

test('line reader: several messages per chunk, a message split over chunks, CRLF', () => {
  const r = new BoundedLineReader(100);
  assert.deepEqual(r.push(Buffer.from('{"a":1}\n{"b"')), [{ line: '{"a":1}' }]);
  assert.deepEqual(r.push(Buffer.from(':2}\r\n{"c":3}\n')), [{ line: '{"b":2}' }, { line: '{"c":3}' }]);
});

test('line reader: an oversized line is skipped (not buffered), reported with its id, and the next line is read normally', () => {
  const r = new BoundedLineReader(64);
  const big = `{"method":"tools/call","params":{"html":"${'x'.repeat(500)}"},"jsonrpc":"2.0","id":42}`;
  const events = [];
  const all = Buffer.from(`${big}\n{"jsonrpc":"2.0","id":43,"method":"ping"}\n`);
  for (let i = 0; i < all.length; i += 10) {
    events.push(...r.push(all.subarray(i, i + 10)));
    assert.ok(r.size <= 64, 'never buffers more than the limit');
  }
  assert.deepEqual(events, [
    { oversized: { id: 42, bytes: Buffer.byteLength(big) } },
    { line: '{"jsonrpc":"2.0","id":43,"method":"ping"}' },
  ]);
});

test('line reader: a line of exactly the limit is accepted', () => {
  const r = new BoundedLineReader(10);
  assert.deepEqual(r.push(Buffer.from('0123456789\n01234567890\n')), [
    { line: '0123456789' },
    { oversized: { id: undefined, bytes: 11 } },
  ]);
});

/** A transport on in-memory streams; returns it plus the lines written to "stdout". */
async function memTransport(opts) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const out = [];
  stdout.on('data', (d) => { for (const l of String(d).split('\n')) if (l) out.push(JSON.parse(l)); });
  const t = new PageBoltStdioTransport(stdin, stdout, opts);
  const got = [];
  t.onmessage = (m) => got.push(m);
  t.onerror = () => {};
  await t.start();
  return { t, stdin, stdout, out, got };
}

test('transport: an oversized request always gets an answer (its id when recoverable, otherwise id null); a notification never does', async () => {
  const { stdin, out, got } = await memTransport({ maxMessageBytes: 100 });
  const pad = 'x'.repeat(200);
  stdin.write(`{"jsonrpc":"2.0","method":"tools/call","params":{"h":"${pad}"},"id":"${'L'.repeat(512)}"}\n`);
  stdin.write(`{"jsonrpc":"2.0","method":"tools/call","params":{"h":"${pad}"},"\\u0069d":9}\n`);
  stdin.write(`{"jsonrpc":"2.0","method":"tools/call","params":{"h":"${pad}"},"id":{"x":1}}\n`);
  stdin.write(`{"jsonrpc":"2.0","method":"tools/call","params":{"h":"${pad}"},"id":"${'Z'.repeat(70 * 1024)}"}\n`);
  stdin.write(`not json at all ${pad}\n`);
  stdin.write(`{"jsonrpc":"2.0","method":"notifications/progress","params":{"h":"${pad}"}}\n`);
  stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(out.map((m) => [m.id, m.error && m.error.code]), [['L'.repeat(512), -32600], [9, -32600], [null, -32600], [null, -32600], [null, -32600]]);
  assert.deepEqual(got.map((m) => m.id), [1], 'the next message is still delivered');
});

test('transport lifecycle: close() settles a send that is waiting for drain', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough({ highWaterMark: 16 }); // nobody reads it: write() returns false
  const t = new PageBoltStdioTransport(stdin, stdout);
  t.onerror = () => {};
  let closed = 0;
  t.onclose = () => { closed++; };
  await t.start();
  let settled = false;
  const pending = t.send({ jsonrpc: '2.0', id: 1, result: { pad: 'x'.repeat(1000) } }).then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, 'the write is waiting for drain');
  await t.close();
  await Promise.race([pending, new Promise((r) => setTimeout(r, 500))]);
  assert.equal(settled, true, 'close() must settle the pending send');
  await t.close();
  assert.equal(closed, 1, 'onclose fires once');
});

test('transport lifecycle: stdin EOF with nothing in flight closes the transport', async () => {
  const stdin = new PassThrough();
  const t = new PageBoltStdioTransport(stdin, new PassThrough());
  let closed = 0;
  t.onclose = () => { closed++; };
  await t.start();
  stdin.end();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(closed, 1);
});

test('transport lifecycle: stdin EOF drains: in-flight requests are answered, then the transport closes', async () => {
  const { t, stdin, out, got } = await memTransport();
  let closed = 0;
  t.onclose = () => { closed++; };
  stdin.write('{"jsonrpc":"2.0","id":0,"method":"tools/call","params":{}}\n{"jsonrpc":"2.0","id":"","method":"ping"}\n{"jsonrpc":"2.0","id":5,"method":"ping"}\n');
  stdin.end('{"jsonrpc":"2.0","id":6,"method":"ping"}'); // no newline before EOF: never read (as on base)
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(got.map((m) => m.id), [0, '', 5]);
  assert.equal(closed, 0, 'not closed while requests are in flight');
  // A notification for another id and a server->client request do not count.
  await t.send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 1, progress: 1 } });
  await t.send({ jsonrpc: '2.0', id: 99, result: {} }); // not a request it received
  await t.send({ jsonrpc: '2.0', id: 0, result: { content: [] } });
  await t.send({ jsonrpc: '2.0', id: '', result: {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(closed, 0, 'id 5 is still in flight');
  await t.send({ jsonrpc: '2.0', id: 5, error: { code: -32603, message: 'x' } });
  await new Promise((r) => setImmediate(r));
  assert.equal(closed, 1, 'closed once the last in-flight request is answered');
  assert.deepEqual(out.filter((m) => 'result' in m || 'error' in m).map((m) => m.id), [99, 0, '', 5], 'every answer was written');
});

test('transport lifecycle: after stdin EOF a cancelled request is not waited for', async () => {
  const { t, stdin } = await memTransport();
  let closed = 0;
  t.onclose = () => { closed++; };
  stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{}}\n');
  stdin.end('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}\n');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(closed, 0, 'id 2 is still in flight');
  await t.send({ jsonrpc: '2.0', id: 2, result: {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(closed, 1);
});

test('transport lifecycle: an error on stdout (EPIPE) is reported and closes the transport, without throwing', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const t = new PageBoltStdioTransport(stdin, stdout);
  const errors = [];
  t.onerror = (e) => errors.push(e);
  let closed = 0;
  t.onclose = () => { closed++; };
  await t.start();
  stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await new Promise((r) => setImmediate(r));
  assert.equal(closed, 1);
  assert.ok(errors.some((e) => e.code === 'EPIPE'));
  await t.send({ jsonrpc: '2.0', id: 2, result: {} }); // after close: settles, never throws
});
