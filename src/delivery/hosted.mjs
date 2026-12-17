/**
 * Hosted delivery helpers: how results leave the hosted server. Nothing here
 * touches the filesystem or the network.
 */

/** Largest binary result returned inline (image or embedded resource). */
export const INLINE_MAX_BYTES = 4 * 1024 * 1024;

/** Decoded size of a base64 string (0 for anything else). */
export function base64Bytes(b64) {
  if (typeof b64 !== 'string' || !b64) return 0;
  const s = b64.replace(/^data:[^,]*,/, '');
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((s.length * 3) / 4) - pad);
}

export function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '? bytes';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} bytes`;
}

/** MCP resource_link content item for a signed, expiring download link. */
export function resourceLink(uri, name, mimeType, expiresAt, size) {
  const item = { type: 'resource_link', uri, name, mimeType };
  item.description = expiresAt ? `Signed download link; expires ${expiresAt}.` : 'Signed download link (expires).';
  if (typeof size === 'number' && Number.isFinite(size)) item.size = size;
  return item;
}

/** Text lines for a signed link, if the output carries one. */
export function signedLinkLines(o, indent = '', refresh = ' (call get_job for a fresh link)') {
  if (!o || typeof o.download_url !== 'string') return [];
  const lines = [`${indent}Download: ${o.download_url}`];
  if (o.download_expires_at) lines.push(`${indent}Link expires: ${o.download_expires_at}${refresh}`);
  return lines;
}
