// Stdio transport for the PageBolt MCP server.
//
// Same wire format as the SDK's StdioServerTransport (one JSON-RPC message per
// line on stdin/stdout), with a different policy for very large messages:
//
// - SDK 1.26 read messages of any size. SDK >= 1.27 closes the whole transport
//   when its read buffer passes 10 MiB, so one big inline-HTML request made the
//   server go silent (not even ping was answered).
// - Here a message may be up to MAX_MESSAGE_BYTES. That covers the largest JSON
//   body the PageBolt API accepts on any route this server calls (5 MiB,
//   express.json limit on /api/v1/og-image; the other tool routes take 2 MiB),
//   even when the client escapes non-ASCII text as \uXXXX (up to 3x the UTF-8
//   size), plus 1 MiB for the JSON-RPC envelope.
// - A longer line is skipped (never buffered): a request gets a JSON-RPC error
//   with its own id (-32600, "too large"), a notification is dropped, and the
//   transport keeps reading the next line. Memory stays bounded by the limit.
import process from 'node:process';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';

const MiB = 1024 * 1024;
export const API_MAX_TOOL_BODY_BYTES = 5 * MiB;
export const MAX_MESSAGE_BYTES = 3 * API_MAX_TOOL_BODY_BYTES + 1 * MiB;
export const MESSAGE_TOO_LARGE = -32600; // JSON-RPC "Invalid Request"

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

/**
 * Streams over one JSON text and remembers the raw value of the TOP-LEVEL
 * "id" member (nested "id" keys and "id" inside strings are ignored). Used on
 * lines too large to keep, so the error response can carry the request's id.
 */
export class TopLevelIdScanner {
  constructor() {
    this.depth = 0;
    this.inString = false;
    this.escaped = false;
    this.key = null; // bytes of the top-level key being read, or null
    this.lastKey = null; // last complete top-level key
    this.expectKey = false; // at depth 1, the next string is a key
    this.capturing = false; // reading the value of top-level "id"
    this.value = [];
    this.id = undefined;
  }

  feed(buf) {
    for (let i = 0; i < buf.length; i++) {
      const c = buf[i];
      if (this.capturing && this.value.length < 512) this.value.push(c);
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === BACKSLASH) this.escaped = true;
        else if (c === QUOTE) {
          this.inString = false;
          if (this.key) { this.lastKey = Buffer.from(this.key).toString('utf8'); this.key = null; }
          continue;
        }
        if (this.key && this.key.length < 16) this.key.push(c);
        continue;
      }
      if (c === QUOTE) {
        this.inString = true;
        if (this.depth === 1 && this.expectKey) { this.key = []; this.expectKey = false; }
        continue;
      }
      if (c === 0x7b || c === 0x5b) { // { [
        this.depth++;
        if (this.depth === 1 && c === 0x7b) this.expectKey = true;
        continue;
      }
      if (c === 0x7d || c === 0x5d) { // } ]
        if (this.depth === 1) this.finishValue(true);
        this.depth--;
        continue;
      }
      if (this.depth !== 1) continue;
      if (c === 0x3a) { // :
        if (this.lastKey === 'id' && this.id === undefined) { this.capturing = true; this.value = []; }
        this.lastKey = null;
      } else if (c === 0x2c) { // ,
        this.finishValue(true);
        this.expectKey = true;
      }
    }
  }

  finishValue(dropLast) {
    if (!this.capturing) return;
    this.capturing = false;
    const raw = Buffer.from(dropLast ? this.value.slice(0, -1) : this.value).toString('utf8').trim();
    try {
      const v = JSON.parse(raw);
      if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) this.id = v;
    } catch {
      // not a usable id
    }
  }
}

/**
 * Splits a byte stream into lines of at most `maxBytes` bytes. push() returns
 * the events found in the chunk, in order: { line } for a complete line, or
 * { oversized: { id, bytes } } for a line that exceeded the limit.
 */
export class BoundedLineReader {
  constructor(maxBytes = MAX_MESSAGE_BYTES) {
    this.maxBytes = maxBytes;
    this.parts = [];
    this.size = 0;
    this.skipping = null; // { scanner, bytes } while discarding an oversized line
  }

  push(chunk) {
    const events = [];
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl === -1 ? chunk.length : nl;
      const piece = chunk.subarray(start, end);
      if (this.skipping) {
        this.skipping.scanner.feed(piece);
        this.skipping.bytes += piece.length;
      } else if (this.size + piece.length > this.maxBytes) {
        const scanner = new TopLevelIdScanner();
        for (const p of this.parts) scanner.feed(p);
        scanner.feed(piece);
        this.skipping = { scanner, bytes: this.size + piece.length };
        this.parts = [];
        this.size = 0;
      } else if (piece.length) {
        this.parts.push(piece);
        this.size += piece.length;
      }
      if (nl === -1) break;
      if (this.skipping) {
        events.push({ oversized: { id: this.skipping.scanner.id, bytes: this.skipping.bytes } });
        this.skipping = null;
      } else {
        const buf = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.size);
        this.parts = [];
        this.size = 0;
        events.push({ line: buf.toString('utf8').replace(/\r$/, '') });
      }
      start = nl + 1;
    }
    return events;
  }

  clear() {
    this.parts = [];
    this.size = 0;
    this.skipping = null;
  }
}

/** MCP server transport over stdin/stdout (the SDK Transport interface). */
export class PageBoltStdioTransport {
  constructor(stdin = process.stdin, stdout = process.stdout, { maxMessageBytes = MAX_MESSAGE_BYTES } = {}) {
    this._stdin = stdin;
    this._stdout = stdout;
    this._started = false;
    this._reader = new BoundedLineReader(maxMessageBytes);
    this._maxMessageBytes = maxMessageBytes;
    this._ondata = (chunk) => {
      let events;
      try {
        events = this._reader.push(chunk);
      } catch (error) {
        this._reader.clear();
        this.onerror?.(error);
        return;
      }
      for (const ev of events) {
        if (ev.oversized) this._rejectOversized(ev.oversized);
        else this._deliver(ev.line);
      }
    };
    this._onerror = (error) => { this.onerror?.(error); };
  }

  async start() {
    if (this._started) {
      throw new Error('PageBoltStdioTransport already started! If using Server class, note that connect() calls start() automatically.');
    }
    this._started = true;
    this._stdin.on('data', this._ondata);
    this._stdin.on('error', this._onerror);
  }

  _deliver(line) {
    let message;
    try {
      message = JSONRPCMessageSchema.parse(JSON.parse(line));
    } catch (error) {
      this.onerror?.(error);
      return;
    }
    this.onmessage?.(message);
  }

  _rejectOversized({ id, bytes }) {
    const text = `Request too large: ${bytes} bytes exceeds this MCP server's limit of ${this._maxMessageBytes} bytes per message ` +
      `(the PageBolt API accepts at most ${API_MAX_TOOL_BODY_BYTES} bytes of JSON per request). Send less inline content, e.g. a URL instead of inline HTML.`;
    this.onerror?.(new Error(text));
    if (id === undefined) return; // a notification (or no usable id): nothing to answer
    this.send({ jsonrpc: '2.0', id, error: { code: MESSAGE_TOO_LARGE, message: text } }).catch((error) => this.onerror?.(error));
  }

  async close() {
    this._stdin.off('data', this._ondata);
    this._stdin.off('error', this._onerror);
    if (this._stdin.listenerCount('data') === 0) this._stdin.pause();
    this._reader.clear();
    this.onclose?.();
  }

  send(message) {
    return new Promise((resolve) => {
      const json = JSON.stringify(message) + '\n';
      if (this._stdout.write(json)) resolve();
      else this._stdout.once('drain', resolve);
    });
  }
}
