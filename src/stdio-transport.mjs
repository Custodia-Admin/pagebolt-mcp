// Stdio transport for the PageBolt MCP server.
//
// Same wire format and the same message-size behaviour as base 31fb519's SDK
// 1.26 StdioServerTransport: one JSON-RPC message per line on stdin/stdout,
// messages of ANY size are read (SDK >= 1.27 instead closes the whole
// transport once its read buffer passes 10 MiB, so one big inline-HTML request
// silenced the server). A line that is not a valid JSON-RPC message is
// reported via onerror and skipped, as on 1.26. Chunks are kept in a list and
// joined once per line, so reading a large message costs linear time.
import process from 'node:process';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';

/** Splits a byte stream into lines (without the newline; a trailing CR is dropped). */
export class LineReader {
  constructor() {
    this.parts = [];
    this.size = 0;
  }

  /** Returns the complete lines found in `chunk`, in order. */
  push(chunk) {
    const lines = [];
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl === -1 ? chunk.length : nl;
      if (end > start) {
        this.parts.push(chunk.subarray(start, end));
        this.size += end - start;
      }
      if (nl === -1) break;
      const buf = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.size);
      this.parts = [];
      this.size = 0;
      lines.push(buf.toString('utf8').replace(/\r$/, ''));
      start = nl + 1;
    }
    return lines;
  }

  clear() {
    this.parts = [];
    this.size = 0;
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
  constructor(stdin = process.stdin, stdout = process.stdout) {
    this._stdin = stdin;
    this._stdout = stdout;
    this._started = false;
    this._closed = false;
    this._waitingForDrain = new Set();
    this._reader = new LineReader();
    this._ondata = (chunk) => {
      let lines;
      try {
        lines = this._reader.push(chunk);
      } catch (error) {
        this._reader.clear();
        this.onerror?.(error);
        return;
      }
      for (const line of lines) this._deliver(line);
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
