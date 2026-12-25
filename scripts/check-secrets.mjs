/**
 * Repository secret and real-data scan.
 *
 * Walks tracked-style project files (skipping dependencies and build output)
 * and fails when it finds:
 *  - forbidden file types that must never be committed (archives, private
 *    keys, certificate bundles, Instagram export JSON, HAR files, .env files)
 *  - common credential formats or hard-coded secret assignments
 *  - Instagram session-cookie fragments
 *
 * Finding output never echoes the matched text, only the rule and location.
 * Usage: node scripts/check-secrets.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SKIP_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'release',
  '.git',
  'coverage',
  'test-results',
  'playwright-report',
  '.playwright',
  'e2e-profile',
  '.cache'
]);

// Relative directory prefixes that hold temporary browser profiles or build
// artifacts rather than project content.
const SKIP_RELATIVE_PREFIXES = ['tests/.tmp/', 'tests/tmp/'];

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.pdf',
  '.mp4',
  '.mp3'
]);

const FORBIDDEN_FILE_NAMES = [
  { name: 'archive file', pattern: /\.(?:zip|crx|7z|rar|tar|tgz)$/i },
  { name: 'private key or certificate', pattern: /\.(?:pem|key|p12|pfx|jks)$/i },
  { name: 'environment file', pattern: /^\.env(?:\.(?!example$).+)?$/i },
  { name: 'Instagram export JSON', pattern: /^(?:followers|following|relationships)[^/]*\.json$/i },
  { name: 'HAR capture', pattern: /\.har$/i }
];

const TEXT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.html',
  '.css',
  '.md',
  '.yml',
  '.yaml',
  '.txt',
  '.svg',
  '.markdown',
  ''
]);

const GENERIC_ASSIGNMENT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.env', '.txt']);

const CONTENT_RULES = [
  {
    name: 'private key block',
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/
  },
  {
    name: 'AWS access key id',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/
  },
  {
    name: 'GitHub token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/
  },
  {
    name: 'Slack token',
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/
  },
  {
    name: 'Google API key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/
  },
  {
    name: 'Stripe live key',
    pattern: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/
  },
  {
    name: 'npm access token',
    pattern: /\bnpm_[A-Za-z0-9]{36}\b/
  },
  {
    name: 'API secret key',
    pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b/
  },
  {
    name: 'Instagram session cookie',
    pattern: /\b(?:sessionid|ds_user_id)=[A-Za-z0-9%:_-]{8,}/i
  }
];

const GENERIC_ASSIGNMENT_RULE = {
  name: 'hard-coded secret assignment',
  pattern:
    /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*["'`]([^"'`\s]{8,})["'`]/i
};

async function collectFiles(dir, prefix = '') {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      if (SKIP_RELATIVE_PREFIXES.some((skip) => `${relative}/`.startsWith(skip))) continue;
      files.push(...(await collectFiles(path.join(dir, entry.name), relative)));
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }
  return files.sort();
}

async function main() {
  const files = await collectFiles(ROOT);
  const findings = [];
  let scanned = 0;

  for (const relative of files) {
    const base = path.posix.basename(relative);
    const extension = path.posix.extname(base).toLowerCase();

    let forbidden = null;
    for (const rule of FORBIDDEN_FILE_NAMES) {
      if (rule.pattern.test(base)) {
        forbidden = rule;
        break;
      }
    }
    if (forbidden) {
      findings.push({ file: relative, line: 0, rule: `forbidden ${forbidden.name}` });
      continue;
    }

    if (BINARY_EXTENSIONS.has(extension)) continue;
    if (!TEXT_EXTENSIONS.has(extension)) continue;
    if (relative === 'package-lock.json') continue;

    let text;
    try {
      const buffer = await fs.readFile(path.join(ROOT, relative));
      // Skip anything that looks binary (NUL byte in the first 4 KiB).
      if (buffer.subarray(0, 4096).includes(0)) continue;
      text = buffer.toString('utf8');
    } catch {
      continue;
    }
    scanned += 1;

    const lines = text.split(/\r?\n/);
    const isVendor = relative.startsWith('vendor/');
    const genericAllowed = GENERIC_ASSIGNMENT_EXTENSIONS.has(extension) && !isVendor;

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.includes('check-secrets:ignore')) continue;
      for (const rule of CONTENT_RULES) {
        if (rule.pattern.test(line)) {
          findings.push({ file: relative, line: index + 1, rule: rule.name });
        }
      }
      if (genericAllowed && GENERIC_ASSIGNMENT_RULE.pattern.test(line)) {
        findings.push({ file: relative, line: index + 1, rule: GENERIC_ASSIGNMENT_RULE.name });
      }
    }
  }

  if (findings.length > 0) {
    for (const finding of findings) {
      const location = finding.line > 0 ? `${finding.file}:${finding.line}` : finding.file;
      console.error(`FAIL: ${finding.rule} at ${location}`);
    }
    console.error(`Secret scan failed with ${findings.length} finding(s).`);
    process.exitCode = 1;
    return;
  }

  console.log(`Secret scan passed: ${scanned} text files checked, no findings.`);
}

main().catch((error) => {
  console.error(`Secret scan could not run: ${error.message}`);
  process.exitCode = 1;
});
