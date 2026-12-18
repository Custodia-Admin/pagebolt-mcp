// Child-process entry for the decisive seal check: registers the loader hooks
// (seal-swap-hooks.mjs, SEAL_SWAP env), proves the swap is active, runs the
// byte-bound check and prints one JSON line { swapped, failures }. Exit code
// 0 = the bound holds, 1 = it does not. Run directly only from
// hosted-message-seal.test.mjs (node --test also loads this file: without
// SEAL_SWAP_MAIN=1 it does nothing).
import { register } from 'node:module';

if (process.env.SEAL_SWAP_MAIN === '1') {
  register('./seal-swap-hooks.mjs', import.meta.url);
  const delivery = await import('../../src/delivery/hosted.mjs');
  const swapped = {
    fit: delivery.fitMessage({ content: [], structured: undefined, isError: false }).swapped === true,
    seal: delivery.sealMessage({ jsonrpc: '2.0', id: 1, result: { content: [] } }, 1).swapped === true,
  };
  const { createPageboltServer } = await import('../../src/server.mjs');
  const { runByteBound } = await import('./seal-e2e.mjs');
  const failures = await runByteBound(createPageboltServer);
  process.stdout.write(`${JSON.stringify({ swapped, failures: failures.slice(0, 20), count: failures.length })}\n`);
  process.exit(failures.length ? 1 : 0);
}
