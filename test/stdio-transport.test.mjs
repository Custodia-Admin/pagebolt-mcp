// Unit tests for src/stdio-transport.mjs: line splitting with a size limit and
// the top-level id scanner used to answer oversized requests. The end-to-end
// behaviour (real process) is in test/stdio.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BoundedLineReader, TopLevelIdScanner, MAX_MESSAGE_BYTES, API_MAX_TOOL_BODY_BYTES } from '../src/stdio-transport.mjs';

const scan = (text, chunk = text.length) => {
  const s = new TopLevelIdScanner();
  const buf = Buffer.from(text);
  for (let i = 0; i < buf.length; i += chunk) s.feed(buf.subarray(i, i + chunk));
  s.finishValue(false);
  return s.id;
};

test('limit: 3x the 5 MiB og-image body (\\u-escaped text) plus 1 MiB of envelope', () => {
  assert.equal(API_MAX_TOOL_BODY_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_MESSAGE_BYTES, 16 * 1024 * 1024);
});

test('id scanner: finds only the top-level id, wherever it is, across any chunking', () => {
  const cases = [
    ['{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"id":"no"}}', 7],
    ['{"method":"tools/call","params":{"arguments":{"id":1,"html":"\\"id\\":5"},"_meta":{"id":2}},"jsonrpc":"2.0","id":"req-\\"9\\""}', 'req-"9"'],
    ['{ "params" : [ {"id": 3} ], "id" : 0 }', 0],
    ['{"method":"notifications/progress","params":{"id":4}}', undefined],
    ['{"id":{"x":1},"method":"m"}', undefined],
    ['{"id":null,"method":"m"}', undefined],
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
