// Builds dist/repozip-<version>.zip for upload to the Chrome Web Store and Edge Add-ons.
// Uses the extension's own ZIP writer, so it needs nothing beyond Node 18+.

import { createRequire } from 'node:module';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Zip = require('../src/zip.js');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INCLUDE = ['manifest.json', 'background.js', 'src', 'popup', 'icons'];

function listFiles(path) {
  return statSync(path).isDirectory() ? readdirSync(path).sort().flatMap((name) => listFiles(join(path, name))) : [path];
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
const config = require('../src/config.js');
if (!config.oauthClientId) {
  console.warn('Warning: src/config.js has no oauthClientId, so "Sign in with GitHub" will ask users for a Client ID. See README > Sign in with GitHub.');
}
const files = INCLUDE.flatMap((entry) => listFiles(join(ROOT, entry)));
const writer = new Zip.ZipWriter();
for (const file of files) {
  writer.add(await Zip.prepareEntry(relative(ROOT, file).split(sep).join('/'), readFileSync(file)));
}

const outDir = join(ROOT, 'dist');
const outFile = join(outDir, `repozip-${manifest.version}.zip`);
mkdirSync(outDir, { recursive: true });
writeFileSync(outFile, new Uint8Array(await writer.toBlob().arrayBuffer()));
console.log(`Packaged ${files.length} files into ${relative(ROOT, outFile)}`);
