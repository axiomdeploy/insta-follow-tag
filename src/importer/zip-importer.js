import { IMPORT_LIMITS } from '../utils/constants.js';
import { ImportError } from '../utils/errors.js';
import { asUint8Array, preflightZip } from './zip-preflight.js';
import { parseFollowerJson } from './parser.js';

const ALLOWED_ZIP_TYPES = new Set([
  '',
  'application/zip',
  'application/x-zip-compressed',
  'application/x-zip',
  'application/octet-stream'
]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Validate file metadata from a browser File object before reading any bytes.
 *
 * @param {{ name?: unknown, type?: unknown, size?: unknown }} file
 * @param {typeof IMPORT_LIMITS} [limits]
 */
export function validateFileSelection(file, limits = IMPORT_LIMITS) {
  if (!file || typeof file !== 'object') throw new ImportError('UNSUPPORTED_FILE_TYPE');
  const name = typeof file.name === 'string' ? file.name : '';
  const type = typeof file.type === 'string' ? file.type.toLowerCase() : '';
  if (name.length === 0 || name.length > 255 || !/\.zip$/i.test(name)) {
    throw new ImportError('UNSUPPORTED_FILE_TYPE');
  }
  if (!ALLOWED_ZIP_TYPES.has(type)) {
    throw new ImportError('UNSUPPORTED_FILE_TYPE');
  }
  if (!Number.isSafeInteger(file.size) || file.size < 0) {
    throw new ImportError('INVALID_ZIP');
  }
  if (file.size > limits.maxArchiveBytes) throw new ImportError('FILE_TOO_LARGE');
  if (file.size === 0) throw new ImportError('INVALID_ZIP');
}

/**
 * Decode strict UTF-8 for a follower file.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function decodeFollowerFile(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ImportError('MALFORMED_JSON');
  }
}

/**
 * Validate and parse an Instagram export ZIP entirely in memory.
 *
 * The archive is preflighted before JSZip is called. Only
 * `followers_<digits>.json` files are decompressed, checksum-verified and
 * parsed; every other archive member is ignored after path validation.
 * Nothing is extracted to disk.
 *
 * @param {ArrayBuffer | ArrayBufferView} input
 * @param {{
 *   JSZip: { loadAsync: Function },
 *   limits?: typeof IMPORT_LIMITS,
 *   onPhase?: (phase: 'validating' | 'parsing') => void
 * }} options
 * @returns {Promise<{
 *   usernames: string[],
 *   report: { filesProcessed: number, recordsRead: number, imported: number, duplicates: number, invalidSkipped: number }
 * }>}
 */
export async function parseExportZip(input, options) {
  const limits = options?.limits ?? IMPORT_LIMITS;
  const JSZip = options?.JSZip;
  const onPhase = typeof options?.onPhase === 'function' ? options.onPhase : () => {};
  if (!JSZip || typeof JSZip.loadAsync !== 'function') {
    throw new ImportError('UNKNOWN_ERROR');
  }

  // 1. Structural/limit validation before any decompression.
  onPhase('validating');
  const preflight = preflightZip(input, limits);
  const bytes = asUint8Array(input);

  // 2. Load the container with JSZip only after preflight passed. CRC checks
  //    are performed manually below on the handful of follower files.
  onPhase('parsing');
  let zip;
  try {
    zip = await JSZip.loadAsync(bytes, { checkCRC32: false, createFolders: false });
  } catch {
    throw new ImportError('INVALID_ZIP');
  }

  const seen = new Set();
  const usernames = [];
  let recordsRead = 0;
  let duplicates = 0;
  let invalidSkipped = 0;

  for (const info of preflight.followerFiles) {
    const file = zip.file(info.name);
    if (!file) throw new ImportError('CORRUPT_ENTRY');

    let fileBytes;
    try {
      fileBytes = await file.async('uint8array');
    } catch {
      throw new ImportError('CORRUPT_ENTRY');
    }
    if (!(fileBytes instanceof Uint8Array) || fileBytes.byteLength !== info.uncompressedSize) {
      throw new ImportError('CORRUPT_ENTRY');
    }
    if (crc32(fileBytes) !== info.crc32) throw new ImportError('CRC_MISMATCH');

    const parsed = parseFollowerJson(decodeFollowerFile(fileBytes), limits);
    recordsRead += parsed.recordsRead;
    if (recordsRead > limits.maxFollowerRecords) throw new ImportError('TOO_MANY_RECORDS');
    invalidSkipped += parsed.invalidSkipped;

    for (const username of parsed.valid) {
      if (seen.has(username)) {
        duplicates += 1;
      } else {
        seen.add(username);
        usernames.push(username);
        if (usernames.length > limits.maxFollowers) throw new ImportError('TOO_MANY_FOLLOWERS');
      }
    }
  }

  const report = {
    filesProcessed: preflight.followerFiles.length,
    recordsRead,
    imported: usernames.length,
    duplicates,
    invalidSkipped
  };

  return { usernames, report };
}

/**
 * Parse an already-loaded ZIP for tooling/tests when no JSZip global exists.
 * The extension importer passes `window.JSZip` explicitly.
 */
export { preflightZip };
