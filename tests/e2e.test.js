/* global document, window, indexedDB */
/**
 * Real-extension end-to-end test.
 *
 * Loads the unpacked extension into a headless Brave or Edge persistent
 * context through playwright-core. Every request to https://www.instagram.com
 * is intercepted and answered with synthetic markup generated in this file;
 * the test never contacts Instagram or any other external host.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import {
  followerEntry,
  followersJson,
  zipWithFollowers
} from './helpers/zip-builder.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const EXTENSION_PATH = ROOT;
const TMP_ROOT = path.join(ROOT, 'tests', '.tmp');
const INSTAGRAM_ORIGIN = 'https://www.instagram.com';
const PROFILE_PATH = '/synthetic.profile/';
const PRIVACY_COPY =
  'Your follower data is processed and stored locally on this device. This extension does not upload your data to external servers.';
const FRESHNESS_COPY =
  'Follower information reflects your last imported Instagram data export and may be outdated.';

function browserCandidates() {
  const candidates = [];
  if (process.env.BRAVE_PATH) candidates.push(process.env.BRAVE_PATH);
  if (process.env.EDGE_PATH) candidates.push(process.env.EDGE_PATH);

  if (process.platform === 'win32') {
    const programFiles = process.env.PROGRAMFILES;
    const programFilesX86 = process.env['PROGRAMFILES(X86)'];
    const localAppData = process.env.LOCALAPPDATA;
    if (programFiles) {
      candidates.push(
        path.join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
      );
      candidates.push(path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    if (programFilesX86) {
      candidates.push(
        path.join(programFilesX86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
      );
      candidates.push(
        path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      );
    }
    if (localAppData) {
      candidates.push(
        path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
      );
      candidates.push(path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    candidates.push(
      '/usr/bin/brave-browser',
      '/usr/bin/brave',
      '/snap/bin/brave',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/opt/microsoft/msedge/msedge'
    );
  }
  return [...new Set(candidates)];
}

function findBrowser() {
  for (const candidate of browserCandidates()) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'E2E requires an installed Brave or Edge browser. Set BRAVE_PATH or EDGE_PATH to its executable.'
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

async function poll(probe, predicate, label, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      lastValue = await probe();
      lastError = null;
      if (predicate(lastValue)) return lastValue;
    } catch (error) {
      lastError = error;
    }
    await sleep(60);
  }
  if (lastError) throw new Error(`Timed out waiting for ${label}: ${lastError.message}`);
  throw new Error(`Timed out waiting for ${label}; last value: ${JSON.stringify(lastValue)}`);
}

// ---------------------------------------------------------------------------
// Synthetic Instagram pages (served through request routing only)
// ---------------------------------------------------------------------------

function syntheticRowScript() {
  return `
    function makeRow(username, actionLabel) {
      const row = document.createElement('div');
      row.className = 'row';
      row.dataset.username = username;
      const avatar = document.createElement('a');
      avatar.className = 'avatar';
      avatar.href = '/' + username + '/';
      avatar.setAttribute('aria-label', username + ' avatar');
      avatar.textContent = username.slice(0, 1).toUpperCase();
      const meta = document.createElement('div');
      meta.className = 'meta';
      const name = document.createElement('a');
      name.className = 'name';
      name.href = '/' + username + '/';
      const handle = document.createElement('span');
      handle.textContent = username;
      name.append(handle);
      const fullname = document.createElement('span');
      fullname.className = 'fullname';
      fullname.textContent = username.charAt(0).toUpperCase() + username.slice(1) + ' Synthetic';
      meta.append(name, fullname);
      const action = document.createElement('button');
      action.type = 'button';
      action.textContent = actionLabel;
      row.append(avatar, meta, action);
      return row;
    }
  `;
}

function profilePageHtml() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>Synthetic Instagram profile</title>
    <style>
      body { margin: 0; padding: 24px; font-family: sans-serif; background: #fff; color: #111; }
      a { color: #0645ad; }
      [role="dialog"] { border: 1px solid #777; padding: 16px; margin: 16px 0; background: #fafafa; }
      .row { display: flex; align-items: center; gap: 10px; padding: 6px 0; }
      .avatar { display: inline-block; width: 28px; height: 28px; line-height: 28px; text-align: center; background: #ddd; color: #222; text-decoration: none; }
      .meta { display: block; }
      .fullname { display: block; color: #555; font-size: 12px; }
      section { margin: 8px 0; }
    </style>
  </head>
  <body>
    <main id="profile-main">
      <header id="profile-header">
        <h1>synthetic.profile</h1>
        <button id="followers-trigger" type="button">1,234 followers</button>
        <button id="following-trigger" type="button">567 following</button>
        <button id="open-settings" type="button">Settings</button>
        <p>Profile header link outside any list: <a href="/alice/">alice</a></p>
      </header>
      <section id="feed">
        <h2>Feed</h2>
        <p>Feed post by <a href="/bob/">bob</a></p>
      </section>
    </main>
    <div id="overlay-root"></div>
    <script>
      (() => {
        const overlayRoot = document.getElementById('overlay-root');
        ${syntheticRowScript()}

        function closeList() {
          overlayRoot.replaceChildren();
        }

        function openSettings() {
          if (document.getElementById('settings-dialog')) return;
          const dialog = document.createElement('div');
          dialog.id = 'settings-dialog';
          dialog.setAttribute('role', 'dialog');
          dialog.setAttribute('aria-label', 'Settings');
          const heading = document.createElement('h2');
          heading.textContent = 'Settings';
          const copy = document.createElement('p');
          copy.textContent = 'Synthetic non-list dialog that covers the list underneath.';
          const close = document.createElement('button');
          close.type = 'button';
          close.id = 'close-settings';
          close.textContent = 'Close settings';
          close.addEventListener('click', () => dialog.remove());
          dialog.append(heading, copy, close);
          document.body.append(dialog);
        }

        function openList(kind) {
          overlayRoot.replaceChildren();
          const isFollowers = kind === 'followers';
          const dialog = document.createElement('div');
          dialog.id = isFollowers ? 'followers-dialog' : 'following-dialog';
          dialog.setAttribute('role', 'dialog');
          dialog.setAttribute('aria-modal', 'true');

          const heading = document.createElement('h2');
          heading.textContent = isFollowers ? 'Followers' : 'Following';
          dialog.append(heading);

          if (isFollowers) {
            const suggested = document.createElement('section');
            suggested.id = 'suggested-block';
            const suggestedHeading = document.createElement('h3');
            suggestedHeading.textContent = 'Suggested for you';
            const suggestedList = document.createElement('div');
            suggestedList.id = 'suggested-list';
            suggestedList.className = 'row-list';
            suggestedList.append(makeRow('carol', 'Follow'), makeRow('zoe', 'Follow'));
            suggested.append(suggestedHeading, suggestedList);
            dialog.append(suggested);
          }

          const list = document.createElement('div');
          list.id = 'primary-list';
          list.className = 'row-list';
          const usernames = isFollowers
            ? ['alice', 'bob', 'carol', 'dave', 'erin', 'zoe']
            : ['bob', 'dave', 'erin', 'frank', 'zoe'];
          for (const username of usernames) {
            list.append(makeRow(username, isFollowers ? 'Remove' : 'Following'));
          }
          dialog.append(list);

          if (isFollowers) {
            const loadMore = document.createElement('button');
            loadMore.type = 'button';
            loadMore.id = 'load-more';
            loadMore.textContent = 'Load more';
            loadMore.addEventListener('click', () => {
              list.append(makeRow('frank', 'Remove'));
            });
            dialog.append(loadMore);
          }

          const close = document.createElement('button');
          close.type = 'button';
          close.id = 'close-list';
          close.textContent = 'Close';
          close.addEventListener('click', closeList);
          dialog.append(close);

          overlayRoot.append(dialog);
        }

        document.getElementById('followers-trigger').addEventListener('click', () => openList('followers'));
        document.getElementById('following-trigger').addEventListener('click', () => openList('following'));
        document.getElementById('open-settings').addEventListener('click', openSettings);
      })();
    </script>
  </body>
</html>`;
}

function listRouteHtml(list) {
  const usernames = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'zoe'];
  const rows = usernames
    .map(
      (username) => `<div class="row" data-username="${username}">
        <a class="avatar" href="/${username}/">${username.slice(0, 1).toUpperCase()}</a>
        <div class="meta">
          <a class="name" href="/${username}/"><span>${username}</span></a>
          <span class="fullname">${username} Synthetic</span>
        </div>
        <button type="button">Remove</button>
      </div>`
    )
    .join('\n');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>Synthetic Instagram ${list} route</title>
    <style>
      body { margin: 0; padding: 24px; font-family: sans-serif; }
      .row { display: flex; align-items: center; gap: 10px; padding: 6px 0; }
      .meta { display: block; }
      .fullname { display: block; color: #555; font-size: 12px; }
    </style>
  </head>
  <body>
    <main id="route-main">
      <h1>${list === 'followers' ? 'Followers' : 'Following'}</h1>
      <div id="route-list" class="row-list">${rows}</div>
    </main>
  </body>
</html>`;
}

function explorePageHtml() {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Synthetic Instagram Explore</title></head>
  <body>
    <main id="explore-main">
      <h1>Explore</h1>
      <button id="fake-followers" type="button">Followers</button>
      <div class="row" data-username="alice">
        <a class="name" href="/alice/"><span>alice</span></a>
        <button type="button">Follow</button>
      </div>
    </main>
  </body>
</html>`;
}

function fallbackPageHtml() {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Synthetic Instagram page</title></head>
  <body>
    <main id="generic-main">
      <h1>Instagram</h1>
      <p>Synthetic page with no Followers or Following list.</p>
      <a href="/alice/">alice</a>
    </main>
  </body>
</html>`;
}

async function installInstagramRoutes(context) {
  await context.route(`${INSTAGRAM_ORIGIN}/**`, async (route) => {
    const request = route.request();
    if (request.resourceType() !== 'document') {
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    const url = new URL(request.url());
    let body;
    if (url.pathname === PROFILE_PATH) {
      body = profilePageHtml();
    } else if (url.pathname === '/explore/') {
      body = explorePageHtml();
    } else {
      const routeMatch = /^\/[^/]+\/(followers|following)\/?$/.exec(url.pathname);
      body = routeMatch ? listRouteHtml(routeMatch[1]) : fallbackPageHtml();
    }
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body
    });
  });
}

// ---------------------------------------------------------------------------
// Extension inspection and UI helpers
// ---------------------------------------------------------------------------

async function inspectDatabase(page) {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open('insta-follow-tag');
        request.onerror = () => reject(new Error('Could not open extension database'));
        request.onsuccess = () => {
          const db = request.result;
          const stores = [...db.objectStoreNames];
          if (!stores.includes('followers') || !stores.includes('meta')) {
            db.close();
            resolve({ stores, followers: [], metaKeys: [], meta: {} });
            return;
          }
          const transaction = db.transaction(['followers', 'meta'], 'readonly');
          const followersRequest = transaction.objectStore('followers').getAll();
          const metaRequest = transaction.objectStore('meta').getAll();
          transaction.onerror = () => {
            db.close();
            reject(new Error('Could not read extension database'));
          };
          transaction.oncomplete = () => {
            const meta = {};
            for (const record of metaRequest.result) meta[record.key] = record.value;
            db.close();
            resolve({
              stores,
              followers: followersRequest.result.map((record) => record.username).sort(),
              metaKeys: Object.keys(meta).sort(),
              meta
            });
          };
        };
      })
  );
}

async function readPopup(popup) {
  const values = await popup.evaluate(() => ({
    snapshotState: document.getElementById('snapshot-state')?.textContent ?? '',
    snapshotDetail: document.getElementById('snapshot-detail')?.textContent ?? '',
    dataCount: document.getElementById('data-count')?.textContent ?? '',
    dataDate: document.getElementById('data-date')?.textContent ?? '',
    dataLastImport: document.getElementById('data-last-import')?.textContent ?? '',
    importLabel: document.getElementById('import-button')?.textContent ?? '',
    importDisabled: document.getElementById('import-button')?.disabled ?? null,
    deleteDisabled: document.getElementById('delete-data-button')?.disabled ?? null,
    confirmHidden: document.getElementById('delete-confirm')?.hidden ?? null,
    confirmExpanded: document.getElementById('delete-data-button')?.getAttribute('aria-expanded'),
    deleteDisabledDuringConfirm: document.getElementById('confirm-delete-button')?.disabled ?? null,
    statusContentHidden: document.getElementById('status-content')?.hidden ?? null,
    statusLoadingHidden: document.getElementById('status-loading')?.hidden ?? null,
    statusErrorHidden: document.getElementById('status-error')?.hidden ?? null,
    deleteText: document.getElementById('delete-data-button')?.textContent ?? '',
    deleteConfirmText: document.getElementById('delete-confirm-text')?.textContent ?? '',
    activeElementId: document.activeElement?.id ?? '',
    githubLink: (() => {
      const link = document.querySelector('footer.footer a.footer-link');
      if (!link) return null;
      const svg = link.querySelector('svg');
      return {
        href: link.getAttribute('href'),
        target: link.getAttribute('target'),
        rel: link.getAttribute('rel'),
        ariaLabel: link.getAttribute('aria-label'),
        hasInlineSvg: Boolean(svg),
        svgAriaHidden: svg?.getAttribute('aria-hidden') ?? '',
        remoteImages: link.querySelectorAll('img, image').length
      };
    })(),
    bodyText: document.body.textContent ?? ''
  }));
  for (const key of [
    'snapshotState',
    'snapshotDetail',
    'dataCount',
    'dataDate',
    'dataLastImport',
    'importLabel',
    'deleteText',
    'deleteConfirmText',
    'bodyText'
  ]) {
    values[key] = normalizeText(values[key]);
  }
  return values;
}

async function waitForPopup(popup, predicate, label) {
  return poll(async () => await readPopup(popup), predicate, `popup ${label}`);
}

async function openImporterFromPopup(context, popup) {
  const pagePromise = context.waitForEvent('page');
  await popup.click('#import-button');
  const importer = await pagePromise;
  await importer.waitForLoadState('domcontentloaded');
  await importer.waitForSelector('#choose-file');
  const url = new URL(importer.url());
  assert.equal(url.protocol, 'chrome-extension:');
  assert.equal(url.pathname, '/src/importer/import.html');
  return importer;
}

async function chooseFile(importer, payload) {
  const [chooser] = await Promise.all([
    importer.waitForEvent('filechooser'),
    importer.click('#choose-file')
  ]);
  await chooser.setFiles(payload);
}

function zipPayload(name, files, extraEntries = []) {
  return {
    name,
    mimeType: 'application/zip',
    buffer: zipWithFollowers(files, extraEntries)
  };
}

async function readImporter(importer) {
  const values = await importer.evaluate(() => ({
    successHidden: document.getElementById('success-panel')?.hidden ?? null,
    errorHidden: document.getElementById('error-panel')?.hidden ?? null,
    progressHidden: document.getElementById('progress-panel')?.hidden ?? null,
    successSummary: document.getElementById('success-summary')?.textContent ?? '',
    reportFiles: document.getElementById('report-files')?.textContent ?? '',
    reportRecords: document.getElementById('report-records')?.textContent ?? '',
    reportImported: document.getElementById('report-imported')?.textContent ?? '',
    reportDuplicates: document.getElementById('report-duplicates')?.textContent ?? '',
    reportInvalid: document.getElementById('report-invalid')?.textContent ?? '',
    reportTime: document.getElementById('report-time')?.textContent ?? '',
    errorMessage: document.getElementById('error-message')?.textContent ?? '',
    errorDetail: document.getElementById('error-detail')?.textContent ?? '',
    progressPhase: document.getElementById('progress-phase')?.textContent ?? '',
    cancelDisabled: document.getElementById('cancel-import')?.disabled ?? null,
    chooseDisabled: document.getElementById('choose-file')?.disabled ?? null,
    dropzoneState: document.getElementById('dropzone')?.dataset.state ?? '',
    bodyText: document.body.textContent ?? ''
  }));
  for (const key of [
    'successSummary',
    'reportFiles',
    'reportRecords',
    'reportImported',
    'reportDuplicates',
    'reportInvalid',
    'reportTime',
    'errorMessage',
    'errorDetail',
    'progressPhase',
    'bodyText'
  ]) {
    values[key] = normalizeText(values[key]);
  }
  return values;
}

async function waitForImporter(importer, predicate, label) {
  return poll(async () => await readImporter(importer), predicate, `importer ${label}`, 20000);
}

async function installArrayBufferHold(importer) {
  await importer.evaluate(() => {
    const original = File.prototype.arrayBuffer;
    window.__iftE2eOriginalArrayBuffer = original;
    window.__iftE2eReleaseRead = null;
    File.prototype.arrayBuffer = function heldArrayBuffer() {
      const file = this;
      return new Promise((resolve, reject) => {
        window.__iftE2eReleaseRead = () => {
          original.call(file).then(resolve, reject);
        };
      });
    };
  });
}

async function releaseHeldRead(importer) {
  await importer.evaluate(() => {
    const release = window.__iftE2eReleaseRead;
    if (typeof release !== 'function') throw new Error('No held file read to release');
    release();
  });
}

async function readRowBadges(page, containerSelector) {
  return page.evaluate((selector) => {
    const container = document.querySelector(selector);
    if (!container) return null;
    const rows = [...container.querySelectorAll('.row')];
    return rows.map((row) => {
      const badges = [...row.querySelectorAll('[data-ift-badge="insta-follow-tag"]')];
      const badge = badges.length === 1 ? badges[0] : null;
      return {
        username: row.dataset.username ?? '',
        badgeCount: badges.length,
        badgeText: badges.map((element) => element.textContent),
        badgePlacement: badge
          ? {
              insideInteractive: Boolean(badge.closest('a, button')),
              previousTag: badge.previousElementSibling?.tagName ?? '',
              previousText: badge.previousElementSibling?.textContent ?? '',
              badgeClass: badge.className,
              role: badge.getAttribute('role'),
              ariaLabel: badge.getAttribute('aria-label') ?? ''
            }
          : null
      };
    });
  }, containerSelector);
}

function badgeSummary(rows) {
  return rows
    .filter((row) => row.badgeCount > 0)
    .map((row) => row.username)
    .sort();
}

async function waitForBadges(page, containerSelector, expected, label, timeoutMs = 10000) {
  const wanted = [...expected].sort();
  const rows = await poll(
    async () => await readRowBadges(page, containerSelector),
    (value) => Array.isArray(value) && JSON.stringify(badgeSummary(value)) === JSON.stringify(wanted),
    `badges in ${containerSelector} (${label})`,
    timeoutMs
  );
  for (const row of rows) {
    if (row.badgeCount === 0) continue;
    assert.equal(row.badgeCount, 1, `${label}: duplicate badges on ${row.username}`);
    assert.deepEqual(row.badgeText, ['Follows You'], `${label}: badge text for ${row.username}`);
    assert.equal(row.badgePlacement.badgeClass, 'ift-follows-you-badge');
    assert.equal(row.badgePlacement.role, 'note');
    assert.match(row.badgePlacement.ariaLabel, /^Follows You\./);
    assert.equal(row.badgePlacement.insideInteractive, false, `${label}: badge inside a link/button`);
    assert.equal(row.badgePlacement.previousTag, 'A', `${label}: badge is not after profile link`);
    assert.equal(row.badgePlacement.previousText, row.username, `${label}: wrong anchor`);
  }
  return rows;
}

async function countAllBadges(page) {
  return page.locator('[data-ift-badge="insta-follow-tag"]').count();
}

async function waitForAllBadgeCount(page, expected, label, timeoutMs = 10000) {
  return poll(
    async () => await countAllBadges(page),
    (value) => value === expected,
    `${label}: ${expected} badge(s) on page`,
    timeoutMs
  );
}

async function expectNoBadgesStable(page, label, durationMs = 350) {
  const witness = page.locator('[data-ift-badge="insta-follow-tag"]');
  await page.waitForTimeout(durationMs);
  assert.equal(await witness.count(), 0, `${label}: unexpected badges appeared`);
}

async function openProfileList(ig, kind) {
  await ig.click(kind === 'followers' ? '#followers-trigger' : '#following-trigger');
  const dialogSelector = kind === 'followers' ? '#followers-dialog' : '#following-dialog';
  await ig.waitForSelector(dialogSelector, { state: 'visible' });
}

// ---------------------------------------------------------------------------
// End-to-end scenario
// ---------------------------------------------------------------------------

test('real-extension E2E: synthetic Instagram fixtures with local import lifecycle', async (t) => {
  const browserPath = findBrowser();
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const profileDir = fs.mkdtempSync(path.join(TMP_ROOT, 'e2e-profile-'));
  const headless = process.env.IFT_E2E_HEADED !== '1';

  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath: browserPath,
    headless,
    locale: 'en-US',
    viewport: { width: 1280, height: 900 },
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-features=Translate,MediaRouter,OptimizationHints',
      '--metrics-recording-only'
    ]
  });

  const requestedUrls = [];
  context.on('request', (request) => {
    requestedUrls.push(request.url());
  });

  let importer;
  let ig;

  t.after(async () => {
    try {
      await context.close();
    } finally {
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  });

  // Capture the extension id from the real service worker URL.
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 20000 });
  const workerMatch = /^chrome-extension:\/\/([a-p]{32})\/src\/background\/service-worker\.js$/.exec(
    worker.url()
  );
  assert.ok(workerMatch, `unexpected service worker URL: ${worker.url()}`);
  const extensionId = workerMatch[1];
  const extensionUrl = (relative) => `chrome-extension://${extensionId}/${relative}`;

  await installInstagramRoutes(context);

  const popup = context.pages()[0] ?? (await context.newPage());
  await popup.goto(extensionUrl('src/popup/popup.html'));
  await waitForPopup(
    popup,
    (view) =>
      view.statusContentHidden === false &&
      view.statusLoadingHidden === true &&
      view.snapshotState === 'No snapshot stored',
    'initial empty state'
  );

  await t.test('popup starts empty, shows required notices and has an empty local database', async () => {
    const view = await readPopup(popup);
    assert.equal(view.snapshotState, 'No snapshot stored');
    assert.equal(view.dataCount, '0');
    assert.equal(view.dataDate, 'Never');
    assert.equal(view.dataLastImport, 'No imports yet');
    assert.equal(view.importLabel, 'Import Instagram export');
    assert.equal(view.importDisabled, false);
    assert.equal(view.deleteText, 'Delete All Local Data');
    assert.equal(view.deleteDisabled, false);
    assert.equal(view.confirmHidden, true);
    assert.equal(view.confirmExpanded, 'false');
    assert.ok(view.bodyText.includes(PRIVACY_COPY), 'privacy notice must appear verbatim');
    assert.ok(view.bodyText.includes(FRESHNESS_COPY), 'freshness notice must appear verbatim');
    assert.ok(view.bodyText.includes('Data Management'));
    assert.ok(view.bodyText.includes('Independent project. Not affiliated with Instagram or Meta.'));
    assert.deepEqual(view.githubLink, {
      href: 'https://github.com/axiomdeploy',
      target: '_blank',
      rel: 'noopener noreferrer',
      ariaLabel: "Open axiomdeploy's GitHub profile in a new tab",
      hasInlineSvg: true,
      svgAriaHidden: 'true',
      remoteImages: 0
    });
    assert.match(
      view.deleteConfirmText,
      /permanently deletes all follower records, the import report, and import history/
    );
    assert.match(view.deleteConfirmText, /does not delete your Instagram export file or any data on Instagram/);
    assert.match(view.deleteConfirmText, /An import in progress will be cancelled\. This cannot be undone\./);

    const database = await inspectDatabase(popup);
    assert.deepEqual(database.stores.sort(), ['followers', 'meta']);
    assert.deepEqual(database.followers, []);
    assert.deepEqual(database.metaKeys, []);
  });

  await t.test('popup opens a dedicated importer tab and the first import commits snapshot A', async () => {
    importer = await openImporterFromPopup(context, popup);
    const initial = await readImporter(importer);
    assert.equal(initial.successHidden, true);
    assert.equal(initial.errorHidden, true);
    assert.equal(initial.progressHidden, true);
    assert.equal(initial.chooseDisabled, false);
    assert.equal(initial.cancelDisabled, true);
    assert.equal(initial.dropzoneState, 'idle');
    assert.ok(initial.bodyText.includes(PRIVACY_COPY));
    assert.ok(initial.bodyText.includes(FRESHNESS_COPY));

    const zipA = zipPayload(
      'synthetic-export-a.zip',
      {
        'followers_1.json': JSON.stringify([
          followerEntry('alice'),
          followerEntry('bob'),
          followerEntry('alice'),
          { title: 'bad name', string_list_data: [] }
        ]),
        'followers_2.json': JSON.stringify({
          relationships_followers: [
            followerEntry('carol'),
            followerEntry('bob'),
            followerEntry('frank')
          ]
        })
      },
      [
        { name: 'following.json', data: '{"relationships_following":[]}', method: 8 },
        { name: 'notes/readme.txt', data: 'Synthetic non-follower file', method: 8 }
      ]
    );
    await chooseFile(importer, zipA);

    const success = await waitForImporter(
      importer,
      (view) => view.successHidden === false,
      'success after import A'
    );
    assert.equal(success.errorHidden, true);
    assert.equal(success.progressHidden, true);
    assert.equal(success.successSummary, 'Saved 4 followers locally from 2 follower files.');
    assert.equal(success.reportFiles, '2');
    assert.equal(success.reportRecords, '7');
    assert.equal(success.reportImported, '4');
    assert.equal(success.reportDuplicates, '2');
    assert.equal(success.reportInvalid, '1');
    assert.notEqual(success.reportTime, '');
    assert.equal(success.chooseDisabled, false);
    assert.equal(success.cancelDisabled, true);

    const popupReady = await waitForPopup(
      popup,
      (view) =>
        view.snapshotState === 'Snapshot ready' &&
        view.dataCount === '4' &&
        view.dataLastImport.startsWith('Completed ·') &&
        view.importLabel === 'Import another export' &&
        view.importDisabled === false,
      'snapshot A committed'
    );
    assert.notEqual(popupReady.dataDate, 'Never');
    assert.ok(popupReady.snapshotDetail.includes('4 followers stored locally.'));
    assert.ok(popupReady.snapshotDetail.includes('Labels appear only inside Followers and Following lists.'));

    const database = await inspectDatabase(popup);
    assert.deepEqual(database.followers, ['alice', 'bob', 'carol', 'frank']);
    assert.deepEqual(database.metaKeys, ['dataset', 'lastImport']);
    assert.equal(database.meta.dataset.count, 4);
    assert.equal(database.meta.dataset.generation, 1);
    assert.deepEqual(database.meta.dataset.report, {
      filesProcessed: 2,
      recordsRead: 7,
      imported: 4,
      duplicates: 2,
      invalidSkipped: 1
    });
    assert.equal(database.meta.lastImport.status, 'success');
    assert.equal(database.meta.lastImport.at, database.meta.dataset.importedAt);
  });

  await t.test('content script badges only visible Followers/Following lists, dynamic rows and overlays', async () => {
    ig = await context.newPage();
    await ig.goto(`${INSTAGRAM_ORIGIN}${PROFILE_PATH}`, { waitUntil: 'load' });
    await ig.waitForSelector('#followers-trigger');
    await expectNoBadgesStable(ig, 'profile page without an open list');

    // Followers dialog opened by a real click on the follower-count trigger.
    await openProfileList(ig, 'followers');
    const primaryA = await waitForBadges(ig, '#primary-list', ['alice', 'bob', 'carol'], 'followers A');
    assert.deepEqual(
      primaryA.map((row) => row.username),
      ['alice', 'bob', 'carol', 'dave', 'erin', 'zoe']
    );
    // The "Suggested for you" block is rendered before the real list and would
    // be selected by a naive scan; it must stay unbadged even though carol is
    // in the imported snapshot.
    const suggested = await readRowBadges(ig, '#suggested-list');
    assert.deepEqual(
      suggested.map((row) => row.username),
      ['carol', 'zoe']
    );
    assert.deepEqual(badgeSummary(suggested), []);
    assert.equal(await ig.locator('#profile-main [data-ift-badge]').count(), 0);
    assert.equal(await ig.locator('#profile-header [data-ift-badge]').count(), 0);
    assert.equal(await ig.locator('#feed [data-ift-badge]').count(), 0);

    const badgeStyle = await ig.evaluate(() => {
      const badge = document.querySelector('#primary-list [data-ift-badge="insta-follow-tag"]');
      const style = window.getComputedStyle(badge);
      return {
        borderRadius: style.borderRadius,
        backgroundColor: style.backgroundColor,
        color: style.color,
        fontFamily: style.fontFamily,
        textTransform: style.textTransform,
        display: style.display,
        borderTopLeftRadius: style.borderTopLeftRadius
      };
    });
    assert.equal(badgeStyle.borderRadius, '0px');
    assert.equal(badgeStyle.borderTopLeftRadius, '0px');
    assert.equal(badgeStyle.backgroundColor, 'rgb(212, 212, 212)');
    assert.equal(badgeStyle.color, 'rgb(64, 64, 64)');
    assert.equal(badgeStyle.display, 'inline-block');
    assert.equal(badgeStyle.textTransform, 'uppercase');

    // Newly rendered rows receive badges without reopening the list.
    await ig.click('#load-more');
    await waitForBadges(ig, '#primary-list', ['alice', 'bob', 'carol', 'frank'], 'followers after Load more');
    assert.deepEqual(badgeSummary(await readRowBadges(ig, '#suggested-list')), []);
    assert.equal(await ig.locator('#primary-list .row[data-username="frank"] [data-ift-badge]').count(), 1);

    // Closing the dialog clears every badge immediately.
    await ig.click('#close-list');
    await waitForAllBadgeCount(ig, 0, 'followers dialog closed');
    assert.equal(await ig.locator('#followers-dialog').count(), 0);

    // Following dialog uses the same detection and lookup rules.
    await openProfileList(ig, 'following');
    await waitForBadges(ig, '#primary-list', ['bob', 'frank'], 'following A');
    assert.equal(await ig.locator('#profile-main [data-ift-badge]').count(), 0);
    await ig.click('#close-list');
    await waitForAllBadgeCount(ig, 0, 'following dialog closed');

    // A non-list dialog appended on top of an open Followers list must hide
    // badges without the list leaving the DOM; closing the overlay restores them.
    await openProfileList(ig, 'followers');
    await waitForBadges(ig, '#primary-list', ['alice', 'bob', 'carol'], 'followers reopened A');
    await ig.evaluate(() => document.getElementById('open-settings').click());
    await ig.waitForSelector('#settings-dialog');
    await waitForAllBadgeCount(ig, 0, 'settings overlay covering list');
    assert.equal(await ig.locator('#followers-dialog').count(), 1, 'list remained mounted under overlay');
    await ig.evaluate(() => document.getElementById('close-settings').click());
    await ig.waitForSelector('#settings-dialog', { state: 'detached' });
    await waitForBadges(ig, '#primary-list', ['alice', 'bob', 'carol'], 'badges restored after overlay');
    await ig.click('#close-list');
    await waitForAllBadgeCount(ig, 0, 'list closed after overlay test');
  });

  await t.test('dedicated list routes badge rows while Explore and other pages stay clean', async () => {
    await ig.goto(`${INSTAGRAM_ORIGIN}/someone/followers/`, { waitUntil: 'load' });
    await waitForBadges(ig, '#route-list', ['alice', 'bob', 'carol', 'frank'], 'route followers A');
    assert.equal(await ig.locator('#route-main [data-ift-badge]').count(), 4);

    await ig.goto(`${INSTAGRAM_ORIGIN}/explore/`, { waitUntil: 'load' });
    await ig.waitForSelector('#explore-main');
    await expectNoBadgesStable(ig, 'Explore page with links and a Followers button', 500);

    // Return to the profile with a Followers list open for the next subtests.
    await ig.goto(`${INSTAGRAM_ORIGIN}${PROFILE_PATH}`, { waitUntil: 'load' });
    await ig.waitForSelector('#followers-trigger');
    await openProfileList(ig, 'followers');
    await waitForBadges(ig, '#primary-list', ['alice', 'bob', 'carol'], 'followers A before failed import');
  });

  await t.test('a failed import reports the error, preserves snapshot A and keeps badges', async () => {
    await chooseFile(importer, {
      name: 'broken-synthetic-export.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from('this is not a zip archive')
    });

    const failed = await waitForImporter(
      importer,
      (view) => view.errorHidden === false,
      'error after malformed ZIP'
    );
    assert.equal(failed.successHidden, true);
    assert.equal(failed.progressHidden, true);
    assert.equal(failed.errorMessage, 'The file is not a valid or complete ZIP archive.');
    assert.equal(failed.errorDetail, 'Your previously imported snapshot, if any, was not changed.');
    assert.equal(failed.chooseDisabled, false);
    assert.equal(failed.dropzoneState, 'idle');
    assert.equal(failed.cancelDisabled, true);

    const view = await waitForPopup(
      popup,
      (candidate) =>
        candidate.snapshotState === 'Snapshot ready' &&
        candidate.dataCount === '4' &&
        candidate.dataLastImport.startsWith('Failed ·') &&
        candidate.importDisabled === false,
      'failed import status'
    );
    assert.ok(
      view.snapshotDetail.includes('The most recent import attempt failed; the previous snapshot was kept.')
    );

    const database = await inspectDatabase(popup);
    assert.deepEqual(database.followers, ['alice', 'bob', 'carol', 'frank']);
    assert.deepEqual(database.metaKeys, ['dataset', 'lastImport']);
    assert.equal(database.meta.dataset.generation, 1);
    assert.equal(database.meta.dataset.count, 4);
    assert.equal(database.meta.lastImport.status, 'failed');
    assert.equal(database.meta.lastImport.errorCode, 'INVALID_ZIP');
    assert.equal(database.meta.activeImport, undefined);

    await waitForBadges(ig, '#primary-list', ['alice', 'bob', 'carol'], 'badges A after failed import');
    assert.equal(await ig.locator('#followers-dialog').count(), 1);
  });

  await t.test('a successful re-import replaces the snapshot atomically and refreshes open badges', async () => {
    const zipC = zipPayload(
      'synthetic-export-c.zip',
      {
        'followers_1.json': followersJson(['dave', 'erin'])
      },
      [{ name: 'following.json', data: '{"relationships_following":[]}', method: 8 }]
    );
    await chooseFile(importer, zipC);

    const success = await waitForImporter(
      importer,
      (view) => view.successHidden === false,
      'success after import C'
    );
    assert.equal(success.errorHidden, true);
    assert.equal(success.successSummary, 'Saved 2 followers locally from 1 follower file.');
    assert.equal(success.reportFiles, '1');
    assert.equal(success.reportRecords, '2');
    assert.equal(success.reportImported, '2');
    assert.equal(success.reportDuplicates, '0');
    assert.equal(success.reportInvalid, '0');

    const view = await waitForPopup(
      popup,
      (candidate) =>
        candidate.snapshotState === 'Snapshot ready' &&
        candidate.dataCount === '2' &&
        candidate.dataLastImport.startsWith('Completed ·') &&
        candidate.importDisabled === false,
      'snapshot C committed'
    );
    assert.ok(view.snapshotDetail.includes('2 followers stored locally.'));
    assert.equal(view.snapshotDetail.includes('previous snapshot was kept'), false);

    const database = await inspectDatabase(popup);
    assert.deepEqual(database.followers, ['dave', 'erin']);
    assert.deepEqual(database.metaKeys, ['dataset', 'lastImport']);
    assert.equal(database.meta.dataset.generation, 2);
    assert.equal(database.meta.dataset.count, 2);
    assert.deepEqual(database.meta.dataset.report, {
      filesProcessed: 1,
      recordsRead: 2,
      imported: 2,
      duplicates: 0,
      invalidSkipped: 0
    });
    assert.equal(database.meta.lastImport.status, 'success');

    // The open Followers dialog was not reloaded: the background's data-change
    // signal invalidates cached lookups and the rows update in place.
    await waitForBadges(ig, '#primary-list', ['dave', 'erin'], 'followers automatically updated to C');
    assert.equal(await ig.locator('#followers-dialog').count(), 1);
    assert.deepEqual(badgeSummary(await readRowBadges(ig, '#suggested-list')), []);
    await waitForAllBadgeCount(ig, 2, 'only two badges after snapshot C');

    await importer.close();
    importer = null;
  });

  await t.test('closing an importer tab interrupts the import, preserves snapshot C and clears its lease', async () => {
    const activeImporter = await openImporterFromPopup(context, popup);
    await installArrayBufferHold(activeImporter);
    const zipWouldReplace = zipPayload(
      'synthetic-export-interrupt.zip',
      { 'followers_1.json': followersJson(['alice', 'zoe']) }
    );
    await chooseFile(activeImporter, zipWouldReplace);

    const reading = await waitForImporter(
      activeImporter,
      (view) => view.progressHidden === false && view.progressPhase === 'Reading the ZIP file…',
      'held read before tab close'
    );
    assert.equal(reading.successHidden, true);
    assert.equal(reading.errorHidden, true);
    assert.equal(reading.cancelDisabled, false);

    const activeView = await waitForPopup(
      popup,
      (view) =>
        view.snapshotState === 'Import in progress' &&
        view.importDisabled === true &&
        view.importLabel === 'Import in progress' &&
        view.snapshotDetail.includes('(reading the ZIP)') &&
        view.dataCount === '2',
      'in-progress state before closing importer tab'
    );
    assert.ok(activeView.snapshotDetail.includes('A new snapshot is being imported'));
    const activeDatabase = await inspectDatabase(popup);
    assert.deepEqual(activeDatabase.followers, ['dave', 'erin']);
    assert.deepEqual(activeDatabase.metaKeys, ['activeImport', 'dataset', 'lastImport']);
    assert.equal(typeof activeDatabase.meta.activeImport.id, 'string');
    assert.equal(activeDatabase.meta.dataset.generation, 2);
    await waitForBadges(ig, '#primary-list', ['dave', 'erin'], 'lookups still see snapshot C during import');

    await activeImporter.close();

    const interruptedView = await waitForPopup(
      popup,
      (view) =>
        view.snapshotState === 'Snapshot ready' &&
        view.dataCount === '2' &&
        view.dataLastImport.startsWith('Interrupted ·') &&
        view.importLabel === 'Import another export' &&
        view.importDisabled === false,
      'interrupted state after closing importer tab'
    );
    assert.ok(
      interruptedView.snapshotDetail.includes('The most recent import was interrupted; the previous snapshot was kept.')
    );

    const database = await inspectDatabase(popup);
    assert.deepEqual(database.followers, ['dave', 'erin']);
    assert.deepEqual(database.metaKeys, ['dataset', 'lastImport']);
    assert.equal(database.meta.dataset.generation, 2);
    assert.equal(database.meta.dataset.count, 2);
    assert.equal(database.meta.lastImport.status, 'interrupted');
    assert.equal(database.meta.lastImport.errorCode, 'IMPORT_INTERRUPTED');
    assert.equal(database.meta.activeImport, undefined);
    await waitForBadges(ig, '#primary-list', ['dave', 'erin'], 'badges C after interrupted import');
  });

  await t.test('cancelling a running import reports interruption and preserves snapshot C', async () => {
    const activeImporter = await openImporterFromPopup(context, popup);
    await installArrayBufferHold(activeImporter);
    await chooseFile(
      activeImporter,
      zipPayload('synthetic-export-cancel.zip', {
        'followers_1.json': followersJson(['alice', 'bob', 'carol', 'frank'])
      })
    );

    await waitForImporter(
      activeImporter,
      (view) => view.progressHidden === false && view.progressPhase === 'Reading the ZIP file…',
      'held read before cancel'
    );
    await waitForPopup(
      popup,
      (view) => view.snapshotState === 'Import in progress' && view.snapshotDetail.includes('(reading the ZIP)'),
      'in-progress state before cancel'
    );

    await activeImporter.click('#cancel-import');
    const cancelling = await readImporter(activeImporter);
    assert.equal(cancelling.progressPhase, 'Cancelling import…');
    assert.equal(cancelling.cancelDisabled, true);

    await releaseHeldRead(activeImporter);
    const failed = await waitForImporter(
      activeImporter,
      (view) => view.errorHidden === false,
      'error after cancelled import'
    );
    assert.equal(failed.successHidden, true);
    assert.equal(
      failed.errorMessage,
      'The import was interrupted before it finished. Your previous snapshot was preserved.'
    );
    assert.equal(failed.errorDetail, 'Your previously imported snapshot, if any, was not changed.');
    assert.equal(failed.chooseDisabled, false);

    const view = await waitForPopup(
      popup,
      (candidate) =>
        candidate.snapshotState === 'Snapshot ready' &&
        candidate.dataCount === '2' &&
        candidate.dataLastImport.startsWith('Interrupted ·') &&
        candidate.importDisabled === false,
      'status after cancelled import'
    );
    assert.ok(
      view.snapshotDetail.includes('The most recent import was interrupted; the previous snapshot was kept.')
    );

    const database = await inspectDatabase(popup);
    assert.deepEqual(database.followers, ['dave', 'erin']);
    assert.deepEqual(database.metaKeys, ['dataset', 'lastImport']);
    assert.equal(database.meta.dataset.generation, 2);
    assert.equal(database.meta.lastImport.status, 'interrupted');
    assert.equal(database.meta.activeImport, undefined);
    await waitForBadges(ig, '#primary-list', ['dave', 'erin'], 'badges C after cancel');

    await activeImporter.close();
  });

  await t.test('Delete All Local Data during an import aborts it and atomically clears everything', async () => {
    const activeImporter = await openImporterFromPopup(context, popup);
    await installArrayBufferHold(activeImporter);
    await chooseFile(
      activeImporter,
      zipPayload('synthetic-export-cleared.zip', {
        'followers_1.json': followersJson(['alice', 'zoe', 'frank'])
      })
    );

    await waitForImporter(
      activeImporter,
      (view) => view.progressHidden === false && view.progressPhase === 'Reading the ZIP file…',
      'held read before clearing data'
    );
    await waitForPopup(
      popup,
      (view) =>
        view.snapshotState === 'Import in progress' &&
        view.dataCount === '2' &&
        view.snapshotDetail.includes('(reading the ZIP)'),
      'in-progress state before clearing data'
    );
    const beforeClear = await inspectDatabase(popup);
    assert.deepEqual(beforeClear.followers, ['dave', 'erin']);
    assert.deepEqual(beforeClear.metaKeys, ['activeImport', 'dataset', 'lastImport']);

    // Open the inline confirmation, verify focus and copy, cancel with the
    // keyboard, then reopen and confirm.
    await popup.click('#delete-data-button');
    await popup.waitForSelector('#delete-confirm', { state: 'visible' });
    const opened = await readPopup(popup);
    assert.equal(opened.confirmExpanded, 'true');
    assert.equal(opened.activeElementId, 'cancel-delete-button');
    assert.match(
      opened.deleteConfirmText,
      /permanently deletes all follower records, the import report, and import history/
    );
    assert.match(opened.deleteConfirmText, /An import in progress will be cancelled\. This cannot be undone\./);

    await popup.keyboard.press('Escape');
    await popup.waitForSelector('#delete-confirm', { state: 'hidden' });
    const cancelled = await readPopup(popup);
    assert.equal(cancelled.confirmExpanded, 'false');
    assert.equal(cancelled.confirmHidden, true);
    assert.equal(cancelled.activeElementId, 'delete-data-button');

    await popup.click('#delete-data-button');
    await popup.waitForSelector('#delete-confirm', { state: 'visible' });
    await popup.click('#confirm-delete-button');

    const cleared = await waitForPopup(
      popup,
      (view) =>
        view.snapshotState === 'No snapshot stored' &&
        view.dataCount === '0' &&
        view.dataDate === 'Never' &&
        view.dataLastImport === 'No imports yet' &&
        view.confirmHidden === true &&
        view.confirmExpanded === 'false' &&
        view.importLabel === 'Import Instagram export' &&
        view.importDisabled === false,
      'empty state after clearing data during import'
    );
    assert.ok(cleared.snapshotDetail.includes('Import your Instagram export to label followers'));

    const database = await inspectDatabase(popup);
    assert.deepEqual(database.followers, []);
    assert.deepEqual(database.metaKeys, []);
    assert.deepEqual(database.meta, {});
    assert.equal(database.stores.includes('followers'), true);
    assert.equal(database.stores.includes('meta'), true);

    // DATA_CHANGED reaches the open Instagram tab and removes stale badges in place.
    await waitForAllBadgeCount(ig, 0, 'badges removed after clearing data');
    assert.equal(await ig.locator('#followers-dialog').count(), 1, 'list stays mounted; only badges disappear');

    // The importer still holds its unread file. Releasing it must surface the
    // abort message and must not resurrect any records or leases.
    await releaseHeldRead(activeImporter);
    const aborted = await waitForImporter(
      activeImporter,
      (view) => view.errorHidden === false,
      'error after data cleared during import'
    );
    assert.equal(aborted.successHidden, true);
    assert.equal(
      aborted.errorMessage,
      'The import was cancelled because all local data was deleted in the extension popup.'
    );
    assert.equal(
      aborted.errorDetail,
      'All local data was deleted in the popup, so this import was cancelled. Your Instagram export file was not changed.'
    );
    assert.equal(aborted.chooseDisabled, false);

    const afterAbort = await inspectDatabase(popup);
    assert.deepEqual(afterAbort.followers, []);
    assert.deepEqual(afterAbort.metaKeys, []);

    const stillEmpty = await waitForPopup(
      popup,
      (view) =>
        view.snapshotState === 'No snapshot stored' &&
        view.dataCount === '0' &&
        view.dataDate === 'Never' &&
        view.dataLastImport === 'No imports yet',
      'popup remains empty after aborted importer disconnects'
    );
    assert.equal(stillEmpty.importDisabled, false);
    await waitForAllBadgeCount(ig, 0, 'badges stay removed');

    await activeImporter.close();
  });

  await t.test('browser session only contacted the synthetic Instagram host', async () => {
    const httpUrls = requestedUrls.filter((url) => /^https?:\/\//i.test(url));
    const external = httpUrls.filter((url) => new URL(url).hostname !== 'www.instagram.com');
    assert.deepEqual(external, [], `unexpected external requests: ${external.join(', ')}`);
    assert.ok(
      httpUrls.some((url) => url === `${INSTAGRAM_ORIGIN}${PROFILE_PATH}`),
      'expected synthetic profile navigation'
    );
    assert.ok(
      httpUrls.some((url) => url.startsWith(`${INSTAGRAM_ORIGIN}/someone/followers/`)),
      'expected synthetic list route navigation'
    );
    assert.ok(
      httpUrls.some((url) => url.startsWith(`${INSTAGRAM_ORIGIN}/explore/`)),
      'expected synthetic Explore navigation'
    );
  });
});
