// Guard for the workflows: publishing starts by hand only, always checks the
// reviewed sha256, and no dependency or repo code runs next to the npm token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const read = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
const PUBLISH = read('publish.yml');
const [build, publish] = PUBLISH.split('\njobs:\n')[1].split('\n  publish:\n');
const step = (name) => PUBLISH.split(`      - name: ${name}\n`)[1].split(/\n\n? {6}(?:- |# )|\n\n {2}\w/)[0];

test('publish: started by hand only, and the sha256 input is required', () => {
  const on = PUBLISH.split('\non:\n')[1].split('\npermissions:')[0];
  assert.deepEqual(on.match(/^ {2}\w+/gm), ['  workflow_dispatch']);
  assert.match(on, /expected_sha256:\n.*\n {8}required: true\n/);
  assert.doesNotMatch(PUBLISH, /^\s*(- )?if:|continue-on-error|github\.event/m); // no step can be skipped
});

test('publish: one publish command, after the checks, in a job without repo code', () => {
  assert.equal(PUBLISH.match(/run: npm publish/g).length, 1);
  assert.match(PUBLISH, /^permissions: \{\}$/m);
  assert.doesNotMatch(build, /id-token: write/);
  assert.match(publish, /^ {4}needs: build$/m);
  assert.match(publish, /id-token: write/);
  assert.doesNotMatch(publish, /actions\/checkout|npm (ci|test|run)|npx/);
  const order = (text, ...parts) => parts.map((p) => text.indexOf(p)).reduce((a, b) => { assert.ok(a >= 0 && b > a, parts.join(' < ')); return b; });
  order(build, 'npm pack --ignore-scripts', 'name: Verify reviewed candidate', 'actions/upload-artifact@', 'run: npm ci', 'run: npm test');
  order(publish, 'actions/download-artifact@', 'sha256sum -c', 'run: npm publish');
  for (const [, use] of (PUBLISH + read('test.yml')).matchAll(/uses: (\S+)/g)) assert.match(use, /@[0-9a-f]{40}$/);
});

test('publish: the check accepts only the reviewed sha256, this branch and latest', () => {
  const text = step('Verify reviewed candidate');
  assert.match(text, /EXPECTED_SHA256: \$\{\{ inputs\.expected_sha256 \}\}\n\s+SHA256: \$\{\{ steps\.pack\.outputs\.sha256 \}\}/);
  const sha = 'abcdef01'.repeat(8);
  const good = { GITHUB_REF: 'refs/heads/release/1.17.2', DIST_TAG: 'latest', SHA256: sha, EXPECTED_SHA256: sha };
  const status = (change) => spawnSync('bash', ['-e', '-c', text.split('run: |\n')[1]], { env: { PATH: process.env.PATH, ...good, ...change } }).status;
  assert.equal(status({}), 0);
  for (const change of [{ EXPECTED_SHA256: '' }, { EXPECTED_SHA256: '0'.repeat(64) }, { EXPECTED_SHA256: sha.toUpperCase() }, { EXPECTED_SHA256: `${sha}\n` },
    { EXPECTED_SHA256: 'x', SHA256: 'x' }, { DIST_TAG: 'next' }, { GITHUB_REF: 'refs/heads/main' }, { GITHUB_REF: 'refs/tags/v1.17.2' }]) {
    assert.equal(status(change), 1, JSON.stringify(change));
  }
});

test('npm test runs on Node 18, 20 and 22 for pull requests and pushes to this branch', () => {
  const text = read('test.yml');
  assert.match(text, /\n {2}pull_request:\n {2}push:\n {4}branches: \[release\/1\.17\.2\]\n/);
  assert.match(text, /node: \['18', '20', '22'\]/);
  assert.match(text, /run: npm test/);
});
