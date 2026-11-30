import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readZip } from './helpers/read-zip.mjs';

const require = createRequire(import.meta.url);
const Zip = require('../src/zip.js');
const encoder = new TextEncoder();

async function buildZip(files, options = {}) {
  const writer = new Zip.ZipWriter();
  for (const [name, { data, mode }] of Object.entries(files)) {
    writer.add(await Zip.prepareEntry(name, data, { mode, compress: options.compress }));
  }
  return new Uint8Array(await writer.toBlob().arrayBuffer());
}

function findUnzipTool() {
  for (const tool of process.platform === 'win32' ? ['tar'] : ['bsdtar', 'unzip']) {
    try {
      execFileSync(tool, tool === 'unzip' ? ['-v'] : ['--version'], { stdio: 'ignore' });
      return tool;
    } catch {
      // try the next tool
    }
  }
  return null;
}

test('crc32 matches the standard check value', () => {
  assert.equal(Zip.crc32(encoder.encode('123456789')), 0xcbf43926);
  assert.equal(Zip.crc32(new Uint8Array()), 0);
});

test('writes a valid archive with deflated, stored, empty and unicode entries', async () => {
  const files = {
    'docs/readme.md': { data: encoder.encode('# Hello RepoZip\n'.repeat(200)) },
    'docs/ünïcödé ✓.txt': { data: encoder.encode('unicode file name') },
    'docs/empty.txt': { data: new Uint8Array() },
    'bin/random.dat': { data: new Uint8Array(randomBytes(4096)) },
    'bin/run.sh': { data: encoder.encode('#!/bin/sh\necho hi\n'), mode: 0o100755 },
  };
  const archive = await readZip(await buildZip(files));

  assert.deepEqual(archive.map((e) => e.name), Object.keys(files));
  for (const entry of archive) {
    assert.deepEqual(entry.data, files[entry.name].data, `content of ${entry.name}`);
    assert.ok(entry.utf8, `${entry.name} uses the UTF-8 flag`);
  }
  const byName = Object.fromEntries(archive.map((e) => [e.name, e]));
  assert.equal(byName['docs/readme.md'].method, 8, 'compressible text is deflated');
  assert.equal(byName['bin/random.dat'].method, 0, 'incompressible data is stored');
  assert.equal(byName['bin/run.sh'].unixMode, 0o100755);
  assert.equal(byName['docs/empty.txt'].unixMode, 0o100644);
});

test('compress: false stores every entry', async () => {
  const archive = await readZip(await buildZip({ 'a.txt': { data: encoder.encode('a'.repeat(1000)) } }, { compress: false }));
  assert.equal(archive[0].method, 0);
});

test('archive extracts with the platform unzip tool', { skip: !findUnzipTool() && 'no bsdtar/unzip available' }, async () => {
  const tool = findUnzipTool();
  const dir = mkdtempSync(join(tmpdir(), 'repozip-test-'));
  try {
    const content = encoder.encode('extract me\n'.repeat(100));
    const zipPath = join(dir, 'test.zip');
    writeFileSync(zipPath, await buildZip({ 'folder/sub/file.txt': { data: content } }));
    const outDir = join(dir, 'out');
    mkdirSync(outDir);
    if (tool === 'unzip') execFileSync('unzip', ['-q', zipPath, '-d', outDir]);
    else execFileSync(tool, ['-xf', zipPath, '-C', outDir]);
    assert.deepEqual(new Uint8Array(readFileSync(join(outDir, 'folder', 'sub', 'file.txt'))), content);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects unsafe entry names', () => {
  for (const name of ['../evil.txt', 'a/../../b', 'a//b', '', 'dir/']) {
    assert.throws(() => Zip.normalizeEntryName(name), /Invalid ZIP entry name/, name);
  }
  assert.equal(Zip.normalizeEntryName('/lead\\slash.txt'), 'lead/slash.txt');
});
