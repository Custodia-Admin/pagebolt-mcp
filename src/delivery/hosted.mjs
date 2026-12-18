/**
 * Hosted delivery helpers: how results leave the hosted server. Nothing here
 * touches the filesystem or the network.
 */

/** Largest binary result returned inline (image, audio or embedded resource), per item: 4 MiB. Overridable via policy.inlineMaxBytes. */
export const INLINE_MAX_BYTES = 4 * 1024 * 1024;

// ─── Outgoing message budget ─────────────────────────────────────
// A hosted answer travels as ONE JSON-RPC message in ONE SSE event. The
// smallest client limit known: the Python MCP SDK (httpx2 EventSource)
// refuses an event whose lines add up to more than 1,048,576 bytes
// ("event: message" + "data: " + the JSON, UTF-8). Measured on the final
// serialized message: content, structuredContent, base64, JSON escaping and
// the request id all count.
/** The Python MCP SDK's default SSE event limit (bytes of the event's lines). */
export const SSE_EVENT_LIMIT_BYTES = 1024 * 1024;
/** Kept free for SSE framing around the JSON ("event: message", "data: ", an optional "id:" line). */
export const SSE_FRAMING_RESERVE_BYTES = 1024;
/** Highest budget an operator may set (policy.maxMessageBytes): 1 MiB minus framing. */
export const MAX_MESSAGE_BYTES_CEILING = SSE_EVENT_LIMIT_BYTES - SSE_FRAMING_RESERVE_BYTES;
/** Lowest budget an operator may set: room for the notes that explain what was withheld. */
export const MIN_MESSAGE_BYTES = 64 * 1024;
/** Default budget for one outgoing JSON-RPC message (serialized JSON, UTF-8 bytes). */
export const DEFAULT_MESSAGE_BYTES = 900_000;
/**
 * Kept free inside the budget for what runTool may append after the hosted
 * handler: one "How to fix" guidance item on an error (a few hundred bytes
 * plus the base URL; API-supplied billing URLs longer than 2 KiB are dropped
 * by the hosted wrapper first).
 */
export const GUIDANCE_RESERVE_BYTES = 4096;
/** A structuredContent string at least this long that also appears in the text is not repeated there. */
export const DUPLICATE_MIN_CHARS = 1024;
/** Texts keep at least this many bytes before binary items are considered (or all of it, if smaller). */
const TEXT_FLOOR_BYTES = 64 * 1024;
/** Bounds on the duplicate scan (beyond them the budget step decides). */
const DUP_SCAN_MAX_TEXT_CHARS = 8 * 1024 * 1024;
const DUP_SCAN_MAX_LEAVES = 512;

const intFmt = (n) => Math.round(n).toLocaleString('en-US');
const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** Bytes of one serialized JSON-RPC response carrying `result` for request `id`. */
export function messageBytes(result, id) {
  return jsonBytes({ result, jsonrpc: '2.0', id: id === undefined ? null : id });
}

/** The decoded size of an image/PDF the default budget can still carry inline (base64 is 4/3). */
export function inlineCapacityBytes(budget) {
  return Math.max(0, Math.floor(((budget - GUIDANCE_RESERVE_BYTES - 2048) * 3) / 4));
}

/** Binary payload of a content item (base64 string) or null. */
function binaryOf(item) {
  if (!item || typeof item !== 'object') return null;
  if ((item.type === 'image' || item.type === 'audio') && typeof item.data === 'string') return item.data;
  if (item.type === 'resource' && item.resource && typeof item.resource.blob === 'string') return item.resource.blob;
  return null;
}

// ── structuredContent: string leaves ──
/** Every string leaf of `value` at least `min` chars long, under an object key: [{ path, keys, value }]. */
function longLeaves(value, min) {
  const out = [];
  const walk = (v, keys) => {
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, [...keys, i])); return; }
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === 'string') {
        if (x.length >= min) out.push({ keys: [...keys, k], value: x });
      } else walk(x, [...keys, k]);
    }
  };
  walk(value, []);
  return out;
}

const pathOf = (keys) => keys.map((k, i) => (typeof k === 'number' ? `[${k}]` : `${i ? '.' : ''}${k}`)).join('');

/** A copy of `value` without the object keys listed (each a key path). */
function withoutLeaves(value, paths) {
  if (!paths.length) return value;
  const clone = JSON.parse(JSON.stringify(value));
  for (const keys of paths) {
    let o = clone;
    for (let i = 0; i < keys.length - 1 && o; i++) o = o[keys[i]];
    if (o && typeof o === 'object' && !Array.isArray(o)) delete o[keys[keys.length - 1]];
  }
  return clone;
}

function leafNote(paths, why) {
  const shown = paths.slice(0, 5).map((k) => pathOf(k).slice(0, 120));
  return `${paths.length} string value(s) of ${intFmt(DUPLICATE_MIN_CHARS)}+ characters ${why} (${shown.join(', ')}${paths.length > shown.length ? ', ...' : ''}).`;
}

// ── Text truncation that keeps the untrusted framing intact ──
const PAGE_BEGIN = /----- BEGIN UNTRUSTED PAGE CONTENT (pbu_[0-9a-f]+) -----/g;
const API_BEGIN = /\[UNTRUSTED API TEXT (pbu_[0-9a-f]+)\]/g;

/** Untrusted spans of `text`: [{ start, bodyStart, closeStart, closeEnd, closer }]. */
function untrustedSpans(text) {
  const spans = [];
  for (const [re, closeOf] of [
    [PAGE_BEGIN, (tag) => `\n----- END UNTRUSTED PAGE CONTENT ${tag} -----`],
    [API_BEGIN, (tag) => ` [END UNTRUSTED API TEXT ${tag}]`],
  ]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const closer = closeOf(m[1]);
      const at = text.indexOf(closer, m.index + m[0].length);
      const closeStart = at < 0 ? text.length : at;
      spans.push({ start: m.index, bodyStart: m.index + m[0].length, closeStart, closeEnd: at < 0 ? text.length : at + closer.length, closer });
      re.lastIndex = m.index + m[0].length;
    }
  }
  return spans;
}

/** Longest prefix length of `text` (<= hi chars) whose JSON-escaped UTF-8 size is <= maxBytes. */
function prefixFitting(text, maxBytes) {
  let lo = 0;
  let hi = Math.min(text.length, Math.max(0, maxBytes));
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(text.slice(0, mid)) - 2 <= maxBytes) lo = mid; else hi = mid - 1;
  }
  // Never split a surrogate pair.
  if (lo > 0 && lo < text.length) {
    const c = text.charCodeAt(lo - 1);
    if (c >= 0xd800 && c <= 0xdbff) lo -= 1;
  }
  return lo;
}

const MAX_CLOSER = 80; // longest closing marker plus the elision mark

/**
 * Cut `text` so its JSON-escaped size is at most `maxBytes`. A cut inside an
 * untrusted block closes the block with its own END marker (the rest of the
 * page text never leaks out of the block); a cut inside a marker line drops
 * the partial marker. Returns the new text (without the trailing note).
 */
export function truncateFramed(text, maxBytes) {
  let cut = prefixFitting(text, maxBytes - MAX_CLOSER);
  let closer = '';
  for (const s of untrustedSpans(text)) {
    if (cut <= s.start || cut >= s.closeEnd) continue;
    if (cut < s.bodyStart) { cut = s.start; continue; } // inside the BEGIN marker: drop it
    cut = Math.min(cut, s.closeStart);
    closer = `\n[...]${s.closer}`;
  }
  return `${text.slice(0, cut)}${closer}`;
}

/**
 * Fit one tool result into the outgoing message budget.
 *
 * In order: (1) a long string in structuredContent that the text content
 * already carries is not repeated (always); then, only while the serialized
 * message is over `budget - reserve`: (2) long strings leave
 * structuredContent, then everything but its top-level summary fields;
 * (3) binary items (images, audio, embedded documents) are kept in order
 * while they fit after a floor for the text (all of it with textFirst), the
 * rest withheld with a note;
 * (4) text is cut (water-filling, largest first) with a note saying how much
 * was withheld. Nothing is silently dropped: each step leaves a note in the
 * text or in structuredContent.withheld.
 *
 * @returns {{ content, structured, isError, withheldBinary, keptBinary, truncatedText }}
 */
export function fitMessage({ content, structured, isError }, {
  budget = DEFAULT_MESSAGE_BYTES, reserve = GUIDANCE_RESERVE_BYTES, id = null, binaryProduct = false, textFirst = false, askForLess = '',
} = {}) {
  const limit = budget - reserve;
  const items = content.slice();
  let sc = structured;
  const notes = [];
  const sizeOf = () => messageBytes({ content: items, ...(sc !== undefined ? { structuredContent: sc } : {}), ...(isError ? { isError: true } : {}) }, id);
  const texts = () => items.filter((it) => it && it.type === 'text' && typeof it.text === 'string').map((it) => it.text);

  // (1) Duplicates: long structuredContent strings the text already carries.
  if (sc && typeof sc === 'object') {
    const all = texts();
    const textChars = all.reduce((n, t) => n + t.length, 0);
    const leaves = longLeaves(sc, DUPLICATE_MIN_CHARS);
    if (leaves.length && textChars <= DUP_SCAN_MAX_TEXT_CHARS) {
      const dup = [];
      for (const leaf of leaves.slice(0, DUP_SCAN_MAX_LEAVES)) {
        const escaped = JSON.stringify(leaf.value).slice(1, -1);
        if (all.some((t) => t.includes(leaf.value) || t.includes(escaped))) dup.push(leaf.keys);
      }
      if (dup.length) {
        sc = withoutLeaves(sc, dup);
        notes.push(leafNote(dup, 'are not repeated here: the text content carries them'));
      }
    }
  }
  const withNotes = () => {
    if (sc && typeof sc === 'object' && notes.length) sc = { ...sc, withheld: notes.join(' ') };
  };
  withNotes();
  let size = sizeOf();
  const done = (extra = {}) => ({ content: items, structured: sc, isError: !!isError, withheldBinary: 0, keptBinary: 0, truncatedText: false, size, ...extra });
  if (size <= limit) return done();

  // (2) structuredContent: long strings out, then summary fields only.
  if (sc && typeof sc === 'object') {
    const rest = longLeaves(sc, DUPLICATE_MIN_CHARS).filter((l) => !(l.keys.length === 1 && l.keys[0] === 'withheld'));
    if (rest.length) {
      sc = withoutLeaves(sc, rest.map((l) => l.keys));
      notes.push(leafNote(rest.map((l) => l.keys), `were left out of structuredContent: the whole result must fit in ${intFmt(budget)} bytes, the most this hosted endpoint sends in one message`));
      withNotes();
      size = sizeOf();
    }
    if (size > limit) {
      const summary = {};
      for (const [k, v] of Object.entries(sc)) {
        if (k !== 'withheld' && (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length < 256))) summary[k] = v;
      }
      sc = summary;
      notes.push(`structuredContent carries only its top-level summary fields: the full object does not fit in ${intFmt(budget)} bytes, the most this hosted endpoint sends in one message.`);
      withNotes();
      size = sizeOf();
    }
    if (size <= limit) return done();
  }

  // (3) + (4) Content items.
  const binNote = (item) => {
    const b64 = binaryOf(item);
    const kind = item.type === 'resource' ? 'A document' : item.type === 'audio' ? 'An audio' : 'An image';
    return {
      type: 'text',
      text: `(${kind} output of ${formatBytes(base64Bytes(b64))} was withheld: the whole result must fit in ${intFmt(budget)} bytes, the most this hosted endpoint sends in one message, and as base64 it takes ${intFmt(b64.length)} bytes. PageBolt provided no download link for it. Ask for less: format "jpeg" or "webp" with a lower quality, a smaller viewport or deviceScaleFactor, no fullPage, fewer outputs or pages.)`,
    };
  };
  const original = items.slice();
  const binIdx = original.map((it, i) => (binaryOf(it) !== null ? i : -1)).filter((i) => i >= 0);
  const textIdx = original.map((it, i) => (it && it.type === 'text' && typeof it.text === 'string' ? i : -1)).filter((i) => i >= 0);
  // Skeleton: every binary as its note, every text empty.
  for (const i of binIdx) items[i] = binNote(original[i]);
  for (const i of textIdx) items[i] = { ...original[i], text: '' };
  const truncNoteMax = 600 + askForLess.length;
  const skeleton = sizeOf();
  const textNeed = textIdx.map((i) => jsonBytes(original[i].text) - 2);
  const totalText = textNeed.reduce((a, b) => a + b, 0);
  let avail = limit - skeleton - (textIdx.length ? truncNoteMax : 0);
  // A text tool (observe_page) keeps all its text before any image; a tool
  // whose product is the binary keeps a floor of text, then the binaries.
  const floor = textFirst ? totalText : Math.min(totalText, TEXT_FLOOR_BYTES);
  let kept = 0;
  let withheld = 0;
  let used = 0;
  for (const i of binIdx) {
    const cost = jsonBytes(original[i]) - jsonBytes(items[i]);
    if (used + cost <= avail - floor) { items[i] = original[i]; used += cost; kept += 1; } else withheld += 1;
  }
  avail -= used;
  let truncated = false;
  if (totalText <= avail) {
    for (const i of textIdx) items[i] = original[i];
  } else {
    // Water-filling: the largest texts give up bytes first.
    const caps = textNeed.slice();
    let budgetLeft = Math.max(0, avail);
    const order = caps.map((n, k) => [n, k]).sort((a, b) => a[0] - b[0]);
    let remaining = order.length;
    for (const [n, k] of order) {
      const share = Math.floor(budgetLeft / remaining);
      caps[k] = Math.min(n, share);
      budgetLeft -= caps[k];
      remaining -= 1;
    }
    textIdx.forEach((i, k) => {
      const t = original[i].text;
      if (caps[k] >= textNeed[k]) { items[i] = original[i]; return; }
      truncated = true;
      const cutText = truncateFramed(t, caps[k]);
      const note = `\n\n(Text truncated: ${intFmt(t.length - cutText.length)} of ${intFmt(t.length)} characters were withheld so that the whole result fits in ${intFmt(budget)} bytes, the most this hosted endpoint sends in one message.${askForLess ? ` ${askForLess}` : ''})`;
      items[i] = { ...original[i], text: cutText + note };
    });
  }
  const anyLink = items.some((it) => it && it.type === 'resource_link');
  const errorNow = !!isError || (binaryProduct && withheld > 0 && kept === 0 && !anyLink);
  isError = errorNow;
  size = sizeOf();
  // Last resort (estimates off, or an enormous request id): one note, no structuredContent.
  if (size > limit) {
    items.length = 0;
    items.push({ type: 'text', text: `(This result was withheld: it does not fit in ${intFmt(budget)} bytes, the most this hosted endpoint sends in one message.${askForLess ? ` ${askForLess}` : ''})` });
    if (sc !== undefined) sc = { withheld: 'The result did not fit in one message.' };
    isError = true;
    size = sizeOf();
    return done({ isError: true, withheldBinary: binIdx.length, keptBinary: 0, truncatedText: true });
  }
  return done({ isError: errorNow, withheldBinary: withheld, keptBinary: kept, truncatedText: truncated });
}

/** Decoded size of a base64 string (0 for anything else). */
export function base64Bytes(b64) {
  if (typeof b64 !== 'string' || !b64) return 0;
  const s = b64.replace(/^data:[^,]*,/, '');
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((s.length * 3) / 4) - pad);
}

/** Binary units, as advertised (4 MiB = 4,194,304 bytes); whole values print without decimals. */
export function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '? bytes';
  const fmt = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
  if (n >= 1024 * 1024) return `${fmt(n / (1024 * 1024))} MiB`;
  if (n >= 1024) return `${fmt(n / 1024)} KiB`;
  return `${n} bytes`;
}

/** MCP resource_link content item for a signed, expiring download link. */
export function resourceLink(uri, name, mimeType, expiresAt, size) {
  const item = { type: 'resource_link', uri, name, mimeType };
  item.description = expiresAt ? `Signed download link; expires ${expiresAt}.` : 'Signed download link (expires).';
  if (typeof size === 'number' && Number.isFinite(size)) item.size = size;
  return item;
}

/**
 * Text pointer to a signed link. The link itself never appears in text (it is
 * a bearer credential, and text blocks may sit next to page-derived text): it
 * is only in the resource_link item and in structuredContent.
 */
export function linkPointerLine(url, expiresAt, indent = '') {
  if (typeof url !== 'string') return [];
  return [`${indent}Download: signed link in the resource link of this result${expiresAt ? ` (expires ${expiresAt})` : ''}`];
}
