/**
 * Verify the built extension directory:
 *  - manifest is valid JSON with the expected minimal permissions
 *  - every file referenced by the manifest exists
 *  - no unexpected files (tests, docs, source maps, archives) are present
 *  - icons have the expected PNG signature and dimensions
 *  - the vendored JSZip matches the reviewed SHA-256
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'dist', 'insta-follow-tag');
const EXPECTED_JSZIP_SHA256 =
  '7f839b2d4688b845c105ebf5d2f9803075f91ea0fe72bdaac176c3a04dd3d2c1';

const failures = [];
function check(condition, message) {
  if (!condition) failures.push(message);
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function listFiles(dir, prefix = '') {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(path.join(dir, entry.name), relative)));
    } else {
      files.push(relative);
    }
  }
  return files.sort();
}

function pngDimensions(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(signature)) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function main() {
  if (!(await exists(OUT))) {
    throw new Error('dist/insta-follow-tag is missing. Run "npm run build" first.');
  }

  const manifest = JSON.parse(await fs.readFile(path.join(OUT, 'manifest.json'), 'utf8'));
  check(manifest.manifest_version === 3, 'manifest_version must be 3');
  check(manifest.permissions === undefined, 'manifest must not request any permissions');
  check(
    Array.isArray(manifest.host_permissions) &&
      manifest.host_permissions.length === 1 &&
      manifest.host_permissions[0] === 'https://www.instagram.com/*',
    'host_permissions must contain only https://www.instagram.com/*'
  );
  check(manifest.optional_permissions === undefined, 'optional_permissions must not be requested');
  check(manifest.web_accessible_resources === undefined, 'no web_accessible_resources are needed');
  check(manifest.externally_connectable === undefined, 'externally_connectable must not be set');

  const referenced = new Set(['manifest.json']);
  for (const icon of Object.values(manifest.icons ?? {})) referenced.add(icon);
  for (const icon of Object.values(manifest.action?.default_icon ?? {})) referenced.add(icon);
  if (manifest.action?.default_popup) referenced.add(manifest.action.default_popup);
  if (manifest.background?.service_worker) referenced.add(manifest.background.service_worker);
  for (const script of manifest.content_scripts ?? []) {
    for (const file of [...(script.js ?? []), ...(script.css ?? [])]) referenced.add(file);
  }

  for (const relative of referenced) {
    check(await exists(path.join(OUT, relative)), `manifest reference missing: ${relative}`);
  }

  // Follow local imports from extension pages and the service worker.
  const sourceFiles = (await listFiles(OUT)).filter((file) => file.endsWith('.js'));
  for (const relative of sourceFiles) {
    const text = await fs.readFile(path.join(OUT, relative), 'utf8');
    const importPattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
    let match;
    while ((match = importPattern.exec(text)) !== null) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relative), match[1]));
      check(await exists(path.join(OUT, resolved)), `${relative} imports missing file ${match[1]}`);
    }
  }

  for (const [size, relative] of Object.entries(manifest.icons ?? {})) {
    const buffer = await fs.readFile(path.join(OUT, relative));
    const dimensions = pngDimensions(buffer);
    check(
      dimensions !== null && dimensions.width === Number(size) && dimensions.height === Number(size),
      `${relative} must be a ${size}x${size} PNG`
    );
  }

  const jszip = await fs.readFile(path.join(OUT, 'vendor', 'jszip.min.js'));
  const hash = crypto.createHash('sha256').update(jszip).digest('hex');
  check(hash === EXPECTED_JSZIP_SHA256, 'vendored JSZip SHA-256 does not match the reviewed copy');

  const files = await listFiles(OUT);
  for (const file of files) {
    check(!file.startsWith('tests/'), `test file leaked into build: ${file}`);
    check(!file.endsWith('.map'), `source map leaked into build: ${file}`);
    check(!file.endsWith('.zip'), `archive leaked into build: ${file}`);
    check(!file.startsWith('node_modules/'), `node_modules leaked into build: ${file}`);
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(`FAIL: ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Verified ${files.length} files in dist/insta-follow-tag`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
