// Stdio transport for the PageBolt MCP server.
//
// Same wire format as the SDK's StdioServerTransport (one JSON-RPC message per
// line on stdin/stdout), with a different policy for very large messages:
//
// - SDK 1.26 read messages of any size. SDK >= 1.27 closes the whole transport
//   when its read buffer passes 10 MiB, so one big inline-HTML request made the
//   server go silent (not even ping was answered).
// - Here a message may be up to MAX_MESSAGE_BYTES. That covers every request
//   the PageBolt API could accept: its largest JSON body on a route this server
//   calls is 5 MiB (express.json limit on /api/v1/og-image; the other tool
//   routes take 2 MiB), and a client may escape every byte of it as \uXXXX
//   (6 bytes per byte), plus 1 MiB for the JSON-RPC envelope.
// - A longer line is skipped (never buffered) and always answered with a
//   JSON-RPC error (-32600, "too large"): with the request's id when it can be
//   recovered (top-level "id", also when the key is escaped), otherwise with
//   id null. Only a well-formed notification (top-level "method", no "id") is
//   dropped without an answer, as JSON-RPC requires. The transport keeps
//   reading the next line. Memory stays bounded by the limit.
import process from 'node:process';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';

const MiB = 1024 * 1024;
export const API_MAX_TOOL_BODY_BYTES = 5 * MiB;
export const MAX_MESSAGE_BYTES = 6 * API_MAX_TOOL_BODY_BYTES + 1 * MiB;
export const MESSAGE_TOO_LARGE = -32600; // JSON-RPC "Invalid Request"

const QUOTE = 0x22;
const MAX_KEY_BYTES = 64; // enough for "id" with every character escaped
const MAX_ID_BYTES = 64 * 1024; // longer ids are answered with id null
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
    this.valueTooLong = false;
    this.id = undefined;
    this.sawId = false; // a top-level "id" member exists (usable or not)
    this.sawMethod = false; // a top-level "method" member exists
    this.complete = false; // the top-level object was closed
    this.malformed = false;
  }

  /** True when the text is a well-formed notification: answering it would break JSON-RPC. */
  get isNotification() {
    return this.complete && !this.malformed && this.sawMethod && !this.sawId;
  }

  feed(buf) {
    for (let i = 0; i < buf.length; i++) {
      const c = buf[i];
      if (this.capturing) {
        if (this.value.length < MAX_ID_BYTES) this.value.push(c);
        else this.valueTooLong = true;
      }
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === BACKSLASH) this.escaped = true;
        else if (c === QUOTE) {
          this.inString = false;
          if (this.key) { this.lastKey = decodeKey(this.key); this.key = null; }
          continue;
        }
        if (this.key && this.key.length <= MAX_KEY_BYTES) this.key.push(c);
        continue;
      }
      if (c === QUOTE) {
        this.inString = true;
        if (this.depth === 1 && this.expectKey) { this.key = []; this.expectKey = false; }
        continue;
      }
      if (c === 0x7b || c === 0x5b) { // { [
        if (this.complete) this.malformed = true;
        this.depth++;
        if (this.depth === 1 && c === 0x7b) this.expectKey = true;
        continue;
      }
      if (c === 0x7d || c === 0x5d) { // } ]
        if (this.depth === 1) { this.finishValue(true); this.complete = true; }
        this.depth--;
        if (this.depth < 0) this.malformed = true;
        continue;
      }
      if (this.depth !== 1) continue;
      if (c === 0x3a) { // :
        if (this.lastKey === 'id') {
          if (this.sawId) this.malformed = true; // duplicate "id": do not guess
          this.sawId = true;
          this.capturing = true;
          this.value = [];
          this.valueTooLong = false;
        } else if (this.lastKey === 'method') this.sawMethod = true;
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
    if (this.valueTooLong || this.malformed) { this.id = undefined; return; }
    const raw = Buffer.from(dropLast ? this.value.slice(0, -1) : this.value).toString('utf8').trim();
    try {
      const v = JSON.parse(raw);
      if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) this.id = v;
    } catch {
      // not a usable id
    }
  }
}

function decodeKey(bytes) {
  if (bytes.length > MAX_KEY_BYTES) return null;
  const raw = Buffer.from(bytes).toString('utf8');
  if (!raw.includes('\\')) return raw;
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return null;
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
        const { scanner } = this.skipping;
        events.push({ oversized: { id: scanner.id, bytes: this.skipping.bytes, ...(scanner.isNotification ? { notification: true } : {}) } });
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

/**
 * MCP server transport over stdin/stdout (the SDK Transport interface).
 *
 * Lifecycle:
 * - stdin EOF DRAINS, it never cancels: no further message is read (a final
 *   line without a newline is dropped, as SDK 1.26 did), every request already
 *   received runs to completion under its own deadlines and its answer is
 *   written, and once none is left the transport closes, so the process exits
 *   (code 0). Same as base 31fb519, where `printf '<initialize>\n<tools/call>\n'
 *   | npx pagebolt-mcp` gets its answer and its file; and the MCP stdio
 *   shutdown sequence (the client closes stdin, waits, then signals). A
 *   request the client cancelled (notifications/cancelled) is not waited for.
 * - An error on stdout (EPIPE: the client stopped reading) is reported via
 *   onerror and closes the transport (the SDK then aborts in-flight handlers:
 *   nobody can read their answers) instead of crashing the process.
 * - close() is idempotent and settles every send() that is still waiting for
 *   'drain'; send() after close() settles at once.
 */
export class PageBoltStdioTransport {
  constructor(stdin = process.stdin, stdout = process.stdout, { maxMessageBytes = MAX_MESSAGE_BYTES } = {}) {
    this._stdin = stdin;
    this._stdout = stdout;
    this._started = false;
    this._closed = false;
    this._waitingForDrain = new Set();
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
    this._ended = false; // stdin EOF seen: draining
    this._inFlight = new Map(); // request id key -> number of unanswered requests with it
    this._onend = () => {
      this._ended = true;
      this._stdin.off('data', this._ondata);
      this._reader.clear();
      this._closeIfDrained();
    };
    this._onstdouterror = (error) => {
      this.onerror?.(error);
      this.close().catch(() => {});
    };
  }

  async start() {
    if (this._started) {
      throw new Error('PageBoltStdioTransport already started! If using Server class, note that connect() calls start() automatically.');
    }
    this._started = true;
    this._stdin.on('data', this._ondata);
    this._stdin.on('error', this._onerror);
    this._stdin.on('end', this._onend);
    this._stdout.on('error', this._onstdouterror);
  }

  _deliver(line) {
    let message;
    try {
      message = JSONRPCMessageSchema.parse(JSON.parse(line));
    } catch (error) {
      this.onerror?.(error);
      return;
    }
    this._track(message);
    this.onmessage?.(message);
  }

  /** In-flight bookkeeping for the EOF drain: requests received, minus answered or cancelled ones. */
  _track(message) {
    if (typeof message.method !== 'string') return;
    if ('id' in message) {
      const key = JSON.stringify(message.id);
      this._inFlight.set(key, (this._inFlight.get(key) || 0) + 1);
    } else if (message.method === 'notifications/cancelled' && message.params && 'requestId' in message.params) {
      // The SDK aborts a cancelled request and never answers it: do not wait for it.
      this._settleRequest(message.params.requestId);
    }
  }

  _settleRequest(id) {
    const key = JSON.stringify(id);
    const n = this._inFlight.get(key);
    if (!n) return;
    if (n === 1) this._inFlight.delete(key);
    else this._inFlight.set(key, n - 1);
  }

  _closeIfDrained() {
    if (!this._ended || this._closed || this._inFlight.size) return;
    // After the current answer's write has been handed to stdout.
    setImmediate(() => {
      if (!this._closed && !this._inFlight.size) this.close().catch(() => {});
    });
  }

  _rejectOversized({ id, bytes, notification }) {
    const text = `Request too large: ${bytes} bytes exceeds this MCP server's limit of ${this._maxMessageBytes} bytes per message ` +
      `(the PageBolt API accepts at most ${API_MAX_TOOL_BODY_BYTES} bytes of JSON per request). Send less inline content, e.g. a URL instead of inline HTML.`;
    this.onerror?.(new Error(text));
    if (notification) return; // JSON-RPC: a notification is never answered
    // A request whose id cannot be recovered is still answered, with id null.
    // Written directly: it was never delivered, so it is not in flight.
    this._write({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code: MESSAGE_TOO_LARGE, message: text } }).catch((error) => this.onerror?.(error));
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    this._stdin.off('data', this._ondata);
    this._stdin.off('error', this._onerror);
    this._stdin.off('end', this._onend);
    if (this._stdin.listenerCount('data') === 0) this._stdin.pause();
    // stdout keeps an error listener: a late EPIPE must never become an
    // uncaught 'error' event.
    this._stdout.off('error', this._onstdouterror);
    this._stdout.on('error', () => {});
    this._reader.clear();
    for (const settle of this._waitingForDrain) settle();
    this._waitingForDrain.clear();
    this.onclose?.();
  }

  send(message) {
    const isAnswer = message && typeof message.method !== 'string' && 'id' in message && ('result' in message || 'error' in message);
    const written = this._write(message);
    if (!isAnswer) return written;
    return written.then(() => {
      this._settleRequest(message.id);
      this._closeIfDrained();
    });
  }

  _write(message) {
    return new Promise((resolve) => {
      if (this._closed) return resolve();
      const json = JSON.stringify(message) + '\n';
      if (this._stdout.write(json)) return resolve();
      const settle = () => {
        this._waitingForDrain.delete(settle);
        this._stdout.off('drain', settle);
        resolve();
      };
      this._waitingForDrain.add(settle);
      this._stdout.once('drain', settle);
    });
  }
}
