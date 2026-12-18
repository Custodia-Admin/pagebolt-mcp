/**
 * Hosted delivery helpers: how results leave the hosted server. Nothing here
 * touches the filesystem or the network.
 */

/** Largest binary result returned inline (image, audio or embedded resource), per item: 4 MiB. Overridable via policy.inlineMaxBytes. */
export const INLINE_MAX_BYTES = 4 * 1024 * 1024;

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
