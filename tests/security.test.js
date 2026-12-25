import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const PRIVACY_COPY =
  'Your follower data is processed and stored locally on this device. This extension does not upload your data to external servers.';
const FRESHNESS_COPY =
  'Follower information reflects your last imported Instagram data export and may be outdated.';
const DISCLAIMER = 'Independent project. Not affiliated with Instagram or Meta.';
const POPUP_GITHUB_URL = 'https://github.com/axiomdeploy';
const URL_ATTRIBUTES = ['src', 'href', 'action', 'formaction', 'poster', 'data', 'cite'];
const EXPECTED_JSZIP_SHA256 =
  '7f839b2d4688b845c105ebf5d2f9803075f91ea0fe72bdaac176c3a04dd3d2c1';

const ALLOWED_PALETTE = new Set([
  '#e5e5e5',
  '#d4d4d4',
  '#f0f0f0',
  '#262626',
  '#737373',
  '#a3a3a3',
  '#c4c4c4',
  '#404040'
]);

const SKIP_DIRS = new Set(['node_modules', 'dist', 'release', '.git']);

function walk(dir, prefix = '') {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      results.push(...walk(path.join(dir, entry.name), relative));
    } else if (entry.isFile()) {
      results.push(relative);
    }
  }
  return results.sort();
}

const ALL_FILES = walk(ROOT);
const exists = (relative) => fs.existsSync(path.join(ROOT, relative));
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

function stripBlockComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

function normalizeText(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

const manifest = JSON.parse(read('manifest.json'));
const sourceFiles = ALL_FILES.filter((file) => file.startsWith('src/') && file.endsWith('.js'));
const htmlFiles = ALL_FILES.filter((file) => file.startsWith('src/') && file.endsWith('.html'));
const cssFiles = ['src/popup/popup.css', 'src/importer/import.css', 'src/content/badge.css'];

function parseHtmlDocument(relative) {
  const dom = new JSDOM(read(relative));
  return { dom, document: dom.window.document };
}

// ---------------------------------------------------------------------------
// Manifest and permissions
// ---------------------------------------------------------------------------

test('manifest is minimal Manifest V3 with only Instagram host access', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'insta-follow-tag');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.permissions, undefined);
  assert.equal(manifest.optional_permissions, undefined);
  assert.equal(manifest.optional_host_permissions, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.update_url, undefined);
  assert.equal(manifest.key, undefined);
  assert.equal(manifest.devtools_page, undefined);
  assert.equal(manifest.chrome_url_overrides, undefined);
  assert.deepEqual(manifest.host_permissions, ['https://www.instagram.com/*']);
  assert.deepEqual(Object.keys(manifest).sort(), [
    'action',
    'background',
    'content_scripts',
    'content_security_policy',
    'description',
    'host_permissions',
    'icons',
    'manifest_version',
    'name',
    'version'
  ]);
});

test('manifest wiring uses expectant entry points and no main-world scripts', () => {
  assert.equal(manifest.action.default_popup, 'src/popup/popup.html');
  assert.deepEqual(manifest.background, {
    service_worker: 'src/background/service-worker.js',
    type: 'module'
  });
  assert.equal(manifest.content_scripts.length, 1);
  const [contentScript] = manifest.content_scripts;
  assert.deepEqual(contentScript.matches, ['https://www.instagram.com/*']);
  assert.deepEqual(contentScript.js, ['src/content/content.js']);
  assert.deepEqual(contentScript.css, ['src/content/badge.css']);
  assert.equal(contentScript.all_frames, false);
  assert.equal(contentScript.run_at, 'document_idle');
  assert.equal(contentScript.world, undefined);
  assert.notEqual(contentScript.world, 'MAIN');
  for (const file of [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...contentScript.js,
    ...contentScript.css,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon)
  ]) {
    assert.ok(exists(file), `missing manifest reference ${file}`);
  }
});

test('extension page CSP blocks network access, remote code and eval', () => {
  const csp = manifest.content_security_policy?.extension_pages;
  assert.equal(typeof csp, 'string');
  assert.equal(manifest.content_security_policy.sandbox, undefined);
  const directives = {};
  for (const part of csp.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    directives[tokens[0]] = tokens.slice(1);
  }
  assert.deepEqual(directives['default-src'], ["'self'"]);
  assert.deepEqual(directives['script-src'], ["'self'"]);
  assert.deepEqual(directives['object-src'], ["'none'"]);
  assert.deepEqual(directives['base-uri'], ["'none'"]);
  assert.deepEqual(directives['form-action'], ["'none'"]);
  assert.deepEqual(directives['frame-src'], ["'none'"]);
  assert.deepEqual(directives['connect-src'], ["'none'"]);
  assert.deepEqual(directives['img-src'], ["'self'"]);
  assert.deepEqual(directives['style-src'], ["'self'"]);
  assert.deepEqual(directives['worker-src'], ["'self'"]);
  assert.doesNotMatch(csp, /unsafe-eval|unsafe-inline|'unsafe-hashes'|wasm-unsafe-eval/);
  assert.doesNotMatch(csp, /\*|https?:|\bdata:|\bblob:/);
});

// ---------------------------------------------------------------------------
// Static source invariants
// ---------------------------------------------------------------------------

test('extension sources contain no network, dynamic-code, HTML-sink or client-storage APIs', () => {
  const forbidden = [
    ['network API', /\bfetch\s*\(/],
    ['network API', /\bXMLHttpRequest\b/],
    ['network API', /\bWebSocket\b/],
    ['network API', /\bEventSource\b/],
    ['network API', /\bsendBeacon\b/],
    ['network API', /\bimportScripts\b/],
    ['network API', /\bRTCPeerConnection\b/],
    ['network API', /\bnavigator\.connection\b/],
    ['dynamic code', /\beval\s*\(/],
    ['dynamic code', /\bnew\s+Function\b/],
    ['dynamic code', /\bset(?:Timeout|Interval)\s*\(\s*['"`]/],
    ['dynamic import', /\bimport\s*\(/],
    ['worker creation', /\bnew\s+(?:Shared)?Worker\s*\(/],
    ['HTML sink', /\.(?:innerHTML|outerHTML|outerText)\b/],
    ['HTML sink', /\binsertAdjacentHTML\b/],
    ['HTML sink', /\bdocument\.write(?:ln)?\b/],
    ['HTML sink', /\bcreateContextualFragment\b/],
    ['HTML sink', /\bsrcdoc\b/],
    ['HTML sink', /\bDOMParser\b/],
    ['unsafe URL scheme', /javascript:/i],
    ['client storage', /\blocalStorage\b|\bsessionStorage\b/],
    ['cookies', /\bdocument\.cookie\b/],
    ['window messaging', /\bwindow\.(?:open|postMessage)\s*\(/],
    ['page script injection', /createElement\s*\(\s*['"`]script['"`]/i],
    ['script URL', /\bchrome\.runtime\.getURL\s*\(\s*['"`][^'"`]*\.js['"`]\s*\)/]
  ];
  const violations = [];
  for (const file of sourceFiles) {
    const text = stripBlockComments(read(file));
    for (const [label, pattern] of forbidden) {
      const match = pattern.exec(text);
      if (match) {
        violations.push(`${file}:${lineOf(text, match.index)} uses ${label} (${pattern})`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('IndexedDB is used only by the database module and never directly by UI or content code', () => {
  for (const file of sourceFiles) {
    const text = stripBlockComments(read(file));
    if (file === 'src/database/database.js') continue;
    assert.doesNotMatch(text, /\bindexedDB\b/, file);
  }
  assert.match(read('src/database/database.js'), /globalThis\.indexedDB/);
});

test('chrome APIs used by source are limited to the reviewed allowlist', () => {
  const allowed = new Set([
    'runtime.id',
    'runtime.sendMessage',
    'runtime.getURL',
    'runtime.connect',
    'runtime.onMessage.addListener',
    'runtime.onConnect.addListener',
    'tabs.query',
    'tabs.sendMessage',
    'tabs.create'
  ]);
  const used = new Set();
  const unexpected = [];
  const apiPattern = /\b(?:chrome|chromeApi)(?:\?\.|\.)([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)/g;
  for (const file of sourceFiles) {
    const text = stripBlockComments(read(file));
    let match;
    while ((match = apiPattern.exec(text)) !== null) {
      const api = match[1].replace(/\?/g, '');
      used.add(api);
      if (!allowed.has(api)) {
        unexpected.push(`${file}: ${api}`);
      }
    }
  }
  assert.deepEqual(unexpected, []);
  for (const required of [
    'runtime.sendMessage',
    'runtime.connect',
    'runtime.onMessage.addListener',
    'runtime.onConnect.addListener',
    'tabs.query',
    'tabs.sendMessage',
    'tabs.create'
  ]) {
    assert.ok(used.has(required), `expected chrome API not found: ${required}`);
  }
  for (const forbidden of ['tabs.executeScript', 'scripting.executeScript', 'cookies.getAll', 'history.search']) {
    assert.equal(used.has(forbidden), false);
  }
});

test('content script is a classic script with no module syntax and no page-context sharing', () => {
  const source = stripBlockComments(read('src/content/content.js'));
  assert.doesNotMatch(source, /^\s*(?:import|export)\s/m);
  assert.match(source, /^\s*\(\(\)\s*=>\s*\{/);
  assert.doesNotMatch(source, /\bunsafeWindow\b|\bexportFunction\b|\bcloneInto\b/);
  assert.match(read('src/content/content.js'), /const BADGE_TEXT = 'Follows You';/);
});

test('service worker source contains no network APIs or dynamic HTML', () => {
  for (const file of [
    'src/background/service-worker.js',
    'src/background/controller.js',
    'src/database/database.js'
  ]) {
    const text = stripBlockComments(read(file));
    assert.doesNotMatch(text, /\bfetch\b|\bXMLHttpRequest\b|\bWebSocket\b|\bimportScripts\b/, file);
  }
});

// ---------------------------------------------------------------------------
// HTML pages
// ---------------------------------------------------------------------------

test('extension pages contain no inline scripts, handlers, styles or remote references', () => {
  for (const file of htmlFiles) {
    const { dom, document } = parseHtmlDocument(file);
    assert.equal(document.documentElement.getAttribute('lang'), 'en', file);
    assert.ok(document.querySelector('title')?.textContent.trim(), file);

    for (const script of document.querySelectorAll('script')) {
      const src = script.getAttribute('src');
      assert.ok(src, `${file}: script without src`);
      assert.equal(script.textContent.trim(), '', `${file}: inline script content`);
      const attributeNames = [...script.attributes].map((attribute) => attribute.name).sort();
      const isPlainExternal = attributeNames.length === 1 && attributeNames[0] === 'src';
      const isModuleExternal =
        attributeNames.length === 2 &&
        attributeNames[0] === 'src' &&
        attributeNames[1] === 'type' &&
        script.getAttribute('type') === 'module';
      assert.ok(
        isPlainExternal || isModuleExternal,
        `${file}: unexpected script attributes (${attributeNames.join(', ')})`
      );
      assert.doesNotMatch(src, /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i, `${file}: remote script ${src}`);
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), src));
      assert.ok(exists(resolved), `${file}: missing script ${src}`);
      if (resolved.startsWith('vendor/')) {
        assert.equal(resolved, 'vendor/jszip.min.js', `${file}: unexpected vendor script`);
      }
    }

    for (const element of document.querySelectorAll('*')) {
      for (const attribute of element.attributes) {
        const name = attribute.name.toLowerCase();
        assert.equal(name.startsWith('on'), false, `${file}: inline handler ${name}`);
        assert.notEqual(name, 'style', `${file}: inline style attribute on <${element.tagName}>`);
        if (URL_ATTRIBUTES.includes(name)) {
          // The single allowed external URL in all extension pages is the
          // popup footer link to the developer's GitHub profile. It must be a
          // plain anchor that opens safely in a new tab.
          const isAllowedPopupGithubLink =
            file === 'src/popup/popup.html' &&
            element.tagName === 'A' &&
            name === 'href' &&
            attribute.value === POPUP_GITHUB_URL &&
            element.getAttribute('target') === '_blank' &&
            element.getAttribute('rel') === 'noopener noreferrer';
          if (isAllowedPopupGithubLink) continue;
          assert.doesNotMatch(
            attribute.value,
            /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i,
            `${file}: absolute URL in ${name}="${attribute.value}"`
          );
        }
      }
    }

    for (const selector of ['iframe', 'object', 'embed', 'base', 'form', 'meta[http-equiv="refresh"]']) {
      assert.equal(document.querySelector(selector), null, `${file}: forbidden <${selector}>`);
    }
    for (const button of document.querySelectorAll('button')) {
      assert.equal(button.getAttribute('type'), 'button', `${file}: button without explicit type`);
    }
    for (const image of document.querySelectorAll('img')) {
      assert.ok(image.hasAttribute('alt'), `${file}: image without alt`);
      const src = image.getAttribute('src');
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), src));
      assert.ok(exists(resolved), `${file}: missing image ${src}`);
    }
    for (const link of document.querySelectorAll('link')) {
      assert.equal(link.getAttribute('rel'), 'stylesheet', `${file}: unexpected link`);
      const href = link.getAttribute('href');
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), href));
      assert.ok(exists(resolved), `${file}: missing stylesheet ${href}`);
    }
    dom.window.close();
  }
});

test('popup footer links to the developer GitHub profile with an accessible inline SVG icon', () => {
  const { dom, document } = parseHtmlDocument('src/popup/popup.html');
  const links = [...document.querySelectorAll('a[href]')];
  const externalLinks = links.filter((link) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(link.getAttribute('href')));
  assert.equal(externalLinks.length, 1, 'the GitHub profile link must be the only external link');
  const [link] = externalLinks;
  assert.equal(link.getAttribute('href'), POPUP_GITHUB_URL);
  assert.equal(link.getAttribute('target'), '_blank');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(link.getAttribute('aria-label'), "Open axiomdeploy's GitHub profile in a new tab");
  assert.ok(link.closest('footer.footer'), 'GitHub link must live in the popup footer');

  // Inline SVG icon only: no remote image, use reference or script.
  const svg = link.querySelector('svg');
  assert.ok(svg, 'GitHub link must contain an inline SVG icon');
  assert.equal(svg.getAttribute('aria-hidden'), 'true');
  assert.equal(svg.getAttribute('focusable'), 'false');
  assert.equal(svg.getAttribute('viewBox'), '0 0 16 16');
  assert.equal(link.querySelectorAll('img, image, use, script, foreignObject').length, 0);
  assert.equal(svg.querySelectorAll('[href], [xlink\\:href]').length, 0);
  const path = svg.querySelector('path');
  assert.ok(path, 'GitHub icon must contain a vector path');
  assert.equal(path.getAttribute('fill'), 'currentColor');
  assert.match(path.getAttribute('d'), /^M6\.766 11\.328/);
  dom.window.close();
});

test('importer loads the reviewed JSZip bundle before its module entry point; popup loads none', () => {
  const importer = parseHtmlDocument('src/importer/import.html').document;
  const scripts = [...importer.querySelectorAll('script')].map((script) => ({
    src: script.getAttribute('src'),
    type: script.getAttribute('type')
  }));
  assert.deepEqual(scripts, [
    { src: '../../vendor/jszip.min.js', type: null },
    { src: 'import.js', type: 'module' }
  ]);
  const popup = parseHtmlDocument('src/popup/popup.html').document;
  const popupScripts = [...popup.querySelectorAll('script')].map((script) => script.getAttribute('src'));
  assert.deepEqual(popupScripts, ['popup.js']);
});

test('popup contains the required privacy, freshness, data management and deletion copy', () => {
  const { dom, document } = parseHtmlDocument('src/popup/popup.html');
  const text = normalizeText(document.body.textContent);
  assert.ok(text.includes(PRIVACY_COPY));
  assert.ok(text.includes(FRESHNESS_COPY));
  assert.ok(text.includes(DISCLAIMER));

  const dataHeading = document.getElementById('data-heading');
  assert.equal(dataHeading?.textContent.trim(), 'Data Management');
  assert.equal(document.getElementById('delete-data-button')?.textContent.trim(), 'Delete All Local Data');
  assert.equal(document.getElementById('confirm-delete-button')?.textContent.trim(), 'Delete All Local Data');
  assert.equal(document.getElementById('cancel-delete-button')?.textContent.trim(), 'Cancel');
  assert.ok(document.getElementById('data-count'));
  assert.ok(document.getElementById('data-date'));

  const confirmText = normalizeText(document.getElementById('delete-confirm-text').textContent);
  assert.match(confirmText, /permanently deletes all follower records/);
  assert.match(confirmText, /import report, and import history/);
  assert.match(confirmText, /does not delete your Instagram export file or any data on Instagram/);
  assert.match(confirmText, /import in progress will be cancelled/);
  assert.match(confirmText, /cannot be undone/);

  const deleteButton = document.getElementById('delete-data-button');
  assert.equal(deleteButton.getAttribute('aria-expanded'), 'false');
  assert.equal(deleteButton.getAttribute('aria-controls'), 'delete-confirm');
  assert.equal(document.getElementById('delete-confirm').hasAttribute('hidden'), true);
  assert.equal(document.querySelector('h1')?.textContent.trim(), undefined);
  assert.equal(document.querySelectorAll('h1').length, 0);
  dom.window.close();
});

test('importer page contains the required notices, steps and square-style structure', () => {
  const { dom, document } = parseHtmlDocument('src/importer/import.html');
  const text = normalizeText(document.body.textContent);
  assert.ok(text.includes(PRIVACY_COPY));
  assert.ok(text.includes(FRESHNESS_COPY));
  assert.ok(text.includes(DISCLAIMER));
  assert.equal(document.querySelectorAll('h1').length, 1);
  assert.match(text, /Accounts Center/);
  assert.match(text, /Followers and following/);
  assert.match(text, /JSON/);
  assert.match(text, /followers_\*\.json/);
  const dropzone = document.getElementById('dropzone');
  const input = document.getElementById('file-input');
  assert.ok(dropzone && input);
  assert.equal(input.getAttribute('type'), 'file');
  assert.match(input.getAttribute('accept'), /\.zip/);
  dom.window.close();
});

// ---------------------------------------------------------------------------
// Visual system
// ---------------------------------------------------------------------------

test('stylesheets use only the ash-grey palette, square corners and no gradients or shadows', () => {
  const violations = [];
  for (const file of cssFiles) {
    const css = stripBlockComments(read(file));

    if (/gradient\s*\(/i.test(css)) violations.push(`${file}: gradient`);
    if (/\b(?:url|image-set|element|cross-fade)\s*\(/i.test(css)) violations.push(`${file}: external image function`);
    if (/@import\b|@font-face\b/i.test(css)) violations.push(`${file}: @import/@font-face`);

    for (const match of css.matchAll(/(?:box|text)-shadow\s*:\s*([^;]+);/gi)) {
      const value = match[1].replace(/!important/i, '').trim().toLowerCase();
      if (value !== 'none') violations.push(`${file}: shadow "${match[1].trim()}"`);
    }
    for (const match of css.matchAll(/[a-z-]*radius\s*:\s*([^;]+);/gi)) {
      const value = match[1].replace(/!important/i, '').trim();
      if (!/^0(?:px)?$/.test(value)) violations.push(`${file}: non-zero radius "${match[1].trim()}"`);
    }
    for (const match of css.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
      if (!ALLOWED_PALETTE.has(match[0].toLowerCase())) {
        violations.push(`${file}: off-palette color ${match[0]}`);
      }
    }
    if (/\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/i.test(css)) {
      violations.push(`${file}: non-hex color function`);
    }
    const namedColor =
      /(?:^|[\s:,])(white|black|red|blue|green|gray|grey|silver|orange|purple|yellow|pink|teal|navy|maroon|olive|lime|aqua|fuchsia|gold|brown|cyan|magenta)(?![\w-])/i;
    const named = namedColor.exec(css);
    if (named) violations.push(`${file}: named color ${named[1]}`);
  }
  assert.deepEqual(violations, []);
});

test('popup and importer styles define the palette variables and visible focus styles', () => {
  const expectedVariables = {
    '--ift-page': '#e5e5e5',
    '--ift-surface': '#f0f0f0',
    '--ift-line': '#c4c4c4',
    '--ift-line-strong': '#a3a3a3',
    '--ift-ink': '#262626',
    '--ift-muted': '#737373',
    '--ift-soft': '#e5e5e5',
    '--ift-badge': '#d4d4d4',
    '--ift-badge-ink': '#404040',
    '--ift-focus': '#262626'
  };
  for (const file of ['src/popup/popup.css', 'src/importer/import.css']) {
    const css = stripBlockComments(read(file));
    for (const [name, value] of Object.entries(expectedVariables)) {
      assert.match(css, new RegExp(`${name}:\\s*${value};`), `${file} missing ${name}`);
    }
    assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--ift-focus\);[^}]*outline-offset:\s*2px;/);
    assert.match(css, /\*,\s*\n\*::before,\s*\n\*::after\s*\{[^}]*border-radius:\s*0;/);
  }
});

test('badge stylesheet targets only the extension badge class with square grey styling', () => {
  const css = stripBlockComments(read('src/content/badge.css'));
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  assert.ok(rules.length >= 1);
  for (const [, selector, body] of rules) {
    assert.equal(selector.trim(), '.ift-follows-you-badge');
    assert.match(body, /border-radius:\s*0\s*!important/);
    assert.match(body, /background:\s*#d4d4d4\s*!important/);
    assert.match(body, /color:\s*#404040\s*!important/);
    assert.match(body, /box-shadow:\s*none\s*!important/);
    assert.doesNotMatch(body, /position:\s*(?:fixed|absolute|sticky)/);
  }
  assert.doesNotMatch(css, /gradient|url\(/i);
});

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------

function pngInfo(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buffer.length > 24);
  assert.ok(buffer.subarray(0, 8).equals(signature), 'not a PNG');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

test('icons are square PNGs with expected dimensions and manifest mapping', () => {
  assert.deepEqual(manifest.icons, {
    16: 'icons/icon16.png',
    32: 'icons/icon32.png',
    48: 'icons/icon48.png',
    128: 'icons/icon128.png'
  });
  for (const size of [16, 32, 48, 128]) {
    const buffer = fs.readFileSync(path.join(ROOT, `icons/icon${size}.png`));
    const info = pngInfo(buffer);
    assert.equal(info.width, size);
    assert.equal(info.height, size);
    assert.ok(buffer.length > 100);
  }
});

test('icon source artwork is original geometric SVG with no text, images, gradients or rounded corners', () => {
  const raw = read('assets/icon.svg');
  const svg = raw.replace(/<!--[\s\S]*?-->/g, '');
  assert.match(svg, /<svg[^>]*viewBox="0 0 128 128"/);
  assert.doesNotMatch(svg, /<text\b|<image\b|<script\b|<style\b|<foreignObject\b|\bhref\s*=|url\s*\(/i);
  assert.doesNotMatch(svg, /gradient|\bfilter\s*=|\brx\s*=|\bry\s*=|opacity\s*=/i);
  const colors = [...svg.matchAll(/(?:fill|stroke)="(#[0-9a-fA-F]{6})"/g)].map((m) => m[1].toLowerCase());
  assert.ok(colors.length >= 4);
  for (const color of colors) {
    assert.ok(['#262626', '#e5e5e5', 'none'].includes(color), `unexpected icon color ${color}`);
  }
});

// ---------------------------------------------------------------------------
// Vendored code
// ---------------------------------------------------------------------------

test('vendored JSZip matches the reviewed hash and stays the only vendor bundle', () => {
  const vendorFiles = fs.readdirSync(path.join(ROOT, 'vendor')).sort();
  assert.deepEqual(vendorFiles, ['JSZip-LICENSE.markdown', 'jszip.min.js']);
  const bytes = fs.readFileSync(path.join(ROOT, 'vendor/jszip.min.js'));
  assert.equal(bytes.length, 97781);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  assert.equal(hash, EXPECTED_JSZIP_SHA256);
  const text = bytes.toString('utf8');
  assert.match(text, /JSZip v3\.10\.2/);
  const license = read('vendor/JSZip-LICENSE.markdown');
  assert.match(license, /JSZip/);
  assert.match(license, /MIT/i);
});

test('vendored JSZip contains only the documented sensitive-token allowlist', () => {
  const text = read('vendor/jszip.min.js');
  const count = (token) => text.split(token).length - 1;
  assert.equal(count('new Function'), 1);
  assert.equal(count('importScripts'), 1);
  for (const token of [
    'fetch(',
    'XMLHttpRequest',
    'WebSocket',
    'EventSource',
    'sendBeacon',
    'eval(',
    'localStorage',
    'sessionStorage',
    'document.cookie',
    'innerHTML',
    'insertAdjacentHTML'
  ]) {
    assert.equal(count(token), 0, `unexpected "${token}" in vendored JSZip`);
  }
  // The single `new Function` is the documented setimmediate string fallback.
  const index = text.indexOf('new Function');
  assert.match(
    text.slice(index - 80, index + 40),
    /e\.setImmediate=function\(e\)\{"function"!=typeof e&&\(e=new Function\(""\+e\)\)/
  );
});

// ---------------------------------------------------------------------------
// Supply chain and repository hygiene
// ---------------------------------------------------------------------------

test('dependencies are exact-pinned dev dependencies with a committed lockfile', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.private, true);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.bundleDependencies, undefined);
  assert.equal(pkg.optionalDependencies, undefined);
  const devDeps = pkg.devDependencies ?? {};
  const expected = ['@eslint/js', 'eslint', 'fake-indexeddb', 'globals', 'jsdom', 'jszip', 'playwright-core'];
  assert.deepEqual(Object.keys(devDeps).sort(), expected.sort());
  for (const [name, version] of Object.entries(devDeps)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} must be exact-pinned`);
  }
  assert.equal(typeof pkg.overrides, 'undefined');

  assert.ok(exists('package-lock.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.packages[''].name, 'insta-follow-tag');
  assert.deepEqual(lock.packages[''].devDependencies, devDeps);
  assert.equal(lock.packages[''].dependencies, undefined);
  for (const name of expected) {
    assert.equal(lock.packages[`node_modules/${name}`]?.version, devDeps[name], `${name} lock mismatch`);
  }

  const npmrc = read('.npmrc');
  assert.match(npmrc, /^ignore-scripts=true$/m);
  assert.match(npmrc, /^save-exact=true$/m);
});

test('package scripts wire every required check', () => {
  const { scripts } = JSON.parse(read('package.json'));
  for (const script of ['test', 'test:unit', 'test:e2e', 'lint', 'audit', 'check:secrets', 'build', 'verify', 'check']) {
    assert.equal(typeof scripts[script], 'string', `missing script ${script}`);
  }
  assert.match(scripts['test:unit'], /tests\/security\.test\.js/);
  assert.match(scripts['test:e2e'], /tests\/e2e\.test\.js/);
  assert.match(scripts.audit, /--audit-level=high/);
  assert.match(scripts.check, /lint/);
  assert.match(scripts.check, /test:unit/);
  assert.match(scripts.check, /audit/);
  assert.match(scripts.check, /check:secrets/);
  assert.match(scripts.check, /build/);
  assert.match(scripts.check, /verify/);
});

test('gitignore excludes dependencies, build output, archives and local secrets', () => {
  const ignore = read('.gitignore');
  for (const entry of ['node_modules/', 'dist/', '*.zip', '*.pem', '.env', '*.har', 'test-results/', 'personal-data/']) {
    assert.ok(ignore.split(/\r?\n/).includes(entry), `missing .gitignore entry ${entry}`);
  }
});

test('no archives, exports, private keys, environment files or captured data are committed', () => {
  const forbiddenNames = [
    { label: 'archive', pattern: /\.(?:zip|crx|7z|rar|tar|tgz)$/i },
    { label: 'private key', pattern: /\.(?:pem|key|p12|pfx|jks)$/i },
    { label: 'environment file', pattern: /^\.env(?:\.(?!example$).+)?$/i },
    { label: 'export JSON', pattern: /^(?:followers|following|relationships).*\.json$/i },
    { label: 'HAR capture', pattern: /\.har$/i }
  ];
  const violations = [];
  for (const file of ALL_FILES) {
    const base = path.posix.basename(file);
    for (const rule of forbiddenNames) {
      if (rule.pattern.test(base)) violations.push(`${file}: ${rule.label}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('all synthetic test fixtures stay in memory (no committed export fixtures directory)', () => {
  const fixtureFiles = ALL_FILES.filter((file) => file.startsWith('fixtures/') || file.startsWith('tests/fixtures/'));
  assert.deepEqual(fixtureFiles, []);
  const zipBuilder = read('tests/helpers/zip-builder.js');
  assert.match(zipBuilder, /export function buildZip|export function/);
});

test('required documentation and automation files exist with expected content', () => {
  const required = [
    'README.md',
    'LICENSE',
    'CONTRIBUTING.md',
    'docs/SECURITY.md',
    'docs/PRIVACY.md',
    '.github/workflows/ci.yml',
    '.github/dependabot.yml',
    'scripts/check-secrets.mjs'
  ];
  for (const file of required) {
    assert.ok(exists(file), `missing ${file}`);
    assert.ok(read(file).trim().length > 200, `${file} is unexpectedly short`);
  }
  assert.match(read('LICENSE'), /^MIT License/);
  const readme = read('README.md');
  assert.ok(readme.includes(PRIVACY_COPY));
  assert.ok(readme.includes(FRESHNESS_COPY));
  assert.ok(readme.includes(DISCLAIMER));
  assert.match(readme, /Load unpacked/);
  assert.match(readme, /npm run build/);
  assert.match(readme, /Delete All Local Data/);
  assert.doesNotMatch(readme, /100% secure|unhackable|fully secure/i);

  const security = read('docs/SECURITY.md');
  assert.match(security, /Threat|threat model/i);
  assert.match(security, /JSZip/);
  assert.match(security, /SHA-256/i);
  assert.match(security, /new Function/);
  // The document must include the honest disclaimer, and apart from that
  // negated sentence must never claim absolute security.
  const securityDisclaimer = /No software can be called [“"]100% secure[”"]\./;
  assert.match(security, securityDisclaimer, 'SECURITY.md must include the security disclaimer');
  assert.doesNotMatch(
    security.replace(securityDisclaimer, ''),
    /100% secure|unhackable/i,
    'SECURITY.md must not claim absolute security'
  );

  const privacy = read('docs/PRIVACY.md');
  assert.ok(privacy.includes(PRIVACY_COPY));
  assert.ok(privacy.includes(FRESHNESS_COPY));
  assert.match(privacy, /IndexedDB/);
  assert.match(privacy, /Delete All Local Data/);
});

test('GitHub profile README stays focused on insta-follow-tag with truthful copy and attribution', () => {
  assert.ok(exists('PROFILE_README.md'), 'missing PROFILE_README.md');
  const profile = read('PROFILE_README.md');
  const text = normalizeText(profile);
  assert.ok(profile.trim().length < 3000, 'profile README should stay short');
  assert.match(profile, /^# Axiom\b/);
  assert.ok(text.includes('https://github.com/axiomdeploy/insta-follow-tag'));
  assert.match(text, /“Follows You”|"Follows You"/);
  assert.match(text, /Followers/);
  assert.match(text, /Following/);
  assert.match(text, /data stays on your device/i);
  assert.match(text, /No password\./i);
  assert.match(text, /No tracking\./i);
  assert.match(text, /No auto follow or unfollow\./i);
  assert.match(text, /Unofficial project\./i);
  assert.match(text, /Not affiliated with Instagram or Meta\./i);
  assert.match(text, /last imported export/i);
  assert.doesNotMatch(text, /vibe[- ]?cod/i);
  assert.match(
    profile,
    /Created by \[axiomdeploy\]\(https:\/\/github\.com\/axiomdeploy\)\s*$/
  );
  // The profile README must not replace or alter the project README.
  assert.notEqual(read('README.md'), profile);
});

test('CI workflow runs lint, unit tests, audit, secret scan, build and verification', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /pull_request/);
  assert.match(ci, /npm ci --ignore-scripts/);
  assert.match(ci, /npm run lint/);
  assert.match(ci, /npm run test:unit/);
  assert.match(ci, /npm run audit/);
  assert.match(ci, /check-secrets\.mjs/);
  assert.match(ci, /npm run build/);
  assert.match(ci, /npm run verify/);
  assert.match(ci, /permissions:\s*\n\s*contents:\s*read/);
  assert.doesNotMatch(ci, /pull_request_target/);

  const dependabot = read('.github/dependabot.yml');
  assert.match(dependabot, /package-ecosystem: npm/);
  assert.match(dependabot, /package-ecosystem: github-actions/);
  assert.match(dependabot, /interval: weekly/);
});

test('E2E test file intercepts Instagram requests and never navigates to the real site', () => {
  const e2e = read('tests/e2e.test.js');
  assert.match(e2e, /\.route\(/);
  assert.match(e2e, /instagram\.com/);
  assert.match(e2e, /synthetic/i);
});
