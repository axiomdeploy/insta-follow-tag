import {
  IMPORT_ERROR_CODES,
  IMPORT_LIMITS,
  PORT_MESSAGES,
  RUNTIME_MESSAGES
} from './constants.js';
import { isValidUsername } from './username.js';

export const RUNTIME = RUNTIME_MESSAGES;
export const PORT = PORT_MESSAGES;
export const ERRORS = IMPORT_ERROR_CODES;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainRecord(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Validate that a message is a plain object whose own enumerable keys are all
 * in the allowed set. Unknown fields are rejected instead of ignored.
 *
 * @param {unknown} value
 * @param {readonly string[]} allowedKeys
 * @returns {value is Record<string, unknown>}
 */
export function hasOnlyKeys(value, allowedKeys) {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length > allowedKeys.length) return false;
  for (const key of keys) {
    if (!allowedKeys.includes(key)) return false;
  }
  return true;
}

/**
 * Validate the counts reported by the importer before they are stored.
 * Keeping this strict means the background never persists arbitrary report
 * shapes from a message.
 *
 * @param {unknown} report
 * @param {number} uniqueCount
 * @returns {report is ImportReport}
 */
export function isValidImportReport(report, uniqueCount) {
  if (!hasOnlyKeys(report, ['filesProcessed', 'recordsRead', 'imported', 'duplicates', 'invalidSkipped'])) {
    return false;
  }
  const { filesProcessed, recordsRead, imported, duplicates, invalidSkipped } = report;
  const numbers = [filesProcessed, recordsRead, imported, duplicates, invalidSkipped];
  if (!numbers.every((n) => Number.isSafeInteger(n) && n >= 0)) return false;
  if (filesProcessed < 1 || filesProcessed > IMPORT_LIMITS.maxEntries) return false;
  if (imported !== uniqueCount || imported > IMPORT_LIMITS.maxFollowers) return false;
  if (recordsRead > IMPORT_LIMITS.maxFollowerRecords) return false;
  if (recordsRead !== imported + duplicates + invalidSkipped) return false;
  return true;
}

/**
 * @typedef {object} ImportReport
 * @property {number} filesProcessed
 * @property {number} recordsRead
 * @property {number} imported
 * @property {number} duplicates
 * @property {number} invalidSkipped
 */

/**
 * Validate the username list sent in IMPORT_COMMIT. The background applies
 * the same rules as the importer and never trusts the importer page blindly.
 *
 * @param {unknown} usernames
 * @returns {string[] | null}
 */
export function validateCommitUsernames(usernames) {
  if (!Array.isArray(usernames)) return null;
  if (usernames.length > IMPORT_LIMITS.maxFollowers) return null;
  const seen = new Set();
  for (const username of usernames) {
    if (!isValidUsername(username)) return null;
    if (seen.has(username)) return null;
    seen.add(username);
  }
  return usernames;
}
