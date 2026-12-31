// Description diet guard: the server instructions were cut by ~64% and several
// tool descriptions were tightened. Every caller-relevant fact from the old
// text must still be reachable somewhere a model sees it: the initialize
// instructions or a tool/parameter description in tools/list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv, withClient, jsonResponse } from './helpers/harness.mjs';

setTestEnv();

const FACTS = [
  // costs
  [/record_video 3|Costs 3 API requests/, 'video costs 3 requests'],
  [/act_on_page 1 request per planning turn plus successful tools \(PAYG: flat \$0\.20 per call including tools\)/, 'act_on_page metering'],
  [/run_sequence 1 per output|Each output counts as 1 API request/, 'sequence cost per output'],
  [/import_agent_trace[^.]*Free|Free \(no request quota\)/, 'import_agent_trace is free'],
  [/list_devices, check_usage/, 'free lookups'],
  // plan gates
  [/create_session \(Starter\+\)|Open a persistent browser page \(Starter\+\)/, 'sessions are Starter+'],
  [/act_on_page[^\n]*verified email/, 'act_on_page requires a verified email'],
  [/webm\/gif require Starter\+/, 'webm/gif Starter+'],
  [/Growth plan\+|Growth\+/, 'custom OG HTML Growth+'],
  // workflow guidance
  [/Inspect before you interact/, 'inspect first'],
  [/press_key", "key": "Escape"|"key": "Escape"/, 'dismiss overlays with Escape'],
  [/Re-perceive between actions/, 're-perceive loop'],
  [/observeAfterEachStep/, 'free per-step snapshot'],
  [/UNTRUSTED PAGE CONTENT/, 'untrusted markers'],
  [/format:"flatdomtree"/, 'flatdomtree interop'],
  [/save:false/, 'dry run import'],
  // videos
  [/max 5 pending/, 'max 5 pending jobs'],
  [/quota charged only on success|Quota is charged only on success/, 'charged on success'],
  [/private hosted URL/, 'private hosted URL'],
  [/saveTo[^.]*synchronous/, 'saveTo switches to sync'],
  [/pollTimeoutMs/, 'poll timeout'],
  [/get_job/, 'get_job follow-up'],
  [/note" to every step except wait\/wait_for|Add a note on EVERY step except wait\/wait_for/, 'notes on every step'],
  [/No zoom unless|Do NOT use zoom unless/, 'no zoom by default'],
  [/5-15 action steps/, 'concise videos'],
  [/ELEVENLABS_API_KEY/, 'ElevenLabs BYOK env var'],
  [/\{\{N\}\} markers/, 'script markers'],
  [/ava \(female\)/, 'voice list'],
  [/"cinematic" \(4\.5×\)/, 'pace presets'],
  [/classic = natural arrow cursor/, 'cursor styles'],
  // capture tips
  [/blockBanners:true on almost every capture/, 'blockBanners advice'],
  [/Max 2 evaluate/, 'evaluate limit'],
  [/at least one screenshot\/pdf\/diff step|Must include at least one output step/, 'sequence needs an output'],
  [/lazy-loaded images/, 'fullPageScroll'],
  [/OG tags, HTTP status/, 'extractMetadata returns HTTP status'],
  [/changed pixels in red/, 'diff image red'],
  [/threshold|Pixelmatch sensitivity 0–1 \(default: 0\.1\)/, 'diff threshold'],
  [/10 minutes idle \(hard cap 30 minutes\)/, 'session expiry'],
  [/substituted at execution time only, never logged/, 'act credentials handling'],
  [/<redacted>/, 'credentials redacted in trace'],
  [/allowedDomains tightly/, 'scope allowedDomains'],
  [/viewportDevice/, 'device presets usage'],
  [/includeConsole, which costs nothing extra/, 'console capture is free'],
  [/\{\{base_url\}\}/, 'variables'],
];

test('every caller-relevant fact survives the description diet', async () => {
  let corpus = '';
  await withClient(() => jsonResponse({}), async (client) => {
    const { tools } = await client.listTools();
    corpus = client.getInstructions() + '\n' + JSON.stringify(tools);
  });
  // JSON.stringify escapes quotes; match against both forms.
  const plain = corpus.replace(/\\"/g, '"');
  const missing = FACTS.filter(([re]) => !re.test(corpus) && !re.test(plain)).map(([, label]) => label);
  assert.deepEqual(missing, []);
});
