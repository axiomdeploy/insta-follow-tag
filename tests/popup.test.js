import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { initPopup, describeStatus } from '../src/popup/popup-ui.js';
import { USER_FACING_ERRORS } from '../src/utils/constants.js';

const POPUP_HTML = fs.readFileSync(
  fileURLToPath(new URL('../src/popup/popup.html', import.meta.url)),
  'utf8'
);
const IMPORTER_HTML = fs.readFileSync(
  fileURLToPath(new URL('../src/importer/import.html', import.meta.url)),
  'utf8'
);

const EXT_ID = 'ext-id';
const AT = '2026-12-25T10:00:00.000Z';
const AT_LATER = '2026-12-25T11:30:00.000Z';

const REPORT = Object.freeze({
  filesProcessed: 2,
  recordsRead: 1300,
  imported: 1234,
  duplicates: 50,
  invalidSkipped: 16
});

const EMPTY_STATUS = Object.freeze({
  dataset: null,
  lastImport: null,
  activeImport: null,
  corrupt: false,
  hasLocalData: false
});

function readyStatus(overrides = {}) {
  return {
    dataset: { count: 1234, importedAt: AT, generation: 1, report: REPORT },
    lastImport: { status: 'success', at: AT, report: REPORT },
    activeImport: null,
    corrupt: false,
    hasLocalData: true,
    ...overrides
  };
}

async function waitFor(predicate, label = 'condition', timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createHarness(t, options = {}) {
  const dom = new JSDOM(POPUP_HTML, {
    url: 'https://extension.test/src/popup/popup.html',
    runScripts: 'outside-only'
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const document = window.document;

  const state = {
    status: options.status ?? EMPTY_STATUS,
    statusResponse: options.statusResponse ?? null,
    clearResponse: options.clearResponse ?? { ok: true },
    clearImpl: options.clearImpl ?? null,
    statusImpl: options.statusImpl ?? null,
    createImpl: options.createImpl ?? null,
    throwOnStatus: options.throwOnStatus ?? false,
    throwOnClear: options.throwOnClear ?? false
  };
  const sent = [];
  const createdTabs = [];
  const listeners = [];

  const chromeApi = {
    runtime: {
      id: EXT_ID,
      getURL: (path) => `chrome-extension://${EXT_ID}/${path}`,
      sendMessage: async (message) => {
        sent.push(message);
        if (message.type === 'GET_STATUS') {
          if (state.statusImpl) return state.statusImpl(message);
          if (state.throwOnStatus) throw new Error('boom');
          if (state.statusResponse) return state.statusResponse;
          return { ok: true, status: state.status };
        }
        if (message.type === 'CLEAR_ALL_DATA') {
          if (state.clearImpl) return state.clearImpl(message);
          if (state.throwOnClear) throw new Error('boom');
          return state.clearResponse;
        }
        return { ok: false, error: 'INVALID_REQUEST' };
      },
      onMessage: { addListener: (listener) => listeners.push(listener) }
    },
    tabs: {
      create: async (createOptions) => {
        createdTabs.push(createOptions);
        if (state.createImpl) return state.createImpl(createOptions);
        return { id: 1 };
      }
    }
  };

  const ui = initPopup(document, chromeApi);
  const el = (id) => document.getElementById(id);
  return {
    dom,
    window,
    document,
    el,
    ui,
    state,
    sent,
    createdTabs,
    listeners,
    statusCalls: () => sent.filter((m) => m.type === 'GET_STATUS').length,
    clearCalls: () => sent.filter((m) => m.type === 'CLEAR_ALL_DATA').length
  };
}

test('required privacy and freshness copy appears verbatim in popup and importer pages', () => {
  const privacy =
    'Your follower data is processed and stored locally on this device. This extension does not upload your data to external servers.';
  const freshness =
    'Follower information reflects your last imported Instagram data export and may be outdated.';
  for (const html of [POPUP_HTML, IMPORTER_HTML]) {
    const dom = new JSDOM(html);
    const text = dom.window.document.body.textContent.replace(/\s+/g, ' ').trim();
    assert.ok(text.includes(privacy), 'privacy copy missing');
    assert.ok(text.includes(freshness), 'freshness copy missing');
    dom.window.close();
  }
});

test('empty state shows zero counts, Never dates and an enabled import action', async (t) => {
  const h = createHarness(t);
  await h.ui.ready;
  assert.equal(h.el('status-loading').hidden, true);
  assert.equal(h.el('status-content').hidden, false);
  assert.equal(h.el('status-error').hidden, true);
  assert.equal(h.el('snapshot-state').textContent, 'No snapshot stored');
  assert.match(h.el('snapshot-detail').textContent, /Import your Instagram export/);
  assert.equal(h.el('data-count').textContent, '0');
  assert.equal(h.el('data-date').textContent, 'Never');
  assert.equal(h.el('data-last-import').textContent, 'No imports yet');
  assert.equal(h.el('import-button').disabled, false);
  assert.equal(h.el('import-button').textContent, 'Import Instagram export');
  assert.equal(h.el('delete-data-button').disabled, false);
  assert.equal(h.el('delete-confirm').hidden, true);
  assert.equal(h.el('delete-data-button').getAttribute('aria-expanded'), 'false');
});

test('snapshot ready state shows stored count, import date and last result', async (t) => {
  const h = createHarness(t, { status: readyStatus() });
  await h.ui.ready;
  assert.equal(h.el('snapshot-state').textContent, 'Snapshot ready');
  assert.match(h.el('snapshot-detail').textContent, /1,234 followers stored locally/);
  assert.match(h.el('snapshot-detail').textContent, /only inside Followers and Following lists/);
  assert.equal(h.el('data-count').textContent, '1,234');
  assert.notEqual(h.el('data-date').textContent, 'Never');
  assert.match(h.el('data-date').textContent, /2026/);
  assert.match(h.el('data-last-import').textContent, /^Completed · /);
  assert.equal(h.el('import-button').textContent, 'Import another export');
  assert.equal(h.el('import-button').disabled, false);
});

test('snapshot ready state mentions a later failed or interrupted import attempt', async (t) => {
  const failed = createHarness(t, {
    status: readyStatus({
      lastImport: { status: 'failed', at: AT_LATER, errorCode: 'INVALID_ZIP' }
    })
  });
  await failed.ui.ready;
  assert.equal(failed.el('snapshot-state').textContent, 'Snapshot ready');
  assert.match(failed.el('snapshot-detail').textContent, /most recent import attempt failed; the previous snapshot was kept/);
  assert.equal(failed.el('data-count').textContent, '1,234');
  assert.match(failed.el('data-last-import').textContent, /^Failed · /);

  const interrupted = createHarness(t, {
    status: readyStatus({
      lastImport: { status: 'interrupted', at: AT_LATER, errorCode: 'IMPORT_INTERRUPTED' }
    })
  });
  await interrupted.ui.ready;
  assert.match(interrupted.el('snapshot-detail').textContent, /most recent import was interrupted; the previous snapshot was kept/);
  assert.match(interrupted.el('data-last-import').textContent, /^Interrupted · /);
});

test('empty snapshot, failed import and interrupted import states are distinct', async (t) => {
  const empty = createHarness(t, {
    status: readyStatus({
      dataset: { count: 0, importedAt: AT, generation: 1, report: { ...REPORT, imported: 0 } },
      lastImport: { status: 'success', at: AT, report: { ...REPORT, imported: 0 } }
    })
  });
  await empty.ui.ready;
  assert.equal(empty.el('snapshot-state').textContent, 'Snapshot is empty');
  assert.match(empty.el('snapshot-detail').textContent, /contained no valid follower records/);
  assert.equal(empty.el('data-count').textContent, '0');
  assert.notEqual(empty.el('data-date').textContent, 'Never');

  const failed = createHarness(t, {
    status: {
      dataset: null,
      lastImport: { status: 'failed', at: AT_LATER, errorCode: 'MALFORMED_JSON' },
      activeImport: null,
      corrupt: false,
      hasLocalData: true
    }
  });
  await failed.ui.ready;
  assert.equal(failed.el('snapshot-state').textContent, 'Last import failed');
  assert.ok(failed.el('snapshot-detail').textContent.includes(USER_FACING_ERRORS.MALFORMED_JSON));
  assert.match(failed.el('snapshot-detail').textContent, /No snapshot is stored\./);
  assert.equal(failed.el('data-count').textContent, '0');
  assert.equal(failed.el('data-date').textContent, 'Never');
  assert.match(failed.el('data-last-import').textContent, /^Failed · /);

  const interrupted = createHarness(t, {
    status: {
      dataset: null,
      lastImport: { status: 'interrupted', at: AT_LATER, errorCode: 'IMPORT_INTERRUPTED' },
      activeImport: null,
      corrupt: false,
      hasLocalData: true
    }
  });
  await interrupted.ui.ready;
  assert.equal(interrupted.el('snapshot-state').textContent, 'Last import was interrupted');
  assert.match(interrupted.el('snapshot-detail').textContent, /did not finish, so no snapshot is stored/);
  assert.match(interrupted.el('data-last-import').textContent, /^Interrupted · /);
});

test('an active import disables the import action and shows its phase', async (t) => {
  const h = createHarness(t, {
    status: readyStatus({ activeImport: { startedAt: AT_LATER, phase: 'parsing' } })
  });
  await h.ui.ready;
  assert.equal(h.el('snapshot-state').textContent, 'Import in progress');
  assert.match(h.el('snapshot-detail').textContent, /reading follower records/);
  assert.equal(h.el('import-button').disabled, true);
  assert.equal(h.el('import-button').textContent, 'Import in progress');
  assert.match(h.el('import-note').textContent, /Finish or close the open importer tab/);
  assert.equal(h.el('data-count').textContent, '1,234');
  assert.equal(h.el('delete-data-button').disabled, false);

  const unknownPhase = describeStatus(
    readyStatus({ activeImport: { startedAt: AT_LATER, phase: 'something-new' } })
  );
  assert.match(unknownPhase.detail, /in progress/);
});

test('corrupt metadata shows a warning and unverified counts', async (t) => {
  const h = createHarness(t, {
    status: {
      dataset: { count: 3, importedAt: null, generation: 0, report: null },
      lastImport: null,
      activeImport: null,
      corrupt: true,
      hasLocalData: true
    }
  });
  await h.ui.ready;
  assert.equal(h.el('snapshot-state').textContent, 'Local snapshot needs attention');
  assert.equal(h.el('snapshot-detail').textContent, USER_FACING_ERRORS.DATABASE_CORRUPT);
  assert.equal(h.el('data-count').textContent, '3 (unverified)');
  assert.equal(h.el('data-date').textContent, 'Unavailable');
  assert.equal(h.el('import-button').disabled, false);

  const noDataset = describeStatus({
    dataset: null,
    lastImport: null,
    activeImport: null,
    corrupt: true,
    hasLocalData: true
  });
  assert.equal(noDataset.countText, 'Unavailable');
  assert.equal(noDataset.dateText, 'Unavailable');
});

test('status errors show a retry action and recover on retry', async (t) => {
  const h = createHarness(t, {
    statusResponse: { ok: false, error: 'STORAGE_UNAVAILABLE' }
  });
  await h.ui.ready;
  assert.equal(h.el('status-error').hidden, false);
  assert.equal(h.el('status-content').hidden, true);
  assert.equal(h.el('status-error-message').textContent, USER_FACING_ERRORS.STORAGE_UNAVAILABLE);
  assert.equal(h.el('data-count').textContent, 'Unavailable');
  assert.equal(h.el('data-date').textContent, 'Unavailable');
  assert.equal(h.el('data-last-import').textContent, 'Unavailable');
  assert.equal(h.el('import-button').disabled, false);
  assert.equal(h.el('delete-data-button').disabled, false);

  h.state.statusResponse = null;
  h.state.status = readyStatus();
  h.el('retry-status-button').click();
  await waitFor(() => h.el('status-content').hidden === false, 'retry result');
  assert.equal(h.el('snapshot-state').textContent, 'Snapshot ready');
  assert.equal(h.el('status-error').hidden, true);
});

test('thrown status requests and malformed status payloads are handled safely', async (t) => {
  const thrown = createHarness(t, { throwOnStatus: true });
  await thrown.ui.ready;
  assert.equal(thrown.el('status-error').hidden, false);
  assert.equal(thrown.el('status-error-message').textContent, USER_FACING_ERRORS.STORAGE_ERROR);

  const malformed = createHarness(t, {
    statusResponse: { ok: true, status: { dataset: 'nope', corrupt: false } }
  });
  await malformed.ui.ready;
  assert.equal(malformed.el('status-error').hidden, false);
  assert.equal(malformed.el('status-error-message').textContent, USER_FACING_ERRORS.STORAGE_ERROR);
});

test('import button opens the dedicated importer tab once while opening', async (t) => {
  let releaseCreate;
  const gate = new Promise((resolve) => {
    releaseCreate = resolve;
  });
  const h = createHarness(t, {
    createImpl: async () => {
      await gate;
      return { id: 5 };
    }
  });
  await h.ui.ready;
  h.el('import-button').click();
  assert.equal(h.el('import-button').disabled, true);
  h.el('import-button').click();
  assert.equal(h.createdTabs.length, 1);
  assert.deepEqual(h.createdTabs[0], {
    url: `chrome-extension://${EXT_ID}/src/importer/import.html`
  });
  releaseCreate();
  await waitFor(() => h.el('import-button').disabled === false, 'button re-enabled');
  assert.equal(h.el('action-error').hidden, true);
});

test('a failed importer tab creation shows an error and re-enables the button', async (t) => {
  const h = createHarness(t, {
    createImpl: async () => {
      throw new Error('cannot open tab');
    }
  });
  await h.ui.ready;
  h.el('import-button').click();
  await waitFor(() => h.el('action-error').hidden === false, 'action error');
  assert.equal(h.el('action-error').textContent, USER_FACING_ERRORS.UNKNOWN_ERROR);
  assert.equal(h.el('import-button').disabled, false);
});

test('delete confirmation opens accessibly, cancels with Escape and restores focus', async (t) => {
  const h = createHarness(t, { status: readyStatus() });
  await h.ui.ready;
  const deleteButton = h.el('delete-data-button');
  const confirm = h.el('delete-confirm');

  deleteButton.click();
  assert.equal(confirm.hidden, false);
  assert.equal(deleteButton.getAttribute('aria-expanded'), 'true');
  assert.equal(h.document.activeElement, h.el('cancel-delete-button'));
  assert.equal(h.clearCalls(), 0);
  const confirmText = h.el('delete-confirm-text').textContent.replace(/\s+/g, ' ');
  assert.match(confirmText, /permanently deletes all follower records/);
  assert.match(confirmText, /import report, and import history/);
  assert.match(confirmText, /does not delete your Instagram export file or any data on Instagram/);
  assert.match(confirmText, /import in progress will be cancelled/);
  assert.match(confirmText, /cannot be undone/);

  h.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(confirm.hidden, true);
  assert.equal(deleteButton.getAttribute('aria-expanded'), 'false');
  assert.equal(h.document.activeElement, deleteButton);

  deleteButton.click();
  h.el('cancel-delete-button').click();
  assert.equal(confirm.hidden, true);
  assert.equal(h.document.activeElement, deleteButton);

  deleteButton.click();
  deleteButton.click();
  assert.equal(confirm.hidden, true);
  assert.equal(h.clearCalls(), 0);
});

test('confirming deletion sends CLEAR_ALL_DATA, refreshes and returns to the empty state', async (t) => {
  let releaseClear;
  const gate = new Promise((resolve) => {
    releaseClear = resolve;
  });
  const h = createHarness(t, {
    status: readyStatus(),
    clearImpl: async () => {
      await gate;
      h.state.status = EMPTY_STATUS;
      return { ok: true };
    }
  });
  await h.ui.ready;
  h.el('delete-data-button').click();
  h.el('confirm-delete-button').click();

  assert.deepEqual(h.sent.at(-1), { type: 'CLEAR_ALL_DATA', confirm: true });
  assert.equal(h.el('confirm-delete-button').disabled, true);
  assert.equal(h.el('cancel-delete-button').disabled, true);
  assert.equal(h.el('delete-data-button').disabled, true);
  assert.equal(h.el('confirm-delete-button').textContent, 'Deleting…');

  // Escape is ignored while deletion is in flight.
  h.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(h.el('delete-confirm').hidden, false);

  releaseClear();
  await waitFor(() => h.el('snapshot-state').textContent === 'No snapshot stored', 'empty state');
  assert.equal(h.el('delete-confirm').hidden, true);
  assert.equal(h.el('delete-data-button').getAttribute('aria-expanded'), 'false');
  assert.equal(h.el('delete-data-button').disabled, false);
  assert.equal(h.el('confirm-delete-button').textContent, 'Delete All Local Data');
  assert.equal(h.el('data-count').textContent, '0');
  assert.equal(h.el('data-date').textContent, 'Never');
  assert.equal(h.el('data-last-import').textContent, 'No imports yet');
  assert.equal(h.document.activeElement, h.el('import-button'));
  assert.equal(h.clearCalls(), 1);
});

test('a failed deletion keeps the confirmation open and shows a safe error', async (t) => {
  const h = createHarness(t, {
    status: readyStatus(),
    clearResponse: { ok: false, error: 'STORAGE_ERROR' }
  });
  await h.ui.ready;
  h.el('delete-data-button').click();
  h.el('confirm-delete-button').click();
  await waitFor(() => h.el('delete-error').hidden === false, 'delete error');
  assert.equal(h.el('delete-error').textContent, USER_FACING_ERRORS.STORAGE_ERROR);
  assert.equal(h.el('delete-confirm').hidden, false);
  assert.equal(h.el('confirm-delete-button').disabled, false);
  assert.equal(h.el('cancel-delete-button').disabled, false);
  assert.equal(h.el('delete-data-button').disabled, false);
  assert.equal(h.el('confirm-delete-button').textContent, 'Delete All Local Data');
  assert.equal(h.document.activeElement, h.el('confirm-delete-button'));
  assert.equal(h.el('data-count').textContent, '1,234');

  // A thrown request is mapped to a fixed message as well.
  h.state.clearResponse = null;
  h.state.throwOnClear = true;
  h.el('confirm-delete-button').click();
  await waitFor(() => h.el('delete-error').textContent === USER_FACING_ERRORS.STORAGE_ERROR, 'thrown error');
  assert.equal(h.el('delete-confirm').hidden, false);
});

test('STATUS_CHANGED runtime messages refresh the popup from a trusted sender only', async (t) => {
  const h = createHarness(t, { status: EMPTY_STATUS });
  await h.ui.ready;
  assert.equal(h.listeners.length, 1);

  h.state.status = readyStatus();
  h.listeners[0]({ type: 'IFT_STATUS_CHANGED' }, { id: 'someone-else' });
  h.listeners[0]({ type: 'OTHER' }, { id: EXT_ID });
  h.listeners[0](null, { id: EXT_ID });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(h.el('snapshot-state').textContent, 'No snapshot stored');

  const result = h.listeners[0]({ type: 'IFT_STATUS_CHANGED' }, { id: EXT_ID });
  assert.equal(result, false);
  await waitFor(() => h.el('snapshot-state').textContent === 'Snapshot ready', 'refreshed state');
  assert.equal(h.el('data-count').textContent, '1,234');
});

test('a slow earlier status response cannot overwrite a newer one', async (t) => {
  const pending = [];
  const h = createHarness(t, {
    statusImpl: () =>
      new Promise((resolve) => {
        pending.push(resolve);
      })
  });
  // Initial load request is pending[0]; trigger a refresh before it resolves.
  await waitFor(() => pending.length === 1, 'initial request');
  const refresh = h.ui.refresh();
  await waitFor(() => pending.length === 2, 'refresh request');

  pending[1]({ ok: true, status: readyStatus() });
  await refresh;
  assert.equal(h.el('snapshot-state').textContent, 'Snapshot ready');

  pending[0]({ ok: true, status: EMPTY_STATUS });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.el('snapshot-state').textContent, 'Snapshot ready');
  assert.equal(h.el('data-count').textContent, '1,234');
});
