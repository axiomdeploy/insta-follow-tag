import {
  IMPORT_ERROR_CODES,
  IMPORT_PHASES,
  PORT_MESSAGES,
  PORT_NAME,
  RUNTIME_MESSAGES,
  isKnownErrorCode
} from '../utils/constants.js';
import { AppError, safeErrorCode } from '../utils/errors.js';
import {
  hasOnlyKeys,
  isPlainRecord,
  isValidImportReport,
  validateCommitUsernames
} from '../utils/messages.js';
import { isValidUsername } from '../utils/username.js';

const ERR = IMPORT_ERROR_CODES;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const IMPORT_PHASE_VALUES = new Set(Object.values(IMPORT_PHASES));

function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function safeResultError(code) {
  return { type: PORT_MESSAGES.RESULT, ok: false, error: isKnownErrorCode(code) ? code : ERR.UNKNOWN_ERROR };
}

/**
 * Create the background controller. Chrome APIs are injected so the complete
 * message, import-lifecycle and deletion logic can be tested without a
 * browser, while the service worker only handles wiring and sender transport.
 *
 * @param {{
 *   db: import('../database/database.js').FollowTagDatabase,
 *   extensionId: string,
 *   now?: () => string,
 *   makeId?: () => string,
 *   broadcastStatus?: () => Promise<void> | void,
 *   notifyInstagramTabs?: () => Promise<void> | void
 * }} options
 */
export function createController(options) {
  const { db, extensionId } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const makeId = options.makeId ?? (() => crypto.randomUUID());
  const broadcastStatus = options.broadcastStatus ?? (() => {});
  const notifyInstagramTabs = options.notifyInstagramTabs ?? (() => {});

  /** @type {Map<string, any>} */
  const activeSessions = new Map();
  let mutationQueue = Promise.resolve();
  /** @type {Promise<void> | null} */
  let recoveryPromise = null;

  async function safeBroadcastStatus() {
    try {
      await broadcastStatus();
    } catch {
      // A closed popup or unavailable receiver must never fail an import.
    }
  }

  async function safeNotifyDataChanged() {
    try {
      await notifyInstagramTabs();
    } catch {
      // Content-script delivery is best effort; lookups still use fresh data.
    }
  }

  /**
   * Serialize all data-mutating operations. Read-only lookups intentionally
   * bypass this queue; IndexedDB transactions keep them atomic.
   *
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function enqueue(task) {
    const run = mutationQueue.then(task, task);
    mutationQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  function recoverOnce() {
    if (!recoveryPromise) {
      recoveryPromise = enqueue(async () => {
        // On a fresh service worker there can be no live import session, so
        // any persisted active-import lease belongs to an interrupted process.
        const interrupted = await db.interruptImport({ at: now() });
        if (interrupted) await safeBroadcastStatus();
      }).catch((error) => {
        recoveryPromise = null;
        throw error;
      });
    }
    return recoveryPromise;
  }

  function initialize() {
    return recoverOnce();
  }

  /**
   * @param {unknown} sender
   * @returns {'popup' | 'importer' | 'instagram' | null}
   */
  function classifySender(sender) {
    if (!isPlainRecord(sender) && (typeof sender !== 'object' || sender === null)) return null;
    if (sender.id !== extensionId) return null;
    let url;
    try {
      url = new URL(sender.url);
    } catch {
      return null;
    }

    if (url.protocol === 'chrome-extension:' && url.host === extensionId) {
      // Extension pages are trusted contexts only when they are one of ours,
      // with no query string, fragment or port attached.
      if (url.port !== '' || url.search !== '' || url.hash !== '') return null;
      if (url.pathname === '/src/popup/popup.html') return 'popup';
      if (url.pathname === '/src/importer/import.html') return 'importer';
      return null;
    }

    if (url.protocol === 'https:' && url.hostname === 'www.instagram.com') {
      if (!sender.tab || typeof sender.tab !== 'object') return null;
      if (!Number.isInteger(sender.tab.id)) return null;
      if (sender.frameId !== 0) return null;
      let tabUrl;
      try {
        tabUrl = new URL(sender.tab.url);
      } catch {
        return null;
      }
      if (tabUrl.protocol !== 'https:' || tabUrl.hostname !== 'www.instagram.com') return null;
      if (sender.origin && sender.origin !== 'https://www.instagram.com') return null;
      return 'instagram';
    }

    return null;
  }

  function sendToPort(session, message) {
    if (session.disconnected) return;
    try {
      session.port.postMessage(message);
    } catch {
      session.disconnected = true;
    }
  }

  function finishSession(session) {
    session.active = false;
    session.finished = true;
    if (session.importId) {
      if (activeSessions.get(session.importId) === session) {
        activeSessions.delete(session.importId);
      }
    }
  }

  async function markSessionInterrupted(session) {
    if (!session.active || !session.importId) return;
    const importId = session.importId;
    finishSession(session);
    try {
      await db.interruptImport({ at: now(), importId });
    } catch {
      // The lease stays recoverable: startup recovery or a later status
      // reconciliation will convert it to "interrupted" without touching data.
    }
    await safeBroadcastStatus();
  }

  async function failSession(session, errorCode) {
    if (!session.active || !session.importId) return;
    const importId = session.importId;
    const code = isKnownErrorCode(errorCode) ? errorCode : ERR.UNKNOWN_ERROR;
    finishSession(session);
    try {
      await db.failImport({ importId, at: now(), errorCode: code });
    } catch {
      try {
        await db.interruptImport({ at: now(), importId });
      } catch {
        // Leave the lease for startup recovery; the old dataset is untouched.
      }
    }
    await safeBroadcastStatus();
  }

  async function buildStatusSnapshot() {
    let status = await db.getStatus();

    // If metadata names an active import that has no live session in this
    // worker (for example after an extension reload or a lost port), resolve
    // it as interrupted before reporting to the UI.
    if (status.activeImport && !activeSessions.has(status.activeImport.id)) {
      const changed = await db.interruptImport({ at: now(), importId: status.activeImport.id });
      if (changed) {
        await safeBroadcastStatus();
        status = await db.getStatus();
      }
    }

    const live = status.activeImport ? activeSessions.get(status.activeImport.id) : null;
    let activeImport = null;
    if (status.activeImport && live && live.active && !live.finished) {
      activeImport = {
        startedAt: status.activeImport.startedAt,
        phase: live.phase
      };
    } else if (status.activeImport) {
      // Defensive: metadata and memory disagreed. Repair the metadata.
      const changed = await db.interruptImport({ at: now(), importId: status.activeImport.id });
      if (changed) status = await db.getStatus();
    }

    return {
      dataset: status.dataset,
      lastImport: status.lastImport,
      activeImport,
      corrupt: status.corrupt === true,
      hasLocalData:
        status.corrupt === true ||
        status.dataset !== null ||
        status.lastImport !== null ||
        activeImport !== null
    };
  }

  async function handleGetStatus(sender) {
    if (classifySender(sender) !== 'popup') return { ok: false, error: ERR.FORBIDDEN };
    try {
      // buildStatusSnapshot mutates metadata only when repairing a stale lease.
      return await enqueue(async () => ({ ok: true, status: await buildStatusSnapshot() }));
    } catch (error) {
      return { ok: false, error: safeErrorCode(error, ERR.STORAGE_ERROR) };
    }
  }

  async function handleClearAllData(message, sender) {
    if (classifySender(sender) !== 'popup') return { ok: false, error: ERR.FORBIDDEN };
    if (!hasOnlyKeys(message, ['type', 'confirm']) || message.confirm !== true) {
      return { ok: false, error: ERR.INVALID_REQUEST };
    }
    try {
      await recoverOnce().catch(() => {});
      const result = await enqueue(async () => {
        await db.clearAllData();
        // Any in-flight import is invalidated after the database commit. Its
        // queued callbacks will observe the inactive session and cannot write.
        const sessions = [...activeSessions.values()];
        for (const session of sessions) {
          finishSession(session);
          sendToPort(session, { type: PORT_MESSAGES.ABORTED, reason: 'DATA_CLEARED' });
        }
        return { ok: true };
      });
      await safeBroadcastStatus();
      await safeNotifyDataChanged();
      return result;
    } catch (error) {
      return { ok: false, error: safeErrorCode(error, ERR.STORAGE_ERROR) };
    }
  }

  async function handleLookup(message, sender) {
    if (classifySender(sender) !== 'instagram') return { ok: false, error: ERR.FORBIDDEN };
    if (!hasOnlyKeys(message, ['type', 'username']) || typeof message.username !== 'string') {
      return { ok: false, error: ERR.INVALID_REQUEST };
    }
    if (!isValidUsername(message.username)) {
      return { ok: false, error: ERR.INVALID_REQUEST };
    }
    try {
      await recoverOnce();
      const follows = await db.lookupUsername(message.username);
      return { ok: true, follows: follows === true };
    } catch (error) {
      return { ok: false, error: safeErrorCode(error, ERR.STORAGE_ERROR) };
    }
  }

  /**
   * Handle one runtime message. Always resolves to a minimal plain object; it
   * never throws and never returns database records or raw error text.
   *
   * @param {unknown} message
   * @param {unknown} sender
   */
  async function handleRuntimeMessage(message, sender) {
    try {
      if (!isPlainRecord(message) || typeof message.type !== 'string') {
        return { ok: false, error: ERR.INVALID_REQUEST };
      }
      switch (message.type) {
        case RUNTIME_MESSAGES.GET_STATUS:
          if (!hasOnlyKeys(message, ['type'])) return { ok: false, error: ERR.INVALID_REQUEST };
          return await handleGetStatus(sender);
        case RUNTIME_MESSAGES.CLEAR_ALL_DATA:
          return await handleClearAllData(message, sender);
        case RUNTIME_MESSAGES.LOOKUP_USERNAME:
          return await handleLookup(message, sender);
        default:
          return { ok: false, error: ERR.INVALID_REQUEST };
      }
    } catch {
      return { ok: false, error: ERR.UNKNOWN_ERROR };
    }
  }

  async function onPortMessage(session, message) {
    if (!isPlainRecord(message) || typeof message.type !== 'string') {
      sendToPort(session, { type: PORT_MESSAGES.ERROR, error: ERR.INVALID_REQUEST });
      return;
    }

    switch (message.type) {
      case PORT_MESSAGES.BEGIN:
        await handleBegin(session, message);
        return;
      case PORT_MESSAGES.PROGRESS:
        handleProgress(session, message);
        return;
      case PORT_MESSAGES.COMMIT:
        await handleCommit(session, message);
        return;
      case PORT_MESSAGES.FAILED:
        await handleFailed(session, message);
        return;
      case PORT_MESSAGES.CANCEL:
        await handleCancel(session, message);
        return;
      default:
        sendToPort(session, { type: PORT_MESSAGES.ERROR, error: ERR.INVALID_REQUEST });
    }
  }

  async function handleBegin(session, message) {
    if (!hasOnlyKeys(message, ['type'])) {
      sendToPort(session, { type: PORT_MESSAGES.ERROR, error: ERR.INVALID_REQUEST });
      return;
    }
    if (session.active || session.finished) {
      sendToPort(session, { type: PORT_MESSAGES.ERROR, error: ERR.IMPORT_IN_PROGRESS });
      return;
    }
    try {
      await recoverOnce().catch(() => {});
      await enqueue(async () => {
        if (session.disconnected || session.active || session.finished) return;
        const importId = makeId();
        const startedAt = now();
        if (!isUuid(importId)) {
          sendToPort(session, { type: PORT_MESSAGES.ERROR, error: ERR.UNKNOWN_ERROR });
          return;
        }
        try {
          await db.beginImport({ id: importId, startedAt });
        } catch (error) {
          const code = error instanceof AppError ? error.code : ERR.STORAGE_ERROR;
          sendToPort(session, {
            type: PORT_MESSAGES.ERROR,
            error: isKnownErrorCode(code) ? code : ERR.STORAGE_ERROR
          });
          return;
        }
        session.importId = importId;
        session.startedAt = startedAt;
        session.phase = IMPORT_PHASES.STARTING;
        session.active = true;
        activeSessions.set(importId, session);
        sendToPort(session, { type: PORT_MESSAGES.STARTED, importId });
        await safeBroadcastStatus();
      });
    } catch {
      sendToPort(session, { type: PORT_MESSAGES.ERROR, error: ERR.STORAGE_ERROR });
    }
  }

  function handleProgress(session, message) {
    if (!hasOnlyKeys(message, ['type', 'importId', 'phase'])) return;
    if (!session.active || session.finished || message.importId !== session.importId) return;
    if (typeof message.phase !== 'string' || !IMPORT_PHASE_VALUES.has(message.phase)) return;
    if (message.phase === IMPORT_PHASES.STARTING) return;
    session.phase = message.phase;
    void safeBroadcastStatus();
  }

  function cleanReport(report) {
    return {
      filesProcessed: report.filesProcessed,
      recordsRead: report.recordsRead,
      imported: report.imported,
      duplicates: report.duplicates,
      invalidSkipped: report.invalidSkipped
    };
  }

  async function handleCommit(session, message) {
    if (!hasOnlyKeys(message, ['type', 'importId', 'usernames', 'report'])) {
      sendToPort(session, { type: PORT_MESSAGES.ERROR, error: ERR.INVALID_REQUEST });
      return;
    }
    if (!session.active || session.finished || message.importId !== session.importId) {
      sendToPort(session, safeResultError(ERR.IMPORT_INVALID));
      return;
    }

    const usernames = validateCommitUsernames(message.usernames);
    const report = message.report;
    const payloadValid = usernames !== null && isValidImportReport(report, usernames.length);

    try {
      await enqueue(async () => {
        if (!session.active || session.finished) {
          sendToPort(session, safeResultError(ERR.IMPORT_INVALID));
          return;
        }

        if (!payloadValid) {
          await failSession(session, ERR.IMPORT_INVALID);
          sendToPort(session, safeResultError(ERR.IMPORT_INVALID));
          return;
        }

        session.phase = IMPORT_PHASES.SAVING;
        void safeBroadcastStatus();

        const importedAt = now();
        const clean = cleanReport(report);
        try {
          await db.replaceFollowers({
            usernames,
            report: clean,
            importedAt,
            importId: session.importId
          });
        } catch (error) {
          const code = safeErrorCode(error, ERR.STORAGE_ERROR);
          await failSession(session, code);
          sendToPort(session, safeResultError(code));
          return;
        }

        finishSession(session);
        sendToPort(session, {
          type: PORT_MESSAGES.RESULT,
          ok: true,
          importedAt,
          report: clean
        });
        await safeBroadcastStatus();
        await safeNotifyDataChanged();
      });
    } catch {
      sendToPort(session, safeResultError(ERR.STORAGE_ERROR));
    }
  }

  async function handleFailed(session, message) {
    if (!hasOnlyKeys(message, ['type', 'importId', 'errorCode'])) {
      sendToPort(session, { type: PORT_MESSAGES.ERROR, error: ERR.INVALID_REQUEST });
      return;
    }
    if (!session.active || session.finished || message.importId !== session.importId) {
      sendToPort(session, safeResultError(ERR.IMPORT_INVALID));
      return;
    }
    const code =
      typeof message.errorCode === 'string' && isKnownErrorCode(message.errorCode)
        ? message.errorCode
        : ERR.UNKNOWN_ERROR;
    try {
      await enqueue(async () => {
        if (!session.active || session.finished) {
          sendToPort(session, safeResultError(ERR.IMPORT_INVALID));
          return;
        }
        await failSession(session, code);
        sendToPort(session, safeResultError(code));
      });
    } catch {
      sendToPort(session, safeResultError(ERR.STORAGE_ERROR));
    }
  }

  async function handleCancel(session, message) {
    if (!hasOnlyKeys(message, ['type', 'importId'])) {
      sendToPort(session, { type: PORT_MESSAGES.ERROR, error: ERR.INVALID_REQUEST });
      return;
    }
    if (!session.active || session.finished || message.importId !== session.importId) {
      sendToPort(session, safeResultError(ERR.IMPORT_INVALID));
      return;
    }
    try {
      await enqueue(async () => {
        if (!session.active || session.finished) {
          sendToPort(session, safeResultError(ERR.IMPORT_INVALID));
          return;
        }
        await markSessionInterrupted(session);
        sendToPort(session, safeResultError(ERR.IMPORT_INTERRUPTED));
      });
    } catch {
      sendToPort(session, safeResultError(ERR.STORAGE_ERROR));
    }
  }

  async function onPortDisconnect(session) {
    session.disconnected = true;
    if (session.finished || !session.active) return;
    try {
      await enqueue(async () => {
        if (session.finished || !session.active) return;
        await markSessionInterrupted(session);
      });
    } catch {
      // Startup recovery will resolve a lease that could not be closed here.
    }
  }

  /**
   * Attach to a validated importer port. Invalid senders/ports are
   * disconnected immediately and never receive a listener response.
   *
   * @param {any} port
   * @param {unknown} sender
   */
  function handlePort(port, sender) {
    if (
      !port ||
      typeof port !== 'object' ||
      typeof port.postMessage !== 'function' ||
      port.name !== PORT_NAME ||
      !port.onMessage ||
      !port.onDisconnect ||
      classifySender(sender) !== 'importer'
    ) {
      try {
        port?.disconnect?.();
      } catch {
        // Already disconnected.
      }
      return null;
    }

    const session = {
      port,
      importId: null,
      startedAt: null,
      phase: IMPORT_PHASES.STARTING,
      active: false,
      finished: false,
      disconnected: false,
      chain: Promise.resolve()
    };

    port.onMessage.addListener((message) => {
      session.chain = session.chain
        .then(() => onPortMessage(session, message))
        .catch(() => {
          sendToPort(session, { type: PORT_MESSAGES.ERROR, error: ERR.UNKNOWN_ERROR });
        });
    });

    port.onDisconnect.addListener(() => {
      session.disconnected = true;
      session.chain = session.chain.then(() => onPortDisconnect(session)).catch(() => {});
    });

    return session;
  }

  return {
    initialize,
    handleRuntimeMessage,
    handlePort,
    classifySender
  };
}
