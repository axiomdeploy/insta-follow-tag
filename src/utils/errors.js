import { describeError, isKnownErrorCode } from './constants.js';

/**
 * Error carrying a fixed, user-safe code. Never pass raw error messages or
 * imported content into this class.
 */
export class AppError extends Error {
  /**
   * @param {string} code
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, options = {}) {
    const safeCode = typeof code === 'string' ? code : 'UNKNOWN_ERROR';
    super(describeError(safeCode));
    this.name = 'AppError';
    this.code = safeCode;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export class ImportError extends AppError {
  /**
   * @param {string} code
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, options = {}) {
    super(code, options);
    this.name = 'ImportError';
  }
}

export class StorageError extends AppError {
  /**
   * @param {string} code
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, options = {}) {
    super(code, options);
    this.name = 'StorageError';
  }
}

/**
 * Convert any thrown value into a known, safe code. Only `AppError` codes are
 * trusted; arbitrary error messages are never returned.
 *
 * @param {unknown} error
 * @param {string} [fallback]
 * @returns {string}
 */
export function safeErrorCode(error, fallback = 'UNKNOWN_ERROR') {
  if (error && typeof error === 'object' && typeof error.code === 'string' && isKnownErrorCode(error.code)) {
    return error.code;
  }
  return isKnownErrorCode(fallback) ? fallback : 'UNKNOWN_ERROR';
}

/**
 * Map an IndexedDB/DOM exception to a safe storage error.
 *
 * @param {unknown} error
 * @returns {StorageError}
 */
export function mapStorageError(error) {
  if (error instanceof StorageError) {
    return error;
  }
  const name = error && typeof error === 'object' && typeof error.name === 'string' ? error.name : '';
  if (name === 'QuotaExceededError') {
    return new StorageError('STORAGE_QUOTA', { cause: error });
  }
  if (name === 'InvalidStateError' || name === 'UnknownError' || name === 'DatabaseClosedError') {
    return new StorageError('STORAGE_UNAVAILABLE', { cause: error });
  }
  if (name === 'VersionError' || name === 'ConstraintError' || name === 'DataError') {
    return new StorageError('DATABASE_CORRUPT', { cause: error });
  }
  return new StorageError('STORAGE_ERROR', { cause: error });
}
