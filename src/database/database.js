import {
  DB_NAME,
  DB_VERSION,
  IMPORT_LIMITS,
  META_KEYS,
  STORE_FOLLOWERS,
  STORE_META
} from '../utils/constants.js';
import { AppError, StorageError, mapStorageError } from '../utils/errors.js';
import { isValidUsername } from '../utils/username.js';
import { isPlainRecord } from '../utils/messages.js';

const ALL_STORES = [STORE_FOLLOWERS, STORE_META];

function isValidIsoDate(value) {
  if (typeof value !== 'string' || value.length < 20 || value.length > 40) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error || new Error('Transaction aborted'));
    transaction.onerror = () => {
      // The abort event that follows carries the final error state.
    };
  });
}

/**
 * Create or upgrade the schema. Exported so future versions can migrate from
 * each older schema and so migration logic can be tested directly.
 *
 * @param {IDBDatabase} db
 * @param {number} oldVersion
 * @param {IDBTransaction} transaction
 */
export function migrateSchema(db, oldVersion, transaction) {
  void transaction;
  if (oldVersion < 1) {
    if (!db.objectStoreNames.contains(STORE_FOLLOWERS)) {
      db.createObjectStore(STORE_FOLLOWERS, { keyPath: 'username' });
    }
    if (!db.objectStoreNames.contains(STORE_META)) {
      db.createObjectStore(STORE_META, { keyPath: 'key' });
    }
  }
}

function sanitizeReport(raw) {
  if (!isPlainRecord(raw)) return null;
  const fields = ['filesProcessed', 'recordsRead', 'imported', 'duplicates', 'invalidSkipped'];
  /** @type {Record<string, number>} */
  const report = {};
  for (const field of fields) {
    const value = raw[field];
    if (!Number.isSafeInteger(value) || value < 0) return null;
    report[field] = value;
  }
  if (report.imported > IMPORT_LIMITS.maxFollowers) return null;
  if (report.recordsRead > IMPORT_LIMITS.maxFollowerRecords) return null;
  if (report.filesProcessed < 1) return null;
  if (report.recordsRead !== report.imported + report.duplicates + report.invalidSkipped) {
    return null;
  }
  return report;
}

function sanitizeLastImport(raw) {
  if (!isPlainRecord(raw)) return null;
  if (!isValidIsoDate(raw.at)) return null;
  if (raw.status === 'success') {
    const report = sanitizeReport(raw.report);
    return report ? { status: 'success', at: raw.at, report } : null;
  }
  if (raw.status === 'failed') {
    if (typeof raw.errorCode !== 'string' || raw.errorCode.length > 64) return null;
    return { status: 'failed', at: raw.at, errorCode: raw.errorCode };
  }
  if (raw.status === 'interrupted') {
    return { status: 'interrupted', at: raw.at, errorCode: 'IMPORT_INTERRUPTED' };
  }
  return null;
}

function sanitizeActiveImport(raw) {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.id !== 'string' || !/^[a-f0-9-]{36}$/.test(raw.id)) return null;
  if (!isValidIsoDate(raw.startedAt)) return null;
  return { id: raw.id, startedAt: raw.startedAt };
}

/**
 * Background-owned IndexedDB wrapper. All methods reject with safe
 * StorageError/AppError instances and never expose IndexedDB internals.
 */
export class FollowTagDatabase {
  /**
   * @param {{ indexedDB?: IDBFactory, name?: string, version?: number }} [options]
   */
  constructor(options = {}) {
    this._indexedDB = options.indexedDB ?? globalThis.indexedDB;
    this._name = options.name ?? DB_NAME;
    this._version = options.version ?? DB_VERSION;
    /** @type {IDBDatabase | null} */
    this._db = null;
    /** @type {Promise<IDBDatabase> | null} */
    this._opening = null;
  }

  async open() {
    if (this._db) return this._db;
    if (this._opening) return this._opening;
    const factory = this._indexedDB;
    if (!factory || typeof factory.open !== 'function') {
      throw new StorageError('STORAGE_UNAVAILABLE');
    }

    this._opening = new Promise((resolve, reject) => {
      let settled = false;
      let request;
      try {
        request = factory.open(this._name, this._version);
      } catch (error) {
        settled = true;
        reject(mapStorageError(error));
        return;
      }

      request.onupgradeneeded = (event) => {
        try {
          migrateSchema(request.result, event.oldVersion, request.transaction);
        } catch (error) {
          try {
            request.transaction?.abort();
          } catch {
            // Ignore abort failures; the open request will fail as well.
          }
          if (!settled) {
            settled = true;
            reject(mapStorageError(error));
          }
        }
      };

      request.onblocked = () => {
        if (!settled) {
          settled = true;
          reject(new StorageError('STORAGE_UNAVAILABLE'));
        }
      };

      request.onerror = () => {
        if (!settled) {
          settled = true;
          reject(mapStorageError(request.error));
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          db.close();
          return;
        }
        if (db.version !== this._version) {
          db.close();
          settled = true;
          reject(new StorageError('DATABASE_CORRUPT'));
          return;
        }
        this._db = db;
        db.onversionchange = () => {
          db.close();
          if (this._db === db) this._db = null;
        };
        db.onclose = () => {
          if (this._db === db) this._db = null;
        };
        settled = true;
        resolve(db);
      };
    }).finally(() => {
      this._opening = null;
    });

    return this._opening;
  }

  async close() {
    const pending = this._opening;
    if (pending) {
      try {
        await pending;
      } catch {
        // Nothing to close if opening failed.
      }
    }
    if (this._db) {
      this._db.close();
      this._db = null;
    }
  }

  /**
   * Run an operation inside a transaction and wait for the transaction to
   * commit or abort. An exception from the operation aborts the transaction,
   * guaranteeing all-or-nothing writes.
   *
   * @template T
   * @param {string[]} stores
   * @param {IDBTransactionMode} mode
   * @param {(transaction: IDBTransaction) => Promise<T>} operation
   * @returns {Promise<T>}
   */
  async _run(stores, mode, operation) {
    let db;
    try {
      db = await this.open();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw mapStorageError(error);
    }

    let transaction;
    try {
      transaction = db.transaction(stores, mode);
    } catch (error) {
      // A closed or version-changed connection is discarded so a later call
      // can reopen it cleanly.
      if (this._db === db) {
        try {
          db.close();
        } catch {
          // Ignore.
        }
        this._db = null;
      }
      throw mapStorageError(error);
    }

    const done = transactionDone(transaction);
    /** @type {T} */
    let result;
    /** @type {unknown} */
    let failure = null;
    try {
      result = await operation(transaction);
    } catch (error) {
      failure = error;
      try {
        transaction.abort();
      } catch {
        // The transaction may already have aborted because of a request error.
      }
    }

    try {
      await done;
    } catch (transactionError) {
      if (failure === null) failure = transactionError;
    }

    if (failure !== null) {
      if (failure instanceof AppError) throw failure;
      throw mapStorageError(failure);
    }
    return result;
  }

  async _meta(transaction, key) {
    const record = await requestResult(transaction.objectStore(STORE_META).get(key));
    return record === undefined ? undefined : record?.value;
  }

  /**
   * Read the sanitized snapshot, import state and integrity flag.
   * Only metadata and counts are returned — never follower records.
   */
  async getStatus() {
    return this._run(ALL_STORES, 'readonly', async (transaction) => {
      const followerStore = transaction.objectStore(STORE_FOLLOWERS);
      const metaStore = transaction.objectStore(STORE_META);
      const [actualCount, rawDataset, rawLastImport, rawActiveImport] = await Promise.all([
        requestResult(followerStore.count()),
        requestResult(metaStore.get(META_KEYS.DATASET)),
        requestResult(metaStore.get(META_KEYS.LAST_IMPORT)),
        requestResult(metaStore.get(META_KEYS.ACTIVE_IMPORT))
      ]);

      let corrupt = false;
      let dataset = null;
      const datasetValue = rawDataset === undefined ? undefined : rawDataset?.value;
      if (datasetValue === undefined) {
        if (actualCount > 0) corrupt = true;
      } else if (!isPlainRecord(datasetValue)) {
        corrupt = true;
        dataset = { count: actualCount, importedAt: null, generation: 0 };
      } else {
        const importedAt = isValidIsoDate(datasetValue.importedAt) ? datasetValue.importedAt : null;
        const declaredCount =
          Number.isSafeInteger(datasetValue.count) && datasetValue.count >= 0
            ? datasetValue.count
            : null;
        const generation =
          Number.isSafeInteger(datasetValue.generation) && datasetValue.generation >= 1
            ? datasetValue.generation
            : 0;
        const report = datasetValue.report === undefined ? null : sanitizeReport(datasetValue.report);
        if (
          importedAt === null ||
          declaredCount === null ||
          declaredCount !== actualCount ||
          generation === 0 ||
          report === null ||
          report.imported !== actualCount
        ) {
          corrupt = true;
        }
        dataset = {
          count: actualCount,
          importedAt,
          generation,
          report: corrupt ? null : report
        };
      }

      let lastImport = null;
      const lastImportValue = rawLastImport === undefined ? undefined : rawLastImport?.value;
      if (lastImportValue !== undefined) {
        lastImport = sanitizeLastImport(lastImportValue);
        if (lastImport === null) corrupt = true;
      }

      let activeImport = null;
      const activeImportValue = rawActiveImport === undefined ? undefined : rawActiveImport?.value;
      if (activeImportValue !== undefined) {
        activeImport = sanitizeActiveImport(activeImportValue);
        if (activeImport === null) corrupt = true;
      }

      if (rawDataset !== undefined && !isPlainRecord(rawDataset)) corrupt = true;
      if (rawLastImport !== undefined && !isPlainRecord(rawLastImport)) corrupt = true;
      if (rawActiveImport !== undefined && !isPlainRecord(rawActiveImport)) corrupt = true;

      return { dataset, lastImport, activeImport, corrupt };
    });
  }

  /**
   * @param {string} username normalized username
   * @returns {Promise<boolean>}
   */
  async lookupUsername(username) {
    if (!isValidUsername(username)) return false;
    return this._run([STORE_FOLLOWERS], 'readonly', async (transaction) => {
      const key = await requestResult(transaction.objectStore(STORE_FOLLOWERS).getKey(username));
      return key !== undefined;
    });
  }

  /**
   * Begin an import session. Fails if another session is already recorded.
   *
   * @param {{ id: string, startedAt: string }} session
   */
  async beginImport(session) {
    if (!isPlainRecord(session) || typeof session.id !== 'string' || !/^[a-f0-9-]{36}$/.test(session.id)) {
      throw new StorageError('IMPORT_INVALID');
    }
    if (!isValidIsoDate(session.startedAt)) {
      throw new StorageError('IMPORT_INVALID');
    }
    return this._run([STORE_META], 'readwrite', async (transaction) => {
      const meta = transaction.objectStore(STORE_META);
      const existing = await requestResult(meta.get(META_KEYS.ACTIVE_IMPORT));
      if (existing !== undefined) {
        throw new AppError('IMPORT_IN_PROGRESS');
      }
      await requestResult(
        meta.put({
          key: META_KEYS.ACTIVE_IMPORT,
          value: { id: session.id, startedAt: session.startedAt }
        })
      );
      return { id: session.id, startedAt: session.startedAt };
    });
  }

  /**
   * Atomically replace the follower dataset and record a successful import.
   * On any failure the previous dataset and metadata remain intact.
   *
   * @param {{
   *   usernames: string[],
   *   report: { filesProcessed: number, recordsRead: number, imported: number, duplicates: number, invalidSkipped: number },
   *   importedAt: string,
   *   importId?: string
   * }} input
   * @returns {Promise<{ count: number, generation: number }>}
   */
  async replaceFollowers(input) {
    if (!isPlainRecord(input) || !Array.isArray(input.usernames)) {
      throw new StorageError('IMPORT_INVALID');
    }
    const { usernames, report, importedAt, importId } = input;
    if (!isValidIsoDate(importedAt)) throw new StorageError('IMPORT_INVALID');
    if (usernames.length > IMPORT_LIMITS.maxFollowers) throw new StorageError('TOO_MANY_FOLLOWERS');

    const unique = [];
    const seen = new Set();
    for (const username of usernames) {
      if (!isValidUsername(username) || seen.has(username)) {
        throw new StorageError('IMPORT_INVALID');
      }
      seen.add(username);
      unique.push(username);
    }
    if (!isPlainRecord(report)) throw new StorageError('IMPORT_INVALID');
    const sanitizedReport = sanitizeReport(report);
    if (!sanitizedReport || sanitizedReport.imported !== unique.length) {
      throw new StorageError('IMPORT_INVALID');
    }
    if (importId !== undefined && (typeof importId !== 'string' || !/^[a-f0-9-]{36}$/.test(importId))) {
      throw new StorageError('IMPORT_INVALID');
    }

    return this._run(ALL_STORES, 'readwrite', async (transaction) => {
      const followerStore = transaction.objectStore(STORE_FOLLOWERS);
      const meta = transaction.objectStore(STORE_META);

      let previousGeneration = 0;
      if (importId !== undefined) {
        const active = await requestResult(meta.get(META_KEYS.ACTIVE_IMPORT));
        const activeValue = active?.value;
        if (!isPlainRecord(activeValue) || activeValue.id !== importId) {
          throw new StorageError('IMPORT_INVALID');
        }
      }
      const existingDataset = await requestResult(meta.get(META_KEYS.DATASET));
      if (
        isPlainRecord(existingDataset?.value) &&
        Number.isSafeInteger(existingDataset.value.generation) &&
        existingDataset.value.generation >= 0
      ) {
        previousGeneration = existingDataset.value.generation;
      }
      const generation = previousGeneration + 1;

      await requestResult(followerStore.clear());
      for (const username of unique) {
        // Fire requests synchronously inside the active transaction. Any
        // request error aborts the whole transaction and restores old records.
        followerStore.put({ username });
      }

      const successValue = {
        status: 'success',
        at: importedAt,
        report: sanitizedReport
      };
      await requestResult(
        meta.put({
          key: META_KEYS.DATASET,
          value: {
            generation,
            importedAt,
            count: unique.length,
            report: sanitizedReport
          }
        })
      );
      await requestResult(meta.put({ key: META_KEYS.LAST_IMPORT, value: successValue }));
      await requestResult(meta.delete(META_KEYS.ACTIVE_IMPORT));

      return { count: unique.length, generation };
    });
  }

  /**
   * Record a failed import and release the active-import lease. Existing data
   * is untouched.
   *
   * @param {{ importId: string, at: string, errorCode: string }} input
   */
  async failImport(input) {
    if (!isPlainRecord(input) || !isValidIsoDate(input.at)) {
      throw new StorageError('IMPORT_INVALID');
    }
    if (typeof input.importId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.importId)) {
      throw new StorageError('IMPORT_INVALID');
    }
    if (typeof input.errorCode !== 'string' || input.errorCode.length > 64) {
      throw new StorageError('IMPORT_INVALID');
    }
    const errorCode = input.errorCode;
    return this._run([STORE_META], 'readwrite', async (transaction) => {
      const meta = transaction.objectStore(STORE_META);
      const active = await requestResult(meta.get(META_KEYS.ACTIVE_IMPORT));
      if (!isPlainRecord(active?.value) || active.value.id !== input.importId) {
        throw new StorageError('IMPORT_INVALID');
      }
      await requestResult(meta.delete(META_KEYS.ACTIVE_IMPORT));
      await requestResult(
        meta.put({
          key: META_KEYS.LAST_IMPORT,
          value: { status: 'failed', at: input.at, errorCode }
        })
      );
    });
  }

  /**
   * Convert any lingering active-import record into an interrupted state.
   * Called on service-worker startup and whenever a lease is abandoned.
   * Returns false when there was nothing to recover.
   *
   * @param {{ at: string, importId?: string }} input
   * @returns {Promise<boolean>}
   */
  async interruptImport(input) {
    if (!isPlainRecord(input) || !isValidIsoDate(input.at)) {
      throw new StorageError('IMPORT_INVALID');
    }
    const { importId } = input;
    if (importId !== undefined && (typeof importId !== 'string' || !/^[a-f0-9-]{36}$/.test(importId))) {
      throw new StorageError('IMPORT_INVALID');
    }
    return this._run([STORE_META], 'readwrite', async (transaction) => {
      const meta = transaction.objectStore(STORE_META);
      const active = await requestResult(meta.get(META_KEYS.ACTIVE_IMPORT));
      if (active === undefined) return false;
      if (importId !== undefined) {
        if (!isPlainRecord(active?.value) || active.value.id !== importId) return false;
      }
      await requestResult(meta.delete(META_KEYS.ACTIVE_IMPORT));
      await requestResult(
        meta.put({
          key: META_KEYS.LAST_IMPORT,
          value: { status: 'interrupted', at: input.at, errorCode: 'IMPORT_INTERRUPTED' }
        })
      );
      return true;
    });
  }

  /**
   * Permanently remove every follower record and all import metadata owned by
   * the extension. Runs in a single transaction: if it fails, nothing is
   * removed and no success can be reported.
   */
  async clearAllData() {
    return this._run(ALL_STORES, 'readwrite', async (transaction) => {
      // Await sequentially so a synchronous failure on the second request
      // cannot leave the first request's promise without a rejection handler.
      // Both requests still run inside the same transaction and commit or
      // abort together.
      await requestResult(transaction.objectStore(STORE_FOLLOWERS).clear());
      await requestResult(transaction.objectStore(STORE_META).clear());
    });
  }
}
