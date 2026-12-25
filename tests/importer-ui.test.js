import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { initImporterPage } from '../src/importer/import-ui.js';
import { validateFileSelection } from '../src/importer/zip-importer.js';
import { IMPORT_ERROR_CODES, USER_FACING_ERRORS } from '../src/utils/constants.js';
import { ImportError } from '../src/utils/errors.js';

const IMPORTER_HTML = fs.readFileSync(
  fileURLToPath(new URL('../src/importer/import.html', import.meta.url)),
  'utf8'
);

const ERR = IMPORT_ERROR_CODES;
const AT = '2026-12-25T10:00:00.000Z';

const REPORT = Object.freeze({
  filesProcessed: 2,
  recordsRead: 1300,
  imported: 1234,
  duplicates: 50,
  invalidSkipped: 16
});

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, label = 'condition', timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeFile(name = 'export.zip', options = {}) {
  return {
    name,
    type: options.type ?? 'application/zip',
    size: options.size ?? 256,
    async arrayBuffer() {
      if (options.readError) throw new Error('simulated read failure');
      return new Uint8Array([0x50, 0x4b, 0x05, 0x06]).buffer;
    }
  };
}

function createPagePort({ onMessage }) {
  const port = {
    name: 'ift-importer',
    posted: [],
    pageDisconnected: false,
    dropped: false,
    messageListeners: [],
    disconnectListeners: [],
    onMessage: { addListener: (fn) => port.messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => port.disconnectListeners.push(fn) },
    postMessage(message) {
      if (port.pageDisconnected || port.dropped) throw new Error('Port disconnected');
      const copy = JSON.parse(JSON.stringify(message));
      port.posted.push(copy);
      onMessage(copy, port);
    },
    disconnect() {
      port.pageDisconnected = true;
    },
    deliver(message) {
      if (port.pageDisconnected || port.dropped) return;
      for (const fn of [...port.messageListeners]) fn(message);
    },
    inject(message) {
      // Simulates an already-queued message arriving after odd timing.
      for (const fn of [...port.messageListeners]) fn(message);
    },
    dropFromBackground() {
      if (port.dropped) return;
      port.dropped = true;
      setTimeout(() => {
        for (const fn of [...port.disconnectListeners]) fn();
      }, 0);
    }
  };
  return port;
}

function emit(port, message) {
  setTimeout(() => port.deliver(message), 0);
}

function createFakeBackground(handlers = {}) {
  const bg = {
    ports: [],
    begins: [],
    progresses: [],
    commits: [],
    faileds: [],
    cancels: [],
    connect() {
      if (handlers.connect) return handlers.connect();
      const port = createPagePort({ onMessage: (message, p) => bg.handle(message, p) });
      bg.ports.push(port);
      return port;
    },
    handle(message, port) {
      switch (message.type) {
        case 'IMPORT_BEGIN':
          bg.begins.push(message);
          if (handlers.onBegin) handlers.onBegin(message, port, bg);
          else emit(port, { type: 'IMPORT_STARTED', importId: handlers.importId ?? 'import-1' });
          break;
        case 'IMPORT_PROGRESS':
          bg.progresses.push(message);
          handlers.onProgress?.(message, port, bg);
          break;
        case 'IMPORT_COMMIT':
          bg.commits.push(message);
          if (handlers.onCommit) handlers.onCommit(message, port, bg);
          else emit(port, { type: 'IMPORT_RESULT', ok: true, importedAt: AT, report: message.report });
          break;
        case 'IMPORT_FAILED':
          bg.faileds.push(message);
          if (handlers.onFailed) handlers.onFailed(message, port, bg);
          else emit(port, { type: 'IMPORT_RESULT', ok: false, error: message.errorCode });
          break;
        case 'IMPORT_CANCEL':
          bg.cancels.push(message);
          if (handlers.onCancel) handlers.onCancel(message, port, bg);
          else emit(port, { type: 'IMPORT_RESULT', ok: false, error: 'IMPORT_INTERRUPTED' });
          break;
        default:
          break;
      }
    },
    emit
  };
  return bg;
}

function createManualTimers() {
  const timers = [];
  return {
    timers,
    setTimeout(fn, ms) {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
    pending() {
      return timers.filter((timer) => !timer.cleared);
    },
    fireAll() {
      for (const timer of timers.filter((entry) => !entry.cleared)) {
        timer.cleared = true;
        timer.fn();
      }
    }
  };
}

function createHarness(t, options = {}) {
  const dom = new JSDOM(IMPORTER_HTML, {
    url: 'chrome-extension://test-extension/src/importer/import.html',
    runScripts: 'outside-only'
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const document = window.document;

  const bg = createFakeBackground(options.bg);
  const manualTimers = options.manualTimers ? createManualTimers() : null;
  const state = {
    parseCalls: [],
    validationCalls: [],
    closedTab: 0,
    pickerOpened: 0
  };
  const parseZip =
    options.parseZip ??
    (async (buffer, parseOptions) => {
      parseOptions.onPhase?.('validating');
      parseOptions.onPhase?.('parsing');
      return { usernames: ['alice', 'bob'], report: REPORT };
    });

  const ui = initImporterPage({
    document,
    window,
    connectPort: () => bg.connect(),
    parseZip: async (buffer, parseOptions) => {
      state.parseCalls.push(buffer);
      return parseZip(buffer, parseOptions);
    },
    JSZip: { loadAsync: async () => ({}) },
    validateFileSelection: (file) => {
      state.validationCalls.push(file);
      if (options.validateFileSelection) return options.validateFileSelection(file);
      return validateFileSelection(file);
    },
    closeTab: () => {
      state.closedTab += 1;
    },
    setTimeout: manualTimers ? manualTimers.setTimeout : globalThis.setTimeout,
    clearTimeout: manualTimers ? manualTimers.clearTimeout : globalThis.clearTimeout
  });

  const el = (id) => document.getElementById(id);
  el('file-input').click = () => {
    state.pickerOpened += 1;
  };

  return {
    dom,
    window,
    document,
    el,
    ui,
    bg,
    state,
    manualTimers,
    port: (index = 0) => bg.ports[index],
    isVisible: (id) => el(id).hidden === false,
    panels: () => ({
      progress: el('progress-panel').hidden === false,
      error: el('error-panel').hidden === false,
      success: el('success-panel').hidden === false
    })
  };
}

function dispatchDrop(window, element, files) {
  const event = new window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { files } });
  element.dispatchEvent(event);
}

function dispatchDrag(window, element, type) {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  element.dispatchEvent(event);
  return event;
}

function chooseInputFile(h, file) {
  const input = h.el('file-input');
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new h.window.Event('change', { bubbles: true }));
}

test('initial state shows no result panel and an enabled dropzone', (t) => {
  const h = createHarness(t);
  assert.deepEqual(h.panels(), { progress: false, error: false, success: false });
  assert.equal(h.el('dropzone').dataset.state, 'idle');
  assert.equal(h.el('choose-file').disabled, false);
  assert.equal(h.el('file-input').disabled, false);
  assert.equal(h.el('choose-file').getAttribute('aria-disabled'), 'false');
  assert.equal(h.el('cancel-import').disabled, true);
  assert.equal(h.bg.ports.length, 0);
  assert.equal(h.ui.isBusy(), false);
});

test('a successful import walks through the phases and shows the local report', async (t) => {
  const h = createHarness(t);
  const file = makeFile('followers-export.zip');
  await h.ui.runImport(file);

  const port = h.port();
  assert.deepEqual(port.posted.map((message) => message.type), [
    'IMPORT_BEGIN',
    'IMPORT_PROGRESS',
    'IMPORT_PROGRESS',
    'IMPORT_PROGRESS',
    'IMPORT_PROGRESS',
    'IMPORT_COMMIT'
  ]);
  assert.deepEqual(
    h.bg.progresses.map((message) => message.phase),
    ['reading', 'validating', 'parsing', 'saving']
  );
  for (const message of h.bg.progresses) {
    assert.equal(message.importId, 'import-1');
  }
  assert.deepEqual(h.bg.commits, [
    {
      type: 'IMPORT_COMMIT',
      importId: 'import-1',
      usernames: ['alice', 'bob'],
      report: REPORT
    }
  ]);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);

  assert.deepEqual(h.panels(), { progress: false, error: false, success: true });
  assert.equal(
    h.el('success-summary').textContent,
    'Saved 1,234 followers locally from 2 follower files.'
  );
  assert.equal(h.el('report-files').textContent, '2');
  assert.equal(h.el('report-records').textContent, '1,300');
  assert.equal(h.el('report-imported').textContent, '1,234');
  assert.equal(h.el('report-duplicates').textContent, '50');
  assert.equal(h.el('report-invalid').textContent, '16');
  assert.match(h.el('report-time').textContent, /2026/);
  assert.equal(h.el('progress-fill').style.width, '100%');
  assert.equal(h.el('progress-bar').getAttribute('aria-valuenow'), '100');
  assert.equal(h.el('progress-file').textContent, 'followers-export.zip');

  assert.equal(h.ui.isBusy(), false);
  assert.equal(h.el('cancel-import').disabled, true);
  assert.equal(h.el('dropzone').dataset.state, 'idle');
  assert.equal(h.el('choose-file').disabled, false);
  assert.equal(h.el('file-input').disabled, false);
  assert.equal(port.pageDisconnected, true);
});

test('singular wording is used for a single empty follower file', async (t) => {
  const h = createHarness(t, {
    parseZip: async (_buffer, parseOptions) => {
      parseOptions.onPhase?.('validating');
      parseOptions.onPhase?.('parsing');
      return {
        usernames: [],
        report: { filesProcessed: 1, recordsRead: 0, imported: 0, duplicates: 0, invalidSkipped: 0 }
      };
    }
  });
  await h.ui.runImport(makeFile());
  assert.deepEqual(h.panels(), { progress: false, error: false, success: true });
  assert.equal(
    h.el('success-summary').textContent,
    'Saved 0 followers locally from 1 follower file.'
  );
  assert.equal(h.el('report-imported').textContent, '0');
});

test('file selection rejects non-ZIP, wrong-type and oversized files before connecting', async (t) => {
  const h = createHarness(t);
  const cases = [
    [makeFile('followers.json'), ERR.UNSUPPORTED_FILE_TYPE],
    [makeFile('followers.zip', { type: 'text/html' }), ERR.UNSUPPORTED_FILE_TYPE],
    [makeFile('followers.zip', { size: 26 * 1024 * 1024 }), ERR.FILE_TOO_LARGE],
    [makeFile('followers.zip', { size: 0 }), ERR.INVALID_ZIP]
  ];
  for (const [file, expected] of cases) {
    await h.ui.runImport(file);
    assert.deepEqual(h.panels(), { progress: false, error: true, success: false }, file.name);
    assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS[expected]);
    assert.equal(h.el('dropzone').dataset.state, 'idle');
    assert.equal(h.el('choose-file').disabled, false);
  }
  assert.equal(h.bg.ports.length, 0);
  assert.equal(h.ui.isBusy(), false);
});

test('a custom validation error is surfaced and unknown errors are normalized', async (t) => {
  let thrown = null;
  const h = createHarness(t, {
    validateFileSelection: () => {
      if (thrown) throw thrown;
    }
  });
  thrown = new ImportError(ERR.ENCRYPTED_ARCHIVE);
  await h.ui.runImport(makeFile());
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.ENCRYPTED_ARCHIVE);

  thrown = new Error('raw internal text');
  await h.ui.runImport(makeFile());
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.UNSUPPORTED_FILE_TYPE);
  assert.equal(h.bg.ports.length, 0);
});

test('multiple dropped files are rejected without starting an import', async (t) => {
  const h = createHarness(t);
  dispatchDrop(h.window, h.el('dropzone'), [makeFile('a.zip'), makeFile('b.zip')]);
  await waitFor(() => h.el('error-panel').hidden === false, 'error panel');
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.UNSUPPORTED_FILE_TYPE);
  assert.equal(h.bg.ports.length, 0);
  assert.equal(h.ui.isBusy(), false);
  assert.equal(h.el('dropzone').dataset.state, 'idle');
});

test('dropped single files start the import and drag state resets', async (t) => {
  const h = createHarness(t);
  const dropzone = h.el('dropzone');

  const enter = dispatchDrag(h.window, dropzone, 'dragenter');
  assert.equal(enter.defaultPrevented, true);
  assert.equal(dropzone.dataset.state, 'dragover');
  dispatchDrag(h.window, dropzone, 'dragleave');
  assert.equal(dropzone.dataset.state, 'idle');

  dispatchDrag(h.window, dropzone, 'dragover');
  assert.equal(dropzone.dataset.state, 'dragover');
  dispatchDrop(h.window, dropzone, [makeFile('dropped.zip')]);
  // The import starts synchronously, so the dropzone locks immediately.
  assert.equal(dropzone.dataset.state, 'disabled');

  await waitFor(() => h.el('success-panel').hidden === false, 'success panel');
  assert.equal(h.el('progress-file').textContent, 'dropped.zip');
  assert.equal(h.bg.ports.length, 1);
  assert.equal(dropzone.dataset.state, 'idle');
});

test('a file input change starts an import and resets the input value', async (t) => {
  const h = createHarness(t);
  chooseInputFile(h, makeFile('picked.zip'));
  await waitFor(() => h.el('success-panel').hidden === false, 'success panel');
  assert.equal(h.bg.ports.length, 1);
  assert.equal(h.el('file-input').value, '');

  // An empty file list does nothing.
  Object.defineProperty(h.el('file-input'), 'files', { value: [], configurable: true });
  h.el('file-input').dispatchEvent(new h.window.Event('change', { bubbles: true }));
  await sleep(20);
  assert.equal(h.bg.ports.length, 1);
});

test('a ZIP read failure reports INVALID_ZIP and settles with IMPORT_FAILED', async (t) => {
  const h = createHarness(t);
  await h.ui.runImport(makeFile('broken.zip', { readError: true }));

  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.INVALID_ZIP);
  assert.match(h.el('error-detail').textContent, /previously imported snapshot, if any, was not changed/);
  assert.deepEqual(h.bg.faileds, [
    { type: 'IMPORT_FAILED', importId: 'import-1', errorCode: ERR.INVALID_ZIP }
  ]);
  assert.equal(h.bg.commits.length, 0);
  assert.equal(h.state.parseCalls.length, 0);
  assert.equal(h.ui.isBusy(), false);
  assert.equal(h.el('choose-file').disabled, false);
});

test('a parse failure is settled with IMPORT_FAILED and shows the safe error', async (t) => {
  const h = createHarness(t, {
    parseZip: async (_buffer, parseOptions) => {
      parseOptions.onPhase?.('validating');
      assert.equal(h.el('progress-phase').textContent, 'Checking archive structure and safety limits…');
      parseOptions.onPhase?.('parsing');
      assert.equal(h.el('progress-phase').textContent, 'Reading follower records…');
      throw new ImportError(ERR.CRC_MISMATCH);
    }
  });
  assert.equal(h.el('progress-phase').textContent, 'Starting import…');
  await h.ui.runImport(makeFile('corrupt.zip'));

  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.CRC_MISMATCH);
  assert.deepEqual(h.bg.faileds, [
    { type: 'IMPORT_FAILED', importId: 'import-1', errorCode: ERR.CRC_MISMATCH }
  ]);
  assert.equal(h.bg.commits.length, 0);
  assert.equal(h.ui.isBusy(), false);
});

test('unexpected parse errors are mapped to UNKNOWN_ERROR', async (t) => {
  const h = createHarness(t, {
    parseZip: async () => {
      throw new Error('<img src=x onerror=alert(1)>');
    }
  });
  await h.ui.runImport(makeFile());
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.UNKNOWN_ERROR);
  assert.deepEqual(h.bg.faileds, [
    { type: 'IMPORT_FAILED', importId: 'import-1', errorCode: ERR.UNKNOWN_ERROR }
  ]);
});

test('IMPORT_IN_PROGRESS shows guidance and a later retry starts a fresh session', async (t) => {
  let attempts = 0;
  const h = createHarness(t, {
    bg: {
      onBegin: (_message, port) => {
        attempts += 1;
        if (attempts === 1) {
          emit(port, { type: 'IMPORT_ERROR', error: ERR.IMPORT_IN_PROGRESS });
        } else {
          emit(port, { type: 'IMPORT_STARTED', importId: `import-${attempts}` });
        }
      }
    }
  });
  await h.ui.runImport(makeFile());
  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_IN_PROGRESS);
  assert.match(h.el('error-detail').textContent, /Close the other importer tab/);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);
  assert.equal(h.bg.commits.length, 0);
  assert.equal(h.state.parseCalls.length, 0);
  assert.equal(h.ui.isBusy(), false);
  assert.equal(h.el('choose-file').disabled, false);

  // Retry immediately afterwards starts a fresh session on a new port.
  await h.ui.runImport(makeFile());
  assert.equal(h.el('success-panel').hidden, false);
  assert.equal(h.bg.ports.length, 2);
  assert.equal(h.bg.commits.length, 1);
  assert.equal(h.bg.commits[0].importId, 'import-2');
  assert.equal(h.bg.faileds.length, 0);
});

test('unknown background error codes are normalized', async (t) => {
  const h = createHarness(t, {
    bg: {
      onBegin: (_message, port) => emit(port, { type: 'IMPORT_ERROR', error: 'RAW_SQL_ERROR' })
    }
  });
  await h.ui.runImport(makeFile());
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.UNKNOWN_ERROR);
});

test('a failed commit result shows the background error and preserves the session outcome', async (t) => {
  const h = createHarness(t, {
    bg: {
      onCommit: (message, port) =>
        emit(port, { type: 'IMPORT_RESULT', ok: false, error: ERR.STORAGE_QUOTA })
    }
  });
  await h.ui.runImport(makeFile());
  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.STORAGE_QUOTA);
  assert.equal(h.bg.commits.length, 1);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);
  assert.equal(h.ui.isBusy(), false);
  assert.equal(h.el('choose-file').disabled, false);
});

test('cancel during parsing sends IMPORT_CANCEL once parsing finishes and reports interruption', async (t) => {
  let releaseParse;
  const gate = new Promise((resolve) => {
    releaseParse = resolve;
  });
  const h = createHarness(t, {
    parseZip: async (_buffer, parseOptions) => {
      parseOptions.onPhase?.('validating');
      parseOptions.onPhase?.('parsing');
      await gate;
      return { usernames: ['alice'], report: { ...REPORT, imported: 1 } };
    }
  });
  const pending = h.ui.runImport(makeFile());
  await waitFor(() => h.bg.progresses.some((message) => message.phase === 'parsing'), 'parsing phase');
  assert.equal(h.ui.isBusy(), true);
  assert.equal(h.el('cancel-import').disabled, false);

  h.el('cancel-import').click();
  assert.equal(h.el('cancel-import').disabled, true);
  assert.equal(h.el('progress-phase').textContent, 'Cancelling import…');
  assert.equal(h.bg.cancels.length, 0);

  releaseParse();
  await pending;
  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_INTERRUPTED);
  assert.deepEqual(h.bg.cancels, [{ type: 'IMPORT_CANCEL', importId: 'import-1' }]);
  assert.equal(h.bg.commits.length, 0);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.ui.isBusy(), false);
  assert.equal(h.el('choose-file').disabled, false);
});

test('cancel while waiting for IMPORT_STARTED disconnects without sending more messages', async (t) => {
  const h = createHarness(t, {
    bg: {
      onBegin: () => {
        // Never answers IMPORT_BEGIN.
      }
    }
  });
  const pending = h.ui.runImport(makeFile());
  await waitFor(() => h.bg.begins.length === 1, 'BEGIN sent');
  h.el('cancel-import').click();
  await pending;

  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_INTERRUPTED);
  assert.equal(h.port().pageDisconnected, true);
  assert.deepEqual(h.port().posted, [{ type: 'IMPORT_BEGIN' }]);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);
  assert.equal(h.ui.isBusy(), false);
});

test('cancel during commit posts IMPORT_CANCEL and reports interruption', async (t) => {
  const h = createHarness(t, {
    bg: {
      onCommit: () => {
        // Delayed background response.
      },
      onCancel: (message, port) =>
        emit(port, { type: 'IMPORT_RESULT', ok: false, error: ERR.IMPORT_INTERRUPTED })
    }
  });
  const pending = h.ui.runImport(makeFile());
  await waitFor(() => h.bg.commits.length === 1, 'commit sent');
  h.el('cancel-import').click();
  await pending;

  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_INTERRUPTED);
  assert.deepEqual(h.bg.cancels, [{ type: 'IMPORT_CANCEL', importId: 'import-1' }]);
  assert.equal(h.bg.commits.length, 1);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.ui.isBusy(), false);
});

test('cancel during parsing wins over a successful parse result', async (t) => {
  let releaseParse;
  const gate = new Promise((resolve) => {
    releaseParse = resolve;
  });
  const h = createHarness(t, {
    parseZip: async (_buffer, parseOptions) => {
      parseOptions.onPhase?.('parsing');
      await gate;
      return { usernames: ['alice'], report: REPORT };
    }
  });
  const pending = h.ui.runImport(makeFile());
  await waitFor(() => h.bg.progresses.some((message) => message.phase === 'parsing'), 'parsing');
  h.el('cancel-import').click();
  releaseParse();
  await pending;
  assert.equal(h.el('success-panel').hidden, true);
  assert.equal(h.el('error-panel').hidden, false);
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_INTERRUPTED);
  assert.equal(h.bg.commits.length, 0);
});

test('a port disconnect during parsing reports interruption without claiming success', async (t) => {
  let releaseParse;
  const gate = new Promise((resolve) => {
    releaseParse = resolve;
  });
  const h = createHarness(t, {
    parseZip: async (_buffer, parseOptions) => {
      parseOptions.onPhase?.('parsing');
      await gate;
      return { usernames: ['alice'], report: REPORT };
    }
  });
  const pending = h.ui.runImport(makeFile());
  await waitFor(() => h.bg.progresses.some((message) => message.phase === 'parsing'), 'parsing');
  h.port().dropFromBackground();
  await sleep(10);
  releaseParse();
  await pending;

  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_INTERRUPTED);
  assert.equal(h.bg.commits.length, 0);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);
  assert.equal(h.ui.isBusy(), false);
});

test('a port disconnect during commit reports IMPORT_UNCONFIRMED', async (t) => {
  const h = createHarness(t, {
    bg: {
      onCommit: () => {
        // The background disappears before replying.
      }
    }
  });
  const pending = h.ui.runImport(makeFile());
  await waitFor(() => h.bg.commits.length === 1, 'commit sent');
  h.port().dropFromBackground();
  await pending;

  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_UNCONFIRMED);
  assert.match(h.el('error-detail').textContent, /Reopen the extension popup/);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);
  assert.equal(h.ui.isBusy(), false);
});

test('a commit timeout reports IMPORT_UNCONFIRMED without sending FAILED or CANCEL', async (t) => {
  const h = createHarness(t, {
    manualTimers: true,
    bg: {
      onCommit: () => {
        // Never replies.
      }
    }
  });
  const pending = h.ui.runImport(makeFile());
  await waitFor(() => h.bg.commits.length === 1, 'commit sent');
  await waitFor(() => h.manualTimers.pending().length === 1, 'commit timer');
  assert.equal(h.manualTimers.pending()[0].ms, 120000);
  h.manualTimers.fireAll();
  await pending;

  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_UNCONFIRMED);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);
  assert.equal(h.port().pageDisconnected, true);
  assert.equal(h.ui.isBusy(), false);
});

test('a start timeout reports interruption and releases the UI', async (t) => {
  const h = createHarness(t, {
    manualTimers: true,
    bg: {
      onBegin: () => {
        // Never replies.
      }
    }
  });
  const pending = h.ui.runImport(makeFile());
  await waitFor(() => h.bg.begins.length === 1, 'BEGIN sent');
  await waitFor(() => h.manualTimers.pending().length === 1, 'start timer');
  assert.equal(h.manualTimers.pending()[0].ms, 15000);
  h.manualTimers.fireAll();
  await pending;

  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_INTERRUPTED);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);
  assert.equal(h.ui.isBusy(), false);
  assert.equal(h.el('choose-file').disabled, false);
});

test('IMPORT_ABORTED during parsing stops the import and explains that data was deleted', async (t) => {
  let releaseParse;
  const gate = new Promise((resolve) => {
    releaseParse = resolve;
  });
  let progressCalls = 0;
  const h = createHarness(t, {
    parseZip: async (_buffer, parseOptions) => {
      parseOptions.onPhase?.('parsing');
      await gate;
      progressCalls += 1;
      parseOptions.onPhase?.('validating');
      return { usernames: ['alice'], report: REPORT };
    }
  });
  const pending = h.ui.runImport(makeFile());
  await waitFor(() => h.bg.progresses.some((message) => message.phase === 'parsing'), 'parsing');
  emit(h.port(), { type: 'IMPORT_ABORTED', reason: 'DATA_CLEARED' });
  await sleep(15);
  releaseParse();
  await pending;

  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_ABORTED);
  assert.match(h.el('error-detail').textContent, /All local data was deleted in the popup/);
  assert.equal(h.bg.commits.length, 0);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);
  assert.equal(progressCalls, 1);
  assert.equal(h.bg.progresses.length, 2);
  assert.equal(h.ui.isBusy(), false);
});

test('IMPORT_ABORTED while waiting for the commit result aborts without retrying', async (t) => {
  const h = createHarness(t, {
    bg: {
      onCommit: (_message, port) => {
        emit(port, { type: 'IMPORT_ABORTED', reason: 'DATA_CLEARED' });
      }
    }
  });
  await h.ui.runImport(makeFile());
  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_ABORTED);
  assert.equal(h.bg.commits.length, 1);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);
  assert.equal(h.ui.isBusy(), false);
});

test('late messages from a finished session cannot overwrite the result', async (t) => {
  const h = createHarness(t);
  await h.ui.runImport(makeFile());
  const port = h.port();
  assert.equal(h.el('success-panel').hidden, false);

  port.inject({ type: 'IMPORT_ERROR', error: ERR.STORAGE_ERROR });
  port.inject({ type: 'IMPORT_RESULT', ok: false, error: ERR.STORAGE_ERROR });
  port.inject({ type: 'IMPORT_ABORTED', reason: 'DATA_CLEARED' });
  port.inject({ type: 'IMPORT_STARTED', importId: 'other' });
  await sleep(20);
  assert.deepEqual(h.panels(), { progress: false, error: false, success: true });
  assert.equal(
    h.el('success-summary').textContent,
    'Saved 1,234 followers locally from 2 follower files.'
  );
});

test('unrelated port messages are ignored and a background error stops the next checkpoint', async (t) => {
  let releaseParse;
  const gate = new Promise((resolve) => {
    releaseParse = resolve;
  });
  const h = createHarness(t, {
    parseZip: async (_buffer, parseOptions) => {
      parseOptions.onPhase?.('parsing');
      await gate;
      return { usernames: ['alice'], report: REPORT };
    }
  });
  const pending = h.ui.runImport(makeFile());
  await waitFor(() => h.bg.progresses.some((message) => message.phase === 'parsing'), 'parsing');
  const port = h.port();
  port.inject(null);
  port.inject('hello');
  port.inject({ type: 'IMPORT_UNKNOWN' });
  port.inject({ type: 'IMPORT_RESULT', ok: false }); // no waiter yet; ignored
  port.inject({ type: 'IMPORT_ERROR', error: 42 }); // malformed code -> UNKNOWN_ERROR
  await sleep(10);
  assert.deepEqual(h.panels(), { progress: true, error: false, success: false });
  releaseParse();
  await pending;

  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.UNKNOWN_ERROR);
  assert.equal(h.ui.isBusy(), false);
  assert.equal(h.bg.commits.length, 0);
  assert.equal(h.bg.faileds.length, 0);
  assert.equal(h.bg.cancels.length, 0);
});

test('while busy, re-entrant imports, drops and picker clicks are ignored', async (t) => {
  let releaseParse;
  const gate = new Promise((resolve) => {
    releaseParse = resolve;
  });
  const h = createHarness(t, {
    parseZip: async (_buffer, parseOptions) => {
      parseOptions.onPhase?.('parsing');
      await gate;
      return { usernames: ['alice'], report: REPORT };
    }
  });
  const first = h.ui.runImport(makeFile('first.zip'));
  await waitFor(() => h.bg.progresses.some((message) => message.phase === 'parsing'), 'parsing');

  assert.equal(h.ui.isBusy(), true);
  assert.equal(h.el('choose-file').disabled, true);
  assert.equal(h.el('file-input').disabled, true);
  assert.equal(h.el('choose-file').getAttribute('aria-disabled'), 'true');

  await h.ui.runImport(makeFile('second.zip'));
  dispatchDrop(h.window, h.el('dropzone'), [makeFile('third.zip')]);
  h.el('choose-file').click();
  dispatchDrag(h.window, h.el('dropzone'), 'dragover');
  assert.equal(h.el('dropzone').dataset.state, 'disabled');
  assert.equal(h.bg.ports.length, 1);
  assert.equal(h.bg.begins.length, 1);
  assert.equal(h.state.pickerOpened, 0);
  assert.equal(h.state.validationCalls.length, 1);

  releaseParse();
  await first;
  assert.equal(h.el('success-panel').hidden, false);
  assert.equal(h.bg.commits.length, 1);
});

test('retry, import-another and close-tab buttons behave as labelled', async (t) => {
  let fail = true;
  const h = createHarness(t, {
    parseZip: async (_buffer, parseOptions) => {
      parseOptions.onPhase?.('parsing');
      if (fail) throw new ImportError(ERR.MALFORMED_JSON);
      return { usernames: ['alice'], report: REPORT };
    }
  });
  await h.ui.runImport(makeFile('one.zip'));
  assert.equal(h.el('error-panel').hidden, false);

  h.el('retry-import').click();
  assert.equal(h.state.pickerOpened, 1);

  fail = false;
  await h.ui.runImport(makeFile('two.zip'));
  assert.equal(h.el('success-panel').hidden, false);
  h.el('import-another').click();
  assert.equal(h.state.pickerOpened, 2);

  h.el('close-tab').click();
  assert.equal(h.state.closedTab, 1);
});

test('choose-file opens the picker and drag-leave after dragover resets the dropzone', (t) => {
  const h = createHarness(t);
  h.el('choose-file').click();
  assert.equal(h.state.pickerOpened, 1);

  h.el('dropzone').dataset.state = 'dragover';
  dispatchDrag(h.window, h.el('dropzone'), 'dragleave');
  assert.equal(h.el('dropzone').dataset.state, 'idle');
});

test('a missing port from connectPort fails safely and re-enables the dropzone', async (t) => {
  const h = createHarness(t, {
    bg: { connect: () => null }
  });
  await h.ui.runImport(makeFile());
  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.IMPORT_INTERRUPTED);
  assert.equal(h.ui.isBusy(), false);
  assert.equal(h.el('choose-file').disabled, false);
  assert.equal(h.el('dropzone').dataset.state, 'idle');
});

test('a thrown connectPort maps to UNKNOWN_ERROR', async (t) => {
  const h = createHarness(t, {
    bg: {
      connect: () => {
        throw new Error('runtime unavailable');
      }
    }
  });
  await h.ui.runImport(makeFile());
  assert.deepEqual(h.panels(), { progress: false, error: true, success: false });
  assert.equal(h.el('error-message').textContent, USER_FACING_ERRORS.UNKNOWN_ERROR);
  assert.equal(h.ui.isBusy(), false);
});

test('a second import after a failure works and status resets from progress to success', async (t) => {
  const h = createHarness(t);
  await h.ui.runImport(makeFile('bad.zip', { readError: true }));
  assert.equal(h.el('error-panel').hidden, false);
  await h.ui.runImport(makeFile('good.zip'));
  assert.deepEqual(h.panels(), { progress: false, error: false, success: true });
  assert.equal(h.bg.ports.length, 2);
  assert.equal(h.port(1).pageDisconnected, true);
  assert.equal(h.ui.isBusy(), false);
});
