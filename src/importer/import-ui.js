import {
  IMPORT_ERROR_CODES,
  IMPORT_PHASES,
  PORT_MESSAGES,
  describeError,
  isKnownErrorCode
} from '../utils/constants.js';
import { ImportError } from '../utils/errors.js';
import { isPlainRecord } from '../utils/messages.js';

const ERR = IMPORT_ERROR_CODES;

const PHASE_VIEW = Object.freeze({
  [IMPORT_PHASES.STARTING]: { label: 'Starting import…', percent: 5 },
  [IMPORT_PHASES.READING]: { label: 'Reading the ZIP file…', percent: 15 },
  [IMPORT_PHASES.VALIDATING]: { label: 'Checking archive structure and safety limits…', percent: 35 },
  [IMPORT_PHASES.PARSING]: { label: 'Reading follower records…', percent: 60 },
  [IMPORT_PHASES.SAVING]: { label: 'Saving the snapshot locally…', percent: 85 }
});

const START_TIMEOUT_MS = 15000;
const COMMIT_TIMEOUT_MS = 120000;
const SETTLE_TIMEOUT_MS = 5000;

const PRESERVED_CODES = new Set([
  ERR.IMPORT_INTERRUPTED,
  ERR.IMPORT_INVALID,
  ERR.STORAGE_QUOTA,
  ERR.STORAGE_ERROR,
  ERR.STORAGE_UNAVAILABLE,
  ERR.DATABASE_CORRUPT,
  ERR.UNKNOWN_ERROR,
  ERR.TOO_MANY_FOLLOWERS,
  ERR.TOO_MANY_RECORDS
]);

const ABORTED_DETAIL =
  'All local data was deleted in the popup, so this import was cancelled. Your Instagram export file was not changed.';

function formatCount(value) {
  try {
    return new Intl.NumberFormat('en-US').format(value);
  } catch {
    return String(value);
  }
}

function formatTimestamp(iso) {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return 'Unknown';
  try {
    return new Date(time).toLocaleString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return new Date(time).toISOString();
  }
}

function errorDetailFor(code) {
  if (code === ERR.IMPORT_UNCONFIRMED) {
    return 'Reopen the extension popup to check whether the new snapshot was saved before importing again.';
  }
  if (code === ERR.IMPORT_IN_PROGRESS) {
    return 'Close the other importer tab, then try again. Your existing snapshot was not changed.';
  }
  if (code === ERR.IMPORT_ABORTED) {
    return ABORTED_DETAIL;
  }
  if (PRESERVED_CODES.has(code) || code === ERR.IMPORT_INTERRUPTED) {
    return 'Your previously imported snapshot, if any, was not changed.';
  }
  return 'Your previously imported snapshot, if any, was not changed.';
}

/**
 * Wire up the importer page. All browser and parsing dependencies are injected
 * so the complete lifecycle can be exercised in jsdom and in the real browser.
 *
 * @param {{
 *   document: Document,
 *   window?: Window,
 *   connectPort: () => any,
 *   parseZip: (buffer: ArrayBuffer, options: any) => Promise<{ usernames: string[], report: any }>,
 *   JSZip: any,
 *   validateFileSelection: (file: any) => void,
 *   closeTab?: () => void,
 *   setTimeout?: typeof setTimeout,
 *   clearTimeout?: typeof clearTimeout
 * }} deps
 */
export function initImporterPage(deps) {
  const { document } = deps;
  const win = deps.window ?? document.defaultView;
  const setTimer = deps.setTimeout ?? setTimeout;
  const clearTimer = deps.clearTimeout ?? clearTimeout;
  const closeTab = deps.closeTab ?? (() => win?.close?.());

  const el = {
    dropzone: document.getElementById('dropzone'),
    chooseFile: document.getElementById('choose-file'),
    fileInput: document.getElementById('file-input'),
    progressPanel: document.getElementById('progress-panel'),
    progressFile: document.getElementById('progress-file'),
    progressPhase: document.getElementById('progress-phase'),
    progressBar: document.getElementById('progress-bar'),
    progressFill: document.getElementById('progress-fill'),
    cancelImport: document.getElementById('cancel-import'),
    errorPanel: document.getElementById('error-panel'),
    errorMessage: document.getElementById('error-message'),
    errorDetail: document.getElementById('error-detail'),
    retryImport: document.getElementById('retry-import'),
    successPanel: document.getElementById('success-panel'),
    successSummary: document.getElementById('success-summary'),
    reportFiles: document.getElementById('report-files'),
    reportRecords: document.getElementById('report-records'),
    reportImported: document.getElementById('report-imported'),
    reportDuplicates: document.getElementById('report-duplicates'),
    reportInvalid: document.getElementById('report-invalid'),
    reportTime: document.getElementById('report-time'),
    importAnother: document.getElementById('import-another'),
    closeTab: document.getElementById('close-tab')
  };

  let busy = false;
  /** @type {any} */
  let session = null;

  function setPanel(name) {
    el.progressPanel.hidden = name !== 'progress';
    el.errorPanel.hidden = name !== 'error';
    el.successPanel.hidden = name !== 'success';
  }

  function setDropzoneEnabled(enabled) {
    el.dropzone.dataset.state = enabled ? 'idle' : 'disabled';
    el.chooseFile.disabled = !enabled;
    el.fileInput.disabled = !enabled;
    el.chooseFile.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  }

  function setProgress(phase, percent) {
    const view = PHASE_VIEW[phase] ?? PHASE_VIEW[IMPORT_PHASES.STARTING];
    const value = typeof percent === 'number' ? percent : view.percent;
    el.progressPhase.textContent = view.label;
    el.progressBar.setAttribute('aria-valuenow', String(value));
    el.progressFill.style.width = `${value}%`;
  }

  function showError(code) {
    const safeCode = isKnownErrorCode(code) ? code : ERR.UNKNOWN_ERROR;
    el.errorMessage.textContent = describeError(safeCode);
    el.errorDetail.textContent = errorDetailFor(safeCode);
    setPanel('error');
  }

  function showSuccess(result) {
    const report = result.report;
    el.successSummary.textContent = `Saved ${formatCount(report.imported)} followers locally from ${formatCount(report.filesProcessed)} follower ${report.filesProcessed === 1 ? 'file' : 'files'}.`;
    el.reportFiles.textContent = formatCount(report.filesProcessed);
    el.reportRecords.textContent = formatCount(report.recordsRead);
    el.reportImported.textContent = formatCount(report.imported);
    el.reportDuplicates.textContent = formatCount(report.duplicates);
    el.reportInvalid.textContent = formatCount(report.invalidSkipped);
    el.reportTime.textContent = formatTimestamp(result.importedAt);
    setPanel('success');
  }

  function safeDisconnect(port) {
    try {
      port?.disconnect?.();
    } catch {
      // Already disconnected.
    }
  }

  function rejectWaiter(targetSession, error) {
    const waiter = targetSession.waiter;
    if (!waiter) return;
    targetSession.waiter = null;
    waiter.reject(error);
  }

  function resolveWaiter(targetSession, message) {
    const waiter = targetSession.waiter;
    if (!waiter) return false;
    targetSession.waiter = null;
    waiter.resolve(message);
    return true;
  }

  function waitFor(targetSession, expectedType, send, timeoutMs, timeoutCode) {
    return new Promise((resolve, reject) => {
      const waiter = {
        expectedType,
        resolve: (message) => {
          clearTimer(timer);
          resolve(message);
        },
        reject: (error) => {
          clearTimer(timer);
          reject(error);
        }
      };
      const timer = setTimer(() => {
        if (targetSession.waiter !== waiter) return;
        targetSession.waiter = null;
        reject(new ImportError(timeoutCode));
      }, timeoutMs);
      targetSession.waiter = waiter;
      try {
        send();
      } catch {
        // The message never left this page, so the background cannot have
        // acted on it. A disconnect listener firing inside postMessage may
        // already have rejected the waiter with a more specific code.
        if (targetSession.waiter === waiter) {
          targetSession.waiter = null;
          clearTimer(timer);
          reject(new ImportError(ERR.IMPORT_INTERRUPTED));
        }
      }
    });
  }

  function onPortMessage(targetSession, message) {
    if (targetSession !== session) return;
    if (!isPlainRecord(message) || typeof message.type !== 'string') return;

    if (message.type === PORT_MESSAGES.STARTED) {
      if (targetSession.waiter?.expectedType === PORT_MESSAGES.STARTED) {
        resolveWaiter(targetSession, message);
      }
      return;
    }

    if (message.type === PORT_MESSAGES.RESULT) {
      if (targetSession.waiter?.expectedType === PORT_MESSAGES.RESULT) {
        resolveWaiter(targetSession, message);
      }
      return;
    }

    if (message.type === PORT_MESSAGES.ERROR) {
      const code =
        typeof message.error === 'string' && isKnownErrorCode(message.error)
          ? message.error
          : ERR.UNKNOWN_ERROR;
      if (targetSession.waiter) {
        rejectWaiter(targetSession, new ImportError(code));
      } else if (targetSession.active) {
        targetSession.backgroundError = code;
      }
      return;
    }

    if (message.type === PORT_MESSAGES.ABORTED) {
      targetSession.aborted = true;
      if (targetSession.waiter) {
        rejectWaiter(targetSession, new ImportError(ERR.IMPORT_ABORTED));
      }
    }
  }

  /**
   * Checkpoints after async steps: once the background has aborted the
   * session (all local data was deleted) there is no point in parsing or
   * committing further. Cancellation is reported as an interruption.
   */
  function throwIfStopped(targetSession) {
    if (targetSession.aborted) throw new ImportError(ERR.IMPORT_ABORTED);
    if (targetSession.backgroundError) throw new ImportError(targetSession.backgroundError);
    // A port that dropped before the commit was sent cannot have saved
    // anything: the background resolves its lease as interrupted.
    if (targetSession.cancelled || !targetSession.connected) {
      throw new ImportError(ERR.IMPORT_INTERRUPTED);
    }
  }

  function onPortDisconnect(targetSession) {
    targetSession.connected = false;
    if (targetSession !== session) return;
    if (targetSession.waiter) {
      const code = targetSession.committing ? ERR.IMPORT_UNCONFIRMED : ERR.IMPORT_INTERRUPTED;
      rejectWaiter(targetSession, new ImportError(code));
    }
  }

  function sendProgress(phase) {
    if (!session || !session.importId || !session.connected) return;
    setProgress(phase);
    try {
      session.port.postMessage({
        type: PORT_MESSAGES.PROGRESS,
        importId: session.importId,
        phase
      });
    } catch {
      // The disconnect handler will surface the interruption.
    }
  }

  async function settleBackgroundFailure(targetSession, code) {
    if (!targetSession.importId || !targetSession.connected) return;
    if (targetSession.aborted || targetSession.backgroundError) return;
    try {
      if (targetSession.cancelled) {
        await waitFor(
          targetSession,
          PORT_MESSAGES.RESULT,
          () =>
            targetSession.port.postMessage({
              type: PORT_MESSAGES.CANCEL,
              importId: targetSession.importId
            }),
          SETTLE_TIMEOUT_MS,
          ERR.IMPORT_INTERRUPTED
        );
      } else {
        await waitFor(
          targetSession,
          PORT_MESSAGES.RESULT,
          () =>
            targetSession.port.postMessage({
              type: PORT_MESSAGES.FAILED,
              importId: targetSession.importId,
              errorCode: code
            }),
          SETTLE_TIMEOUT_MS,
          ERR.IMPORT_INTERRUPTED
        );
      }
    } catch {
      // The background resolves abandoned leases as interrupted; the UI still
      // reports the original failure and never claims success.
    }
  }

  async function runImport(file) {
    if (busy) return;
    try {
      deps.validateFileSelection(file);
    } catch (error) {
      const code = error instanceof ImportError ? error.code : ERR.UNSUPPORTED_FILE_TYPE;
      showError(code);
      return;
    }

    busy = true;
    setDropzoneEnabled(false);
    setPanel('progress');
    el.progressFile.textContent = file.name;
    el.cancelImport.disabled = false;
    setProgress(IMPORT_PHASES.STARTING);

    const current = {
      port: null,
      importId: null,
      connected: false,
      active: true,
      cancelled: false,
      aborted: false,
      committing: false,
      backgroundError: null,
      waiter: null
    };
    session = current;

    let failureCode = null;
    let result = null;

    try {
      current.port = deps.connectPort();
      if (
        !current.port ||
        typeof current.port.postMessage !== 'function' ||
        !current.port.onMessage?.addListener ||
        !current.port.onDisconnect?.addListener
      ) {
        throw new ImportError(ERR.IMPORT_INTERRUPTED);
      }
      current.connected = true;
      current.port.onMessage.addListener((message) => onPortMessage(current, message));
      current.port.onDisconnect.addListener(() => onPortDisconnect(current));

      const started = await waitFor(
        current,
        PORT_MESSAGES.STARTED,
        () => current.port.postMessage({ type: PORT_MESSAGES.BEGIN }),
        START_TIMEOUT_MS,
        ERR.IMPORT_INTERRUPTED
      );
      if (typeof started.importId !== 'string' || started.importId.length === 0) {
        throw new ImportError(ERR.UNKNOWN_ERROR);
      }
      current.importId = started.importId;

      throwIfStopped(current);

      sendProgress(IMPORT_PHASES.READING);
      let buffer;
      try {
        buffer = await file.arrayBuffer();
      } catch {
        throw new ImportError(ERR.INVALID_ZIP);
      }
      throwIfStopped(current);

      const parsed = await deps.parseZip(buffer, {
        JSZip: deps.JSZip,
        onPhase: (phase) => {
          if (current.aborted) return;
          if (phase === 'validating') sendProgress(IMPORT_PHASES.VALIDATING);
          else if (phase === 'parsing') sendProgress(IMPORT_PHASES.PARSING);
        }
      });
      throwIfStopped(current);

      sendProgress(IMPORT_PHASES.SAVING);
      current.committing = true;
      const response = await waitFor(
        current,
        PORT_MESSAGES.RESULT,
        () =>
          current.port.postMessage({
            type: PORT_MESSAGES.COMMIT,
            importId: current.importId,
            usernames: parsed.usernames,
            report: parsed.report
          }),
        COMMIT_TIMEOUT_MS,
        ERR.IMPORT_UNCONFIRMED
      );
      current.committing = false;

      if (response.ok === true) {
        result = response;
      } else {
        const code =
          typeof response.error === 'string' && isKnownErrorCode(response.error)
            ? response.error
            : ERR.UNKNOWN_ERROR;
        failureCode = code;
      }
    } catch (error) {
      failureCode = error instanceof ImportError ? error.code : ERR.UNKNOWN_ERROR;
      if (failureCode === ERR.IMPORT_UNCONFIRMED) {
        // Do not send FAILED/CANCEL after an unconfirmed commit: the
        // background may already have committed, and a queued cancel must not
        // race with it. Disconnecting lets the worker settle the lease.
      } else {
        await settleBackgroundFailure(current, failureCode);
      }
    }

    current.active = false;
    if (session === current) session = null;
    safeDisconnect(current.port);
    busy = false;
    el.cancelImport.disabled = true;
    setDropzoneEnabled(true);

    if (result) {
      setProgress(IMPORT_PHASES.SAVING, 100);
      showSuccess(result);
    } else {
      showError(failureCode ?? ERR.UNKNOWN_ERROR);
    }
  }

  function handleFiles(fileList) {
    if (busy) return;
    const files = fileList ? Array.from(fileList) : [];
    if (files.length === 0) return;
    if (files.length > 1) {
      showError(ERR.UNSUPPORTED_FILE_TYPE);
      return;
    }
    void runImport(files[0]);
  }

  function openPicker() {
    if (busy) return;
    el.fileInput.value = '';
    el.fileInput.click();
  }

  el.chooseFile.addEventListener('click', openPicker);
  el.retryImport.addEventListener('click', openPicker);
  el.importAnother.addEventListener('click', openPicker);
  el.closeTab.addEventListener('click', () => closeTab());

  el.fileInput.addEventListener('change', () => {
    const files = el.fileInput.files;
    handleFiles(files);
    el.fileInput.value = '';
  });

  el.dropzone.addEventListener('dragenter', (event) => {
    event.preventDefault();
    if (!busy) el.dropzone.dataset.state = 'dragover';
  });
  el.dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (!busy) el.dropzone.dataset.state = 'dragover';
  });
  el.dropzone.addEventListener('dragleave', (event) => {
    event.preventDefault();
    if (!busy) el.dropzone.dataset.state = 'idle';
  });
  el.dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    if (busy) return;
    el.dropzone.dataset.state = 'idle';
    const transfer = event.dataTransfer;
    if (!transfer || !transfer.files) return;
    handleFiles(transfer.files);
  });

  el.cancelImport.addEventListener('click', () => {
    if (!busy || !session) return;
    const current = session;
    current.cancelled = true;
    el.cancelImport.disabled = true;
    el.progressPhase.textContent = 'Cancelling import…';
    if (current.waiter) {
      if (current.importId && current.connected) {
        try {
          current.port.postMessage({
            type: PORT_MESSAGES.CANCEL,
            importId: current.importId
          });
        } catch {
          rejectWaiter(current, new ImportError(ERR.IMPORT_INTERRUPTED));
        }
      } else {
        // Still waiting for IMPORT_STARTED: closing the port cancels the
        // pending begin request.
        safeDisconnect(current.port);
        rejectWaiter(current, new ImportError(ERR.IMPORT_INTERRUPTED));
      }
    }
    // If parsing is in progress there is no waiter; runImport checks the
    // cancelled flag at the next checkpoint and settles with the background.
  });

  setDropzoneEnabled(true);
  setPanel('none');

  return {
    isBusy: () => busy,
    runImport
  };
}
