// Stdio transport for the PageBolt MCP server.
//
// The same behaviour as base 31fb519's SDK 1.26 StdioServerTransport (one
// JSON-RPC message per line on stdin/stdout), with one difference that keeps
// it that way under SDK 1.32: messages of ANY size are read. SDK >= 1.27's own
// transport closes itself once its read buffer passes 10 MiB, so one big
// inline-HTML request silenced the server. Chunks are kept in a list and
// joined once per line, so reading a large message costs linear time.
// Otherwise as on 1.26:
// - a line that is not a valid JSON-RPC message is reported via onerror and
//   skipped; a final line without a newline is never read;
// - stdin EOF is not handled here: no further message arrives, requests
//   already received run to completion and are answered, and the process
//   exits once nothing is left to do;
// - an error on stdout is not handled here.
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

/** MCP server transport over stdin/stdout (the SDK Transport interface). */
export class PageBoltStdioTransport {
  constructor(stdin = process.stdin, stdout = process.stdout) {
    this._stdin = stdin;
    this._stdout = stdout;
    this._started = false;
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
