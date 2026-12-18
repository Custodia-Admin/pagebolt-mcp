// Module loader hooks for the decisive seal check (test/hosted-message-seal.test.mjs).
// SEAL_SWAP is a comma list:
//   fit   src/delivery/hosted.mjs fitMessage becomes an identity (no shaping);
//   seal  src/delivery/hosted.mjs sealMessage becomes an identity (no seal).
// Only the loaded module text changes; nothing under src/ is edited.
// Exports only (node --test loads every .mjs under test/).
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!url.endsWith('/src/delivery/hosted.mjs') || loaded.source == null) return loaded;
  const swap = String(process.env.SEAL_SWAP || '').split(',');
  let src = String(loaded.source);
  if (swap.includes('fit')) {
    src = src.replace('export function fitMessage(', 'function fitMessageOriginal(');
    src += '\nexport function fitMessage({ content, structured, isError }) { return { content, structured, isError: !!isError, withheldBinary: 0, keptBinary: 0, truncatedText: false, size: 0, swapped: true }; }\n';
  }
  if (swap.includes('seal')) {
    src = src.replace('export function sealMessage(', 'function sealMessageOriginal(');
    src += '\nexport function sealMessage(message) { return { message, swapped: true }; }\n';
  }
  return { ...loaded, source: src, shortCircuit: true };
}
