// Time compression for the differential harness (scripts/differential/run.mjs).
// Loaded with `node --import` into BOTH the base server and this tree's server,
// so they run unchanged with every timer and Date.now() sped up by the same
// factor: virtual time = real time x PAGEBOLT_DIFF_TIMEWARP. With 100, the
// 120 s request deadline fires after 1.2 s of real time, a 2 s poll interval
// takes 20 ms, and a 240 s poll budget lasts 2.4 s. Not used in production.
const K = Number(process.env.PAGEBOLT_DIFF_TIMEWARP || 1);

if (Number.isFinite(K) && K > 1) {
  const realNow = Date.now.bind(Date);
  const t0 = realNow();
  Date.now = () => Math.round(t0 + (realNow() - t0) * K);
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const scale = (ms) => (typeof ms === 'number' && ms > 0 ? ms / K : ms);
  globalThis.setTimeout = function setTimeout(fn, ms, ...args) { return realSetTimeout(fn, scale(ms), ...args); };
  globalThis.setInterval = function setInterval(fn, ms, ...args) { return realSetInterval(fn, Math.max(1, scale(ms) || 1), ...args); };

  // fetch()'s own TCP connect timeout (undici, 10 s) runs on these timers too,
  // so it would be compressed to 100 ms of REAL time: on a loaded machine a
  // loopback connect then fails now and then ("fetch failed", no request
  // reaching the stub), on base and HEAD at random. Give it its real 10 s back,
  // in both servers alike, by installing the same global Agent with only the
  // connect timeout raised (x K virtual = 10 s real). Every other undici timer
  // (keep-alive, the 300 s body timeout the matrix relies on) stays scaled.
  // Node <= 24: fetch reads Symbol.for('undici.globalDispatcher.1'), an
  // Agent. Node 26 (undici 8): fetch reads '...2', an Agent, and '...1' holds
  // a compatibility wrapper around it. Replace each with the same kind.
  try { await fetch('data:,'); } catch { /* only creates the default dispatcher */ }
  const D1 = Symbol.for('undici.globalDispatcher.1');
  const D2 = Symbol.for('undici.globalDispatcher.2');
  const isAgent = (d) => !!d && d.constructor && d.constructor.name === 'Agent';
  const Agent = isAgent(globalThis[D2]) ? globalThis[D2].constructor : isAgent(globalThis[D1]) ? globalThis[D1].constructor : null;
  if (!Agent) throw new Error('timewarp: no undici global Agent to configure');
  const agent = new Agent({ connect: { timeout: 10_000 * K } });
  if (globalThis[D2]) globalThis[D2] = agent;
  if (isAgent(globalThis[D1])) globalThis[D1] = agent;
  else if (globalThis[D1]) globalThis[D1] = new globalThis[D1].constructor(agent);
}
