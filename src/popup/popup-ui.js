import {
  IMPORT_ERROR_CODES,
  IMPORT_PHASES,
  RUNTIME_MESSAGES,
  describeError,
  isKnownErrorCode
} from '../utils/constants.js';
import { isPlainRecord } from '../utils/messages.js';

const ERR = IMPORT_ERROR_CODES;

const PHASE_LABELS = Object.freeze({
  [IMPORT_PHASES.STARTING]: 'starting',
  [IMPORT_PHASES.READING]: 'reading the ZIP',
  [IMPORT_PHASES.VALIDATING]: 'checking archive safety',
  [IMPORT_PHASES.PARSING]: 'reading follower records',
  [IMPORT_PHASES.SAVING]: 'saving the snapshot'
});

const DEFAULT_IMPORT_NOTE =
  'Opens a dedicated import tab. Choose the official Instagram export ZIP (Followers and following, JSON format).';

function formatCount(value) {
  try {
    return new Intl.NumberFormat('en-US').format(value);
  } catch {
    return String(value);
  }
}

function formatDateTime(iso) {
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

function isIsoDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isValidStatus(status) {
  if (!isPlainRecord(status)) return false;
  if (typeof status.corrupt !== 'boolean') return false;
  if (status.dataset !== null) {
    if (!isPlainRecord(status.dataset)) return false;
    if (!Number.isSafeInteger(status.dataset.count) || status.dataset.count < 0) return false;
    if (status.dataset.importedAt !== null && !isIsoDate(status.dataset.importedAt)) return false;
  }
  if (status.lastImport !== null) {
    if (!isPlainRecord(status.lastImport)) return false;
    if (!['success', 'failed', 'interrupted'].includes(status.lastImport.status)) return false;
    if (!isIsoDate(status.lastImport.at)) return false;
  }
  if (status.activeImport !== null) {
    if (!isPlainRecord(status.activeImport)) return false;
    if (!isIsoDate(status.activeImport.startedAt)) return false;
  }
  return true;
}

function lastImportLabel(lastImport) {
  if (!lastImport) return 'No imports yet';
  const when = formatDateTime(lastImport.at);
  if (lastImport.status === 'success') return `Completed · ${when}`;
  if (lastImport.status === 'failed') return `Failed · ${when}`;
  return `Interrupted · ${when}`;
}

/**
 * Compute the popup's status presentation from a background status snapshot.
 * Exported for focused unit tests.
 *
 * @param {any} status
 */
export function describeStatus(status) {
  const { dataset, lastImport, activeImport, corrupt } = status;

  if (activeImport) {
    const phase = PHASE_LABELS[activeImport.phase] ?? 'in progress';
    return {
      state: 'Import in progress',
      detail: `A new snapshot is being imported (${phase}). Started ${formatDateTime(activeImport.startedAt)}.`,
      importDisabled: true,
      importLabel: 'Import in progress',
      importNote: 'Finish or close the open importer tab before starting another import.',
      countText: dataset ? formatCount(dataset.count) : '0',
      dateText: dataset?.importedAt ? formatDateTime(dataset.importedAt) : 'Never',
      lastImportText: lastImportLabel(lastImport)
    };
  }

  if (corrupt) {
    return {
      state: 'Local snapshot needs attention',
      detail: describeError('DATABASE_CORRUPT'),
      importDisabled: false,
      importLabel: dataset ? 'Import another export' : 'Import Instagram export',
      importNote: DEFAULT_IMPORT_NOTE,
      countText: dataset && dataset.count > 0 ? `${formatCount(dataset.count)} (unverified)` : 'Unavailable',
      dateText: dataset?.importedAt ? formatDateTime(dataset.importedAt) : 'Unavailable',
      lastImportText: lastImportLabel(lastImport)
    };
  }

  if (dataset) {
    const count = dataset.count;
    let detail;
    if (count > 0) {
      detail = `${formatCount(count)} followers stored locally. Labels appear only inside Followers and Following lists.`;
    } else {
      detail = 'The last import contained no valid follower records. Import a new export to try again.';
    }
    if (lastImport?.status === 'failed') {
      detail += ' The most recent import attempt failed; the previous snapshot was kept.';
    } else if (lastImport?.status === 'interrupted') {
      detail += ' The most recent import was interrupted; the previous snapshot was kept.';
    }
    return {
      state: count > 0 ? 'Snapshot ready' : 'Snapshot is empty',
      detail,
      importDisabled: false,
      importLabel: 'Import another export',
      importNote: DEFAULT_IMPORT_NOTE,
      countText: formatCount(count),
      dateText: dataset.importedAt ? formatDateTime(dataset.importedAt) : 'Unknown',
      lastImportText: lastImportLabel(lastImport)
    };
  }

  if (lastImport?.status === 'failed') {
    const code = isKnownErrorCode(lastImport.errorCode) ? lastImport.errorCode : ERR.UNKNOWN_ERROR;
    return {
      state: 'Last import failed',
      detail: `${describeError(code)} No snapshot is stored.`,
      importDisabled: false,
      importLabel: 'Import Instagram export',
      importNote: DEFAULT_IMPORT_NOTE,
      countText: '0',
      dateText: 'Never',
      lastImportText: lastImportLabel(lastImport)
    };
  }

  if (lastImport?.status === 'interrupted') {
    return {
      state: 'Last import was interrupted',
      detail: 'The import did not finish, so no snapshot is stored. Import the export again to finish.',
      importDisabled: false,
      importLabel: 'Import Instagram export',
      importNote: DEFAULT_IMPORT_NOTE,
      countText: '0',
      dateText: 'Never',
      lastImportText: lastImportLabel(lastImport)
    };
  }

  return {
    state: 'No snapshot stored',
    detail: 'Import your Instagram export to label followers inside Followers and Following lists.',
    importDisabled: false,
    importLabel: 'Import Instagram export',
    importNote: DEFAULT_IMPORT_NOTE,
    countText: '0',
    dateText: 'Never',
    lastImportText: lastImportLabel(lastImport)
  };
}

/**
 * Wire up the popup. Chrome APIs are injected so every state and the deletion
 * confirmation flow can be tested in jsdom.
 *
 * @param {Document} document
 * @param {{
 *   runtime: {
 *     id?: string,
 *     sendMessage: (message: any) => Promise<any>,
 *     getURL: (path: string) => string,
 *     onMessage: { addListener: (listener: Function) => void }
 *   },
 *   tabs: { create: (options: { url: string }) => Promise<any> | any }
 * }} chromeApi
 */
export function initPopup(document, chromeApi) {
  const el = {
    statusLoading: document.getElementById('status-loading'),
    statusContent: document.getElementById('status-content'),
    statusError: document.getElementById('status-error'),
    statusErrorMessage: document.getElementById('status-error-message'),
    retryStatus: document.getElementById('retry-status-button'),
    snapshotState: document.getElementById('snapshot-state'),
    snapshotDetail: document.getElementById('snapshot-detail'),
    importButton: document.getElementById('import-button'),
    importNote: document.getElementById('import-note'),
    actionError: document.getElementById('action-error'),
    dataCount: document.getElementById('data-count'),
    dataDate: document.getElementById('data-date'),
    dataLastImport: document.getElementById('data-last-import'),
    deleteButton: document.getElementById('delete-data-button'),
    deleteConfirm: document.getElementById('delete-confirm'),
    deleteError: document.getElementById('delete-error'),
    confirmDelete: document.getElementById('confirm-delete-button'),
    cancelDelete: document.getElementById('cancel-delete-button')
  };

  let loadToken = 0;
  let currentStatus = null;
  let confirmOpen = false;
  let deleting = false;
  let opening = false;

  function setStatusView(view) {
    el.statusLoading.hidden = view !== 'loading';
    el.statusContent.hidden = view !== 'content';
    el.statusError.hidden = view !== 'error';
  }

  function setDataUnavailable() {
    el.dataCount.textContent = 'Unavailable';
    el.dataDate.textContent = 'Unavailable';
    el.dataLastImport.textContent = 'Unavailable';
  }

  function showLoading() {
    setStatusView('loading');
    el.dataCount.textContent = '…';
    el.dataDate.textContent = '…';
    el.dataLastImport.textContent = '…';
    el.importButton.disabled = true;
    el.deleteButton.disabled = true;
  }

  function showStatusError(code) {
    const safeCode = isKnownErrorCode(code) ? code : ERR.STORAGE_ERROR;
    el.statusErrorMessage.textContent = describeError(safeCode);
    setStatusView('error');
    setDataUnavailable();
    el.importButton.disabled = false;
    el.importButton.textContent = 'Import Instagram export';
    el.importNote.textContent = DEFAULT_IMPORT_NOTE;
    el.deleteButton.disabled = false;
  }

  function renderStatus(status) {
    currentStatus = status;
    const view = describeStatus(status);
    el.snapshotState.textContent = view.state;
    el.snapshotDetail.textContent = view.detail;
    el.dataCount.textContent = view.countText;
    el.dataDate.textContent = view.dateText;
    el.dataLastImport.textContent = view.lastImportText;
    el.importButton.textContent = view.importLabel;
    el.importButton.disabled = view.importDisabled || opening;
    el.importNote.textContent = view.importNote;
    el.deleteButton.disabled = deleting;
    setStatusView('content');
  }

  async function loadStatus(options = {}) {
    const token = ++loadToken;
    if (options.initial) showLoading();
    let response;
    try {
      response = await chromeApi.runtime.sendMessage({ type: RUNTIME_MESSAGES.GET_STATUS });
    } catch {
      response = null;
    }
    if (token !== loadToken) return;
    if (
      !isPlainRecord(response) ||
      response.ok !== true ||
      !isValidStatus(response.status)
    ) {
      const code =
        isPlainRecord(response) && typeof response.error === 'string' && isKnownErrorCode(response.error)
          ? response.error
          : ERR.STORAGE_ERROR;
      showStatusError(code);
      return;
    }
    renderStatus(response.status);
  }

  async function openImporter() {
    if (opening) return;
    opening = true;
    el.actionError.hidden = true;
    el.actionError.textContent = '';
    el.importButton.disabled = true;
    try {
      await chromeApi.tabs.create({ url: chromeApi.runtime.getURL('src/importer/import.html') });
    } catch {
      el.actionError.textContent = describeError(ERR.UNKNOWN_ERROR);
      el.actionError.hidden = false;
    } finally {
      opening = false;
      if (currentStatus) {
        const view = describeStatus(currentStatus);
        el.importButton.disabled = view.importDisabled;
      } else {
        el.importButton.disabled = false;
      }
    }
  }

  function openConfirm() {
    if (deleting) return;
    confirmOpen = true;
    el.deleteError.hidden = true;
    el.deleteError.textContent = '';
    el.deleteConfirm.hidden = false;
    el.deleteButton.setAttribute('aria-expanded', 'true');
    el.cancelDelete.focus();
  }

  function closeConfirm(options = {}) {
    if (deleting) return;
    confirmOpen = false;
    el.deleteConfirm.hidden = true;
    el.deleteError.hidden = true;
    el.deleteError.textContent = '';
    el.deleteButton.setAttribute('aria-expanded', 'false');
    if (options.restoreFocus !== false) el.deleteButton.focus();
  }

  async function confirmDelete() {
    if (deleting) return;
    deleting = true;
    el.deleteError.hidden = true;
    el.deleteError.textContent = '';
    el.deleteButton.disabled = true;
    el.confirmDelete.disabled = true;
    el.cancelDelete.disabled = true;
    el.confirmDelete.textContent = 'Deleting…';

    let response;
    try {
      response = await chromeApi.runtime.sendMessage({
        type: RUNTIME_MESSAGES.CLEAR_ALL_DATA,
        confirm: true
      });
    } catch {
      response = null;
    }

    deleting = false;
    el.confirmDelete.textContent = 'Delete All Local Data';
    el.confirmDelete.disabled = false;
    el.cancelDelete.disabled = false;
    el.deleteButton.disabled = false;

    if (isPlainRecord(response) && response.ok === true) {
      confirmOpen = false;
      el.deleteConfirm.hidden = true;
      el.deleteButton.setAttribute('aria-expanded', 'false');
      await loadStatus();
      el.importButton.focus();
      return;
    }

    const code =
      isPlainRecord(response) && typeof response.error === 'string' && isKnownErrorCode(response.error)
        ? response.error
        : ERR.STORAGE_ERROR;
    el.deleteError.textContent = describeError(code);
    el.deleteError.hidden = false;
    el.confirmDelete.focus();
  }

  el.importButton.addEventListener('click', () => {
    void openImporter();
  });

  el.retryStatus.addEventListener('click', () => {
    void loadStatus({ initial: true });
  });

  el.deleteButton.addEventListener('click', () => {
    if (confirmOpen) closeConfirm();
    else openConfirm();
  });

  el.cancelDelete.addEventListener('click', () => closeConfirm());
  el.confirmDelete.addEventListener('click', () => {
    void confirmDelete();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && confirmOpen && !deleting) {
      event.preventDefault();
      closeConfirm();
    }
  });

  chromeApi.runtime.onMessage.addListener((message, sender) => {
    if (!message || typeof message !== 'object') return false;
    if (message.type !== RUNTIME_MESSAGES.STATUS_CHANGED) return false;
    if (sender && sender.id && chromeApi.runtime.id && sender.id !== chromeApi.runtime.id) {
      return false;
    }
    void loadStatus();
    return false;
  });

  const ready = loadStatus({ initial: true });

  return {
    ready,
    refresh: () => loadStatus(),
    getStatus: () => currentStatus,
    isConfirmOpen: () => confirmOpen
  };
}
