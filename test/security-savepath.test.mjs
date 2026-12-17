// MCP-DIST-1 (audit 2026-12-17): saveTo confinement.
// Control: a file is written only inside the working directory after resolving
// symlinks in the parent path, never through a symlink or hard link at the final
// component, never into a dot-path, only with the tool's media extension, and an
// existing file is replaced only when this server wrote it, it already holds the
// same media type (a previous render), or the user set PAGEBOLT_MCP_ALLOW_OVERWRITE=1.
// A fresh file is written exactly as before (same path text, same content).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, rmSync, symlinkSync, linkSync, writeFileSync, readFileSync, existsSync, realpathSync, statSync, chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32, posix } from 'node:path';
import { setTestEnv, withClient, jsonResponse, textOf } from './helpers/harness.mjs';

setTestEnv();
const mod = await import('../src/index.mjs');

const PDF = Buffer.from('%PDF-1.4 rendered\n');
const VIDEO = Buffer.from('not-real-mp4-bytes');
const pdfReply = () => jsonResponse({ data: PDF.toString('base64'), size_bytes: PDF.length, duration_ms: 1 });
const videoReply = () => jsonResponse({ data: VIDEO.toString('base64'), format: 'mp4', size_bytes: VIDEO.length, duration_ms: 1000 });

function scratch() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pb-sp-cwd-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'pb-sp-out-')));
  return { cwd, outside, done: () => { rmSync(cwd, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); } };
}

async function inDir(cwd, fn) {
  const prev = process.cwd();
  process.chdir(cwd);
  try { await fn(); } finally { process.chdir(prev); }
}

const pdf = (client, saveTo) => client.callTool({ name: 'generate_pdf', arguments: { html: '<p>x</p>', ...(saveTo === undefined ? {} : { saveTo }) } });
const video = (client, saveTo) => client.callTool({ name: 'record_video', arguments: { async: false, steps: [{ action: 'navigate', url: 'https://example.com' }], ...(saveTo === undefined ? {} : { saveTo }) } });
const NOT_SAVED = /File: +\(not saved to disk/;

test('symlinked directory or file cannot carry a write outside the working directory', async () => {
  const s = scratch();
  try {
    symlinkSync(s.outside, join(s.cwd, 'linkdir'));
    writeFileSync(join(s.outside, 'victim.pdf'), 'ORIGINAL');
    symlinkSync(join(s.outside, 'victim.pdf'), join(s.cwd, 'link.pdf'));
    writeFileSync(join(s.cwd, 'inside-target.pdf'), '%PDF-1.4 inside');
    symlinkSync(join(s.cwd, 'inside-target.pdf'), join(s.cwd, 'inside-link.pdf'));
    await inDir(s.cwd, () => withClient(pdfReply, async (client) => {
      assert.match(textOf(await pdf(client, 'linkdir/escaped.pdf')), NOT_SAVED);
      assert.match(textOf(await pdf(client, 'link.pdf')), NOT_SAVED);
      assert.match(textOf(await pdf(client, 'inside-link.pdf')), NOT_SAVED, 'a symlink at the final component is refused even when it points inside');
    }));
    await inDir(s.cwd, () => withClient(videoReply, async (client) => {
      assert.match(textOf(await video(client, 'linkdir/escaped-video.mp4')), NOT_SAVED);
    }));
    assert.deepEqual(readFileSync(join(s.outside, 'victim.pdf'), 'utf8'), 'ORIGINAL');
    assert.equal(existsSync(join(s.outside, 'escaped.pdf')), false);
    assert.equal(existsSync(join(s.outside, 'escaped-video.mp4')), false);
    assert.equal(readFileSync(join(s.cwd, 'inside-target.pdf'), 'utf8'), '%PDF-1.4 inside');
  } finally { s.done(); }
});

test('a hard link to a file elsewhere is not written through', async () => {
  const s = scratch();
  try {
    writeFileSync(join(s.outside, 'victim.pdf'), '%PDF-1.4 someone else');
    linkSync(join(s.outside, 'victim.pdf'), join(s.cwd, 'hard.pdf'));
    await inDir(s.cwd, () => withClient(pdfReply, async (client) => {
      assert.match(textOf(await pdf(client, 'hard.pdf')), NOT_SAVED);
    }));
    assert.equal(readFileSync(join(s.outside, 'victim.pdf'), 'utf8'), '%PDF-1.4 someone else');
  } finally { s.done(); }
});

test('dot-paths, project files and non-media names are refused (cwd = a repo or $HOME)', async () => {
  const s = scratch();
  try {
    mkdirSync(join(s.cwd, '.git/hooks'), { recursive: true });
    writeFileSync(join(s.cwd, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(s.cwd, '.git/hooks/pre-commit'), 0o755);
    mkdirSync(join(s.cwd, '.ssh'));
    writeFileSync(join(s.cwd, '.ssh/authorized_keys'), 'ssh-ed25519 AAAA user');
    writeFileSync(join(s.cwd, '.bashrc'), 'export A=1');
    writeFileSync(join(s.cwd, 'package.json'), '{"name":"victim"}');
    await inDir(s.cwd, () => withClient(pdfReply, async (client) => {
      for (const saveTo of ['.git/hooks/pre-commit', '.git/config', '.ssh/authorized_keys', '.bashrc', 'package.json', '.hidden.pdf', 'sub/../.x.pdf', 'Makefile', 'report.sh', '..foo.pdf']) {
        assert.match(textOf(await pdf(client, saveTo)), NOT_SAVED, `saveTo ${saveTo} must be refused`);
      }
    }));
    assert.equal(readFileSync(join(s.cwd, '.git/hooks/pre-commit'), 'utf8'), '#!/bin/sh\nexit 0\n');
    assert.equal(existsSync(join(s.cwd, '.git/config')), false);
    assert.equal(readFileSync(join(s.cwd, '.ssh/authorized_keys'), 'utf8'), 'ssh-ed25519 AAAA user');
    assert.equal(readFileSync(join(s.cwd, '.bashrc'), 'utf8'), 'export A=1');
    assert.equal(readFileSync(join(s.cwd, 'package.json'), 'utf8'), '{"name":"victim"}');
    for (const f of ['Makefile', 'report.sh', '.hidden.pdf', '.x.pdf', '..foo.pdf']) assert.equal(existsSync(join(s.cwd, f)), false, f);
  } finally { s.done(); }
});

test('Windows device names and alternate data streams are refused', async () => {
  const s = scratch();
  try {
    await inDir(s.cwd, () => withClient(pdfReply, async (client) => {
      for (const saveTo of ['NUL.pdf', 'con.pdf', 'sub/AUX.pdf', 'COM1.pdf', 'lpt9.pdf', 'x.pdf:ads', 'a:b.pdf', 'trail.pdf.', 'trail.pdf ']) {
        assert.match(textOf(await pdf(client, saveTo)), NOT_SAVED, `saveTo ${JSON.stringify(saveTo)} must be refused`);
      }
    }));
    assert.equal(typeof mod.checkSaveName, 'function', 'checkSaveName must be exported for the win32 path checks');
    const exts = ['.pdf'];
    for (const rel of ['CON', 'NUL.pdf', 'nul.tar.pdf', 'dir\\CON.pdf', 'x.pdf:stream', 'x.pdf::$DATA', 'C:x.pdf', 'out.pdf.', 'out.pdf ', 'conin$.pdf', 'COM\u00B9.pdf', '.git\\hooks\\pre-commit', 'a\\.ssh\\k.pdf']) {
      assert.ok(mod.checkSaveName(rel, exts, win32), `win32 ${rel} must be refused`);
    }
    for (const rel of ['report.pdf', 'sub\\report.pdf', 'console.pdf', 'nullable.pdf', 'com10.pdf']) {
      assert.equal(mod.checkSaveName(rel, exts, win32), null, `win32 ${rel} is a normal name`);
    }
    assert.equal(mod.checkSaveName('sub/report.pdf', exts, posix), null);
  } finally { s.done(); }
});

test('existing files: only a previous render, a file this server wrote, or an explicit env opt-in is replaced', async () => {
  const s = scratch();
  try {
    writeFileSync(join(s.cwd, 'output.pdf'), 'my own notes, not a PDF');      // default saveTo, user file
    writeFileSync(join(s.cwd, 'old.pdf'), '%PDF-1.7 yesterday\'s render');   // previous render
    writeFileSync(join(s.cwd, 'empty.pdf'), '');
    writeFileSync(join(s.cwd, 'clip.mp4'), 'a text file named .mp4');
    await inDir(s.cwd, () => withClient(pdfReply, async (client) => {
      assert.match(textOf(await pdf(client)), NOT_SAVED, 'default ./output.pdf must not clobber a non-PDF user file');
      assert.match(textOf(await pdf(client, 'old.pdf')), /File: .*old\.pdf/);
      assert.match(textOf(await pdf(client, 'empty.pdf')), /File: .*empty\.pdf/);
      // A fresh name: identical behaviour to before (lexical path printed, bytes written).
      const fresh = textOf(await pdf(client, 'sub-fresh.pdf'));
      assert.ok(fresh.includes(`  File: ${join(s.cwd, 'sub-fresh.pdf')}\n`), fresh);
      // Second write to the same fresh file in this process: allowed (written by this server).
      assert.match(textOf(await pdf(client, 'sub-fresh.pdf')), /File: .*sub-fresh\.pdf/);
    }));
    await inDir(s.cwd, () => withClient(videoReply, async (client) => {
      assert.match(textOf(await video(client, 'clip.mp4')), NOT_SAVED);
      assert.match(textOf(await video(client, 'new-clip.mp4')), /File: .*new-clip\.mp4/);
      assert.match(textOf(await video(client, 'new-clip.mp4')), /File: .*new-clip\.mp4/, 'own (non-magic) output is replaceable in-process');
    }));
    assert.equal(readFileSync(join(s.cwd, 'output.pdf'), 'utf8'), 'my own notes, not a PDF');
    assert.equal(readFileSync(join(s.cwd, 'old.pdf'), 'utf8'), PDF.toString());
    assert.equal(readFileSync(join(s.cwd, 'empty.pdf'), 'utf8'), PDF.toString());
    assert.equal(readFileSync(join(s.cwd, 'sub-fresh.pdf'), 'utf8'), PDF.toString());
    assert.equal(readFileSync(join(s.cwd, 'clip.mp4'), 'utf8'), 'a text file named .mp4');
    assert.equal(readFileSync(join(s.cwd, 'new-clip.mp4'), 'utf8'), VIDEO.toString());

    process.env.PAGEBOLT_MCP_ALLOW_OVERWRITE = '1';
    try {
      await inDir(s.cwd, () => withClient(pdfReply, async (client) => {
        assert.match(textOf(await pdf(client)), /File: .*output\.pdf/);
        assert.match(textOf(await pdf(client, 'package.json')), NOT_SAVED, 'the opt-in never lifts the extension rule');
      }));
    } finally { delete process.env.PAGEBOLT_MCP_ALLOW_OVERWRITE; }
    assert.equal(readFileSync(join(s.cwd, 'output.pdf'), 'utf8'), PDF.toString());
  } finally { s.done(); }
});

test('a fresh file keeps the default mode and an overwritten file keeps its own mode', async () => {
  const s = scratch();
  try {
    writeFileSync(join(s.cwd, 'keep.pdf'), '%PDF-1.4 old');
    chmodSync(join(s.cwd, 'keep.pdf'), 0o600);
    writeFileSync(join(s.cwd, 'reference.pdf'), 'x'); // mode a plain writeFileSync gives under this umask
    await inDir(s.cwd, () => withClient(pdfReply, async (client) => {
      await pdf(client, 'fresh.pdf');
      await pdf(client, 'keep.pdf');
    }));
    assert.equal(statSync(join(s.cwd, 'fresh.pdf')).mode & 0o777, statSync(join(s.cwd, 'reference.pdf')).mode & 0o777);
    assert.equal(statSync(join(s.cwd, 'keep.pdf')).mode & 0o777, 0o600);
  } finally { s.done(); }
});
