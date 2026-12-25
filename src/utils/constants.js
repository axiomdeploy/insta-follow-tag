/**
 * Shared constants for insta-follow-tag.
 * Keep this module free of browser globals so it can be used in the service
 * worker, extension pages, and Node-based tests.
 */

export const APP_NAME = 'insta-follow-tag';

export const DB_NAME = 'insta-follow-tag';
export const DB_VERSION = 1;

export const STORE_FOLLOWERS = 'followers';
export const STORE_META = 'meta';

export const META_KEYS = Object.freeze({
  DATASET: 'dataset',
  LAST_IMPORT: 'lastImport',
  ACTIVE_IMPORT: 'activeImport'
});

export const MAX_USERNAME_LENGTH = 30;

const KiB = 1024;
const MiB = 1024 * KiB;

/**
 * Hard limits applied to every archive. The ZIP central directory is checked
 * against these values before JSZip is allowed to load the archive.
 */
export const IMPORT_LIMITS = Object.freeze({
  maxArchiveBytes: 25 * MiB,
  maxEntries: 5000,
  maxTotalUncompressedBytes: 64 * MiB,
  maxEntryUncompressedBytes: 24 * MiB,
  maxCompressionRatio: 120,
  compressionRatioCheckMinBytes: 64 * KiB,
  maxPathLength: 512,
  maxPathDepth: 16,
  maxJsonDepth: 16,
  maxFollowerRecords: 250000,
  maxFollowers: 100000
});

export const LIMIT_LABELS = Object.freeze({
  archive: '25 MB',
  followers: '100,000'
});

export const PORT_NAME = 'ift-importer';

export const RUNTIME_MESSAGES = Object.freeze({
  LOOKUP_USERNAME: 'LOOKUP_USERNAME',
  GET_STATUS: 'GET_STATUS',
  CLEAR_ALL_DATA: 'CLEAR_ALL_DATA',
  STATUS_CHANGED: 'IFT_STATUS_CHANGED',
  DATA_CHANGED: 'IFT_DATA_CHANGED'
});

export const PORT_MESSAGES = Object.freeze({
  BEGIN: 'IMPORT_BEGIN',
  PROGRESS: 'IMPORT_PROGRESS',
  COMMIT: 'IMPORT_COMMIT',
  FAILED: 'IMPORT_FAILED',
  CANCEL: 'IMPORT_CANCEL',
  STARTED: 'IMPORT_STARTED',
  RESULT: 'IMPORT_RESULT',
  ABORTED: 'IMPORT_ABORTED',
  ERROR: 'IMPORT_ERROR'
});

export const IMPORT_PHASES = Object.freeze({
  STARTING: 'starting',
  READING: 'reading',
  VALIDATING: 'validating',
  PARSING: 'parsing',
  SAVING: 'saving'
});

export const IMPORT_ERROR_CODES = Object.freeze({
  UNSUPPORTED_FILE_TYPE: 'UNSUPPORTED_FILE_TYPE',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  ARCHIVE_TOO_LARGE: 'ARCHIVE_TOO_LARGE',
  INVALID_ZIP: 'INVALID_ZIP',
  ENCRYPTED_ARCHIVE: 'ENCRYPTED_ARCHIVE',
  UNSUPPORTED_ZIP_FEATURE: 'UNSUPPORTED_ZIP_FEATURE',
  TOO_MANY_ENTRIES: 'TOO_MANY_ENTRIES',
  UNSAFE_PATH: 'UNSAFE_PATH',
  DUPLICATE_ENTRY: 'DUPLICATE_ENTRY',
  ENTRY_TOO_LARGE: 'ENTRY_TOO_LARGE',
  ARCHIVE_TOO_LARGE_UNCOMPRESSED: 'ARCHIVE_TOO_LARGE_UNCOMPRESSED',
  SUSPICIOUS_COMPRESSION_RATIO: 'SUSPICIOUS_COMPRESSION_RATIO',
  CORRUPT_ENTRY: 'CORRUPT_ENTRY',
  CRC_MISMATCH: 'CRC_MISMATCH',
  NO_FOLLOWER_FILES: 'NO_FOLLOWER_FILES',
  MALFORMED_JSON: 'MALFORMED_JSON',
  JSON_TOO_DEEP: 'JSON_TOO_DEEP',
  UNSUPPORTED_EXPORT_FORMAT: 'UNSUPPORTED_EXPORT_FORMAT',
  TOO_MANY_RECORDS: 'TOO_MANY_RECORDS',
  TOO_MANY_FOLLOWERS: 'TOO_MANY_FOLLOWERS',
  IMPORT_IN_PROGRESS: 'IMPORT_IN_PROGRESS',
  IMPORT_INTERRUPTED: 'IMPORT_INTERRUPTED',
  IMPORT_ABORTED: 'IMPORT_ABORTED',
  IMPORT_UNCONFIRMED: 'IMPORT_UNCONFIRMED',
  IMPORT_INVALID: 'IMPORT_INVALID',
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
  STORAGE_QUOTA: 'STORAGE_QUOTA',
  STORAGE_ERROR: 'STORAGE_ERROR',
  DATABASE_CORRUPT: 'DATABASE_CORRUPT',
  INVALID_REQUEST: 'INVALID_REQUEST',
  FORBIDDEN: 'FORBIDDEN',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR'
});

export const USER_FACING_ERRORS = Object.freeze({
  UNSUPPORTED_FILE_TYPE:
    'That file type is not supported. Choose the Instagram export ZIP file.',
  FILE_TOO_LARGE:
    'The ZIP is larger than the 25 MB import limit. Export only Followers and following in JSON format.',
  ARCHIVE_TOO_LARGE:
    'The ZIP is larger than the 25 MB import limit. Export only Followers and following in JSON format.',
  INVALID_ZIP: 'The file is not a valid or complete ZIP archive.',
  ENCRYPTED_ARCHIVE:
    'Encrypted or password-protected ZIP archives are not supported.',
  UNSUPPORTED_ZIP_FEATURE:
    'This ZIP uses a feature the importer does not support. Re-download the export from Instagram.',
  TOO_MANY_ENTRIES:
    'The archive contains too many entries. Export only Followers and following.',
  UNSAFE_PATH: 'The archive contains an unsafe file path and was rejected.',
  DUPLICATE_ENTRY:
    'The archive contains duplicate file entries and was rejected.',
  ENTRY_TOO_LARGE: 'A file inside the ZIP is too large to process safely.',
  ARCHIVE_TOO_LARGE_UNCOMPRESSED:
    'The archive expands beyond the safe processing limit.',
  SUSPICIOUS_COMPRESSION_RATIO:
    'A file inside the ZIP has a suspicious compression ratio. The archive was rejected.',
  CORRUPT_ENTRY: 'A file entry in the ZIP is corrupted.',
  CRC_MISMATCH: 'A follower file failed its integrity check.',
  NO_FOLLOWER_FILES:
    'No followers_*.json files were found. Export the Followers and following category in JSON format.',
  MALFORMED_JSON: 'A follower file contains invalid JSON.',
  JSON_TOO_DEEP: 'A follower file is nested too deeply to process safely.',
  UNSUPPORTED_EXPORT_FORMAT:
    'The follower file does not match a supported Instagram JSON export structure.',
  TOO_MANY_RECORDS:
    'The export contains too many follower records to process safely.',
  TOO_MANY_FOLLOWERS:
    'The export contains more than 100,000 unique followers, which exceeds this extension’s limit.',
  IMPORT_IN_PROGRESS:
    'Another import is already in progress. Finish or close that importer tab first.',
  IMPORT_INTERRUPTED:
    'The import was interrupted before it finished. Your previous snapshot was preserved.',
  IMPORT_ABORTED:
    'The import was cancelled because all local data was deleted in the extension popup.',
  IMPORT_UNCONFIRMED:
    'The import did not confirm completion. Reopen the extension popup to check whether the new snapshot was saved.',
  IMPORT_INVALID:
    'The import request was rejected before saving. Your previous snapshot was preserved.',
  STORAGE_UNAVAILABLE:
    'Local browser storage is unavailable. Check your browser storage settings and reload.',
  STORAGE_QUOTA: 'Browser storage is full. No changes were saved.',
  STORAGE_ERROR: 'A local storage error occurred. No changes were saved.',
  DATABASE_CORRUPT:
    'Local snapshot metadata is inconsistent. Delete all local data and import again.',
  INVALID_REQUEST: 'The request was rejected.',
  FORBIDDEN: 'The request was not allowed.',
  UNKNOWN_ERROR: 'An unexpected error occurred. No changes were saved.'
});

/**
 * Return a fixed, user-safe message for a known error code. Unknown codes
 * (including strings that might contain markup or raw error details) are
 * deliberately mapped to a generic message.
 *
 * @param {unknown} code
 * @returns {string}
 */
export function describeError(code) {
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(USER_FACING_ERRORS, code)) {
    return USER_FACING_ERRORS[code];
  }
  return USER_FACING_ERRORS.UNKNOWN_ERROR;
}

export function isKnownErrorCode(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(USER_FACING_ERRORS, code);
}
