/**
 * Local-filesystem delivery: the ONLY module that writes files. Used by the
 * stdio mode (saveTo on generate_pdf and record_video); the hosted mode never
 * calls it (see modes/hosted.mjs, test/hosted-attack.test.mjs).
 */

import { writeFileSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';

/**
 * Validate that a saveTo path stays within the current working directory.
 * Prevents path traversal attacks (e.g., saveTo: "/etc/cron.d/malicious").
 */
export function safePath(userPath, defaultName) {
  const resolved = resolve(userPath || defaultName);
  const rel = relative(process.cwd(), resolved);
  if (isAbsolute(rel) || rel.startsWith('..')) {
    throw new Error(
      `saveTo path must be within the current working directory. ` +
      `Got "${userPath}", which resolves outside CWD (${process.cwd()}).`
    );
  }
  return resolved;
}

/** Write `buffer` to the safePath-checked location; returns the absolute path. Throws on any error. */
export function saveLocalFile(userPath, defaultName, buffer) {
  const outputPath = safePath(userPath, defaultName);
  writeFileSync(outputPath, buffer);
  return outputPath;
}
