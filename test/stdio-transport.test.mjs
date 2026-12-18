// Unit tests for src/stdio-transport.mjs: line splitting (messages of any
// size, as on base 31fb519 / SDK 1.26) and the transport lifecycle. The
// end-to-end behaviour (real process) is in test/stdio.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import * as transportModule from '../src/stdio-transport.mjs';

const { LineReader, PageBoltStdioTransport } = transportModule;

test('no message-size limit is exported or enforced (base read messages of any size)', () => {
  assert.deepEqual(Object.keys(transportModule).sort(), ['LineReader', 'PageBoltStdioTransport']);
});

test('line reader: several messages per chunk, a message split over chunks, CRLF, empty lines', () => {
  const r = new LineReader();
  assert.deepEqual(r.push(Buffer.from('{"a":1}\n{"b"')), ['{"a":1}']);
  assert.deepEqual(r.push(Buffer.from(':2}\r\n\n{"c":3}\n')), ['{"b":2}', '', '{"c":3}']);
});

test('line reader: a multi-byte character split across chunks is decoded whole', () => {
  const r = new LineReader();
  const buf = Buffer.from('{"t":"é€😀"}\n');
  const out = [];
  for (let i = 0; i < buf.length; i++) out.push(...r.push(buf.subarray(i, i + 1)));
  assert.deepEqual(out, ['{"t":"é€😀"}']);
});

/** A transport on in-memory streams; returns it plus the lines written to "stdout". */
async function memTransport() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const out = [];
  stdout.on('data', (d) => { for (const l of String(d).split('\n')) if (l) out.push(JSON.parse(l)); });
  const t = new PageBoltStdioTransport(stdin, stdout);
  const got = [];
  const errors = [];
  t.onmessage = (m) => got.push(m);
  t.onerror = (e) => errors.push(e);
  await t.start();
  return { t, stdin, stdout, out, got, errors };
}

test('transport: a 40 MiB message in 64 KiB chunks is delivered whole, then the next one', async () => {
  const { stdin, got, out } = await memTransport();
  const big = Buffer.from(`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"x","arguments":{"html":"${'a'.repeat(40 * 1024 * 1024)}"}}}\n{"jsonrpc":"2.0","id":8,"method":"ping"}\n`);
  for (let i = 0; i < big.length; i += 65536) stdin.write(big.subarray(i, i + 65536));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got.map((m) => m.id), [7, 8]);
  assert.equal(got[0].params.arguments.html.length, 40 * 1024 * 1024);
  assert.deepEqual(out, [], 'nothing is answered by the transport itself');
});

test('transport: a line that is not a JSON-RPC message is reported and skipped (as SDK 1.26 did); the next is delivered', async () => {
  const { stdin, got, errors, out } = await memTransport();
  stdin.write('not json at all\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got.map((m) => m.id), [1]);
  assert.equal(errors.length, 1);
  assert.deepEqual(out, []);
});

test('transport: every chunking of a message stream gives what the SDK ReadBuffer (no size limit, as in SDK 1.26) gives', async () => {
  const { ReadBuffer } = await import('@modelcontextprotocol/sdk/shared/stdio.js');
  const stream = Buffer.from([
    '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    '',
    'not json',
    '{"jsonrpc":"2.0","id":"é€😀","method":"tools/call","params":{"name":"x","arguments":{"t":"' + 'z'.repeat(5000) + '"}}}\r',
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":0}}',
    '{"jsonrpc":"2.0","id":0,"method":"ping"}',
    '{"jsonrpc":"2.0","id":9,"method":"ping"}', // no newline after it: never read
  ].join('\n'));
  const reference = () => {
    const rb = new ReadBuffer({ maxBufferSize: Infinity });
    rb.append(stream);
    const out = [];
    for (;;) {
      try {
        const m = rb.readMessage();
        if (m === null) break;
        out.push(['message', m]);
      } catch {
        out.push(['error']);
      }
    }
    return out;
  };
  const expected = reference();
  assert.equal(expected.filter(([k]) => k === 'message').length, 4);
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let round = 0; round < 200; round++) {
    const stdin = new PassThrough();
    const t = new PageBoltStdioTransport(stdin, new PassThrough());
    const got = [];
    t.onmessage = (m) => got.push(['message', m]);
    t.onerror = () => got.push(['error']);
    await t.start();
    for (let i = 0; i < stream.length;) {
      const n = round === 0 ? 1 : 1 + rand(round < 100 ? 7 : 4096);
      stdin.write(stream.subarray(i, i + n));
      i += n;
    }
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(got, expected, `chunking round ${round}`);
  }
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
