// Guard for .github/workflows/publish.yml (Dec 2026 audit, MCP-DIST-11 addition).
//
// The old workflow granted id-token: write to a single job that also ran
// `npm ci` and `npm test`, so any dependency or test code could request the
// OIDC token and publish pagebolt-mcp. The publish job must now be isolated:
// it gets the token, but runs no checkout, no install and no repo code; it only
// publishes the tarball packed and tested by the credential-free build job,
// after checking its sha256. This file checks that structure and replays the
// pack / verify steps locally (no network, nothing is published).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WF_TEXT = fs.readFileSync(path.join(ROOT, '.github/workflows/publish.yml'), 'utf8');
const LINES = WF_TEXT.split('\n');

// Tiny reader for the subset of YAML this workflow uses (no YAML dependency).
const indentOf = (l) => l.length - l.trimStart().length;
function block(startIdx) {
  const base = indentOf(LINES[startIdx]);
  let end = startIdx + 1;
  while (end < LINES.length && (LINES[end].trim() === '' || indentOf(LINES[end]) > base)) end++;
  return LINES.slice(startIdx, end);
}
function topLevel(key) {
  const i = LINES.findIndex((l) => l.startsWith(`${key}:`));
  return i < 0 ? null : block(i);
}
function jobs() {
  const out = {};
  const start = LINES.indexOf('jobs:');
  for (let i = start + 1; i < LINES.length; i++) {
    if (LINES[i].trim() !== '' && indentOf(LINES[i]) === 0) break;
    const m = /^ {2}([\w-]+):\s*$/.exec(LINES[i]);
    if (m) out[m[1]] = block(i);
  }
  return out;
}
function steps(jobLines) {
  const out = [];
  jobLines.forEach((l, i) => {
    if (/^ {6}- /.test(l)) {
      let end = i + 1;
      while (end < jobLines.length && !/^ {6}- /.test(jobLines[end]) && (jobLines[end].trim() === '' || indentOf(jobLines[end]) > 6)) end++;
      const lines = jobLines.slice(i, end);
      const text = lines.join('\n');
      const field = (k) => {
        const m = new RegExp(`^ {6}(?:- | {2})${k}:\\s*(.*)$`, 'm').exec(text);
        return m ? m[1].replace(/\s+#.*$/, '').trim() : undefined;
      };
      let run = field('run');
      if (run === '|') {
        const ri = lines.findIndex((x) => /^ {8}run: \|/.test(x));
        const body = [];
        for (let k = ri + 1; k < lines.length && (lines[k].trim() === '' || indentOf(lines[k]) >= 10); k++) body.push(lines[k].slice(10));
        run = body.join('\n').trimEnd() + '\n';
      }
      out.push({ name: field('name'), uses: field('uses'), id: field('id'), run, text });
    }
  });
  return out;
}

const J = jobs();
const build = J.build;
const publish = J.publish;
const buildSteps = build ? steps(build) : [];
const publishSteps = publish ? steps(publish) : [];
const byName = (list, name) => list.find((s) => s.name === name);

test('workflow-level permissions grant nothing', () => {
  const perms = LINES.find((l) => l.startsWith('permissions:'));
  assert.equal(perms && perms.replace(/\s+#.*$/, '').trim(), 'permissions: {}');
});

test('only the publish job can request an OIDC token', () => {
  assert.ok(build, 'a build job exists');
  assert.ok(publish, 'a publish job exists');
  for (const [name, lines] of Object.entries(J)) {
    const hasIdToken = lines.some((l) => /^\s+id-token:\s*write/.test(l));
    assert.equal(hasIdToken, name === 'publish', `job ${name}`);
  }
});

test('build job packs before installing, then installs and tests', () => {
  const runs = buildSteps.map((s) => s.run || '');
  const packIdx = buildSteps.findIndex((s) => s.id === 'pack');
  const ciIdx = runs.findIndex((r) => /\bnpm ci\b/.test(r));
  const testIdx = runs.findIndex((r) => /\bnpm test\b/.test(r));
  const uploadIdx = buildSteps.findIndex((s) => (s.uses || '').startsWith('actions/upload-artifact@'));
  assert.ok(packIdx >= 0 && ciIdx > packIdx && uploadIdx > packIdx && uploadIdx < ciIdx, 'pack + upload precede npm ci');
  assert.ok(testIdx > ciIdx);
  assert.match(buildSteps[packIdx].run, /npm pack --ignore-scripts/);
});

test('publish job runs no checkout, no install of the package, no tests', () => {
  assert.match(publish.join('\n'), /^ {4}needs: build\s*$/m);
  for (const s of publishSteps) {
    assert.ok(!(s.uses || '').startsWith('actions/checkout@'), 'no checkout');
    const run = s.run || '';
    assert.doesNotMatch(run, /\bnpm (ci|test|run|exec|rebuild)\b|\bnpx\b|\bnode\b|\byarn\b|\bpnpm\b/);
    for (const m of run.matchAll(/\bnpm (?:install|i|add)\b[^\n]*/g)) {
      assert.match(m[0], /^npm install -g npm@\d+\.\d+\.\d+ --ignore-scripts$/, 'only a pinned npm self-update without scripts');
    }
  }
  const pub = publishSteps.find((s) => /npm publish/.test(s.run || ''));
  assert.ok(pub, 'a publish step exists');
  assert.match(pub.run, /^npm publish "\$RUNNER_TEMP\/pkg\/\$TARBALL" --access public --provenance --ignore-scripts$/);
  const order = (pred) => publishSteps.findIndex(pred);
  const dl = order((s) => (s.uses || '').startsWith('actions/download-artifact@'));
  const verify = order((s) => /sha256sum -c/.test(s.run || ''));
  assert.ok(dl >= 0 && verify > dl && order((s) => s === pub) > verify, 'download, then verify sha256, then publish');
});

test('every action is pinned to a full commit SHA', () => {
  const uses = [...WF_TEXT.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length >= 4);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
});

// ---- Local replay of the pack -> verify chain ------------------------------

function runStep(step, env, cwd = ROOT) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pub-step-'));
  const script = path.join(tmp, 'step.sh');
  fs.writeFileSync(script, step.run);
  const r = spawnSync('bash', ['-e', script], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
  fs.rmSync(tmp, { recursive: true, force: true });
  return r;
}

test('replay: pack, tested-tree check, publish-side sha256 check (and tamper cases)', () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pub-replay-'));
  try {
    const out = path.join(T, 'out');
    fs.writeFileSync(out, '');
    const pack = runStep(byName(buildSteps, 'Pack'), { RUNNER_TEMP: path.join(T, 'b'), GITHUB_OUTPUT: out });
    assert.equal(pack.status, 0, pack.stderr);
    const outputs = Object.fromEntries(fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
    const { tarball, sha256 } = outputs;
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(tarball, `${pkg.name}-${pkg.version}.tgz`);
    assert.match(sha256, /^[0-9a-f]{64}$/);

    const tested = byName(buildSteps, 'Tarball matches the tested tree');
    const envB = { RUNNER_TEMP: path.join(T, 'b'), TARBALL: tarball, SHA256: sha256 };
    assert.equal(runStep(tested, { ...envB, GITHUB_WORKSPACE: ROOT }).status, 0, 'clean tree matches');

    // A tree whose tested file differs from the packed one must fail.
    const ws = path.join(T, 'ws');
    fs.cpSync(ROOT, ws, { recursive: true, filter: (p) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(p) });
    fs.appendFileSync(path.join(ws, 'src/index.mjs'), '\n// changed\n');
    assert.notEqual(runStep(tested, { ...envB, GITHUB_WORKSPACE: ws }).status, 0, 'modified tree is refused');

    // Publish side: exactly the recorded tarball, byte-identical.
    const verify = byName(publishSteps, 'Verify sha256');
    const pkgDir = path.join(T, 'p', 'pkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    const src = path.join(T, 'b', 'pack', tarball);
    const envP = { RUNNER_TEMP: path.join(T, 'p'), TARBALL: tarball, SHA256: sha256 };
    fs.copyFileSync(src, path.join(pkgDir, tarball));
    assert.equal(runStep(verify, envP).status, 0, 'untouched tarball verifies');
    fs.appendFileSync(path.join(pkgDir, tarball), 'x');
    assert.notEqual(runStep(verify, envP).status, 0, 'tampered tarball is refused');
    fs.copyFileSync(src, path.join(pkgDir, tarball));
    fs.writeFileSync(path.join(pkgDir, 'extra.tgz'), 'x');
    assert.notEqual(runStep(verify, envP).status, 0, 'an extra file is refused');
  } finally {
    fs.rmSync(T, { recursive: true, force: true });
  }
});
