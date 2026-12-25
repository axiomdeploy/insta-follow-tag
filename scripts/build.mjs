/**
 * Assemble the unpacked extension in dist/insta-follow-tag.
 *
 * Only runtime files are copied. Tests, docs, dev dependencies and tooling are
 * never included in the loadable extension directory.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, 'insta-follow-tag');

const FILES = [
  'manifest.json',
  'LICENSE',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
  'vendor/jszip.min.js',
  'vendor/JSZip-LICENSE.markdown',
  'src/background/service-worker.js',
  'src/background/controller.js',
  'src/content/content.js',
  'src/content/badge.css',
  'src/database/database.js',
  'src/importer/import.html',
  'src/importer/import.css',
  'src/importer/import.js',
  'src/importer/import-ui.js',
  'src/importer/parser.js',
  'src/importer/zip-importer.js',
  'src/importer/zip-preflight.js',
  'src/popup/popup.html',
  'src/popup/popup.css',
  'src/popup/popup.js',
  'src/popup/popup-ui.js',
  'src/utils/constants.js',
  'src/utils/errors.js',
  'src/utils/messages.js',
  'src/utils/username.js'
];

async function main() {
  await fs.rm(DIST, { recursive: true, force: true });
  for (const relative of FILES) {
    const source = path.join(ROOT, relative);
    const target = path.join(OUT, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(source, target);
  }
  console.log(`Built ${FILES.length} files into ${path.relative(ROOT, OUT)}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
