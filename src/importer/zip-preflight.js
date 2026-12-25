import { IMPORT_LIMITS } from '../utils/constants.js';
import { ImportError } from '../utils/errors.js';

const SIG_LOCAL_FILE = 0x04034b50;
const SIG_CENTRAL_FILE = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_PATCHED_DATA = 0x0020;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_CENTRAL_DIRECTORY_ENCRYPTION = 0x2000;

// Control and bidirectional override characters are never valid in archive
// member names and can be used to disguise executable or traversal paths.
// eslint-disable-next-line no-control-regex
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/**
 * @param {ArrayBuffer | ArrayBufferView} input
 * @returns {Uint8Array}
 */
export function asUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new ImportError('INVALID_ZIP');
}

function decodeEntryName(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ImportError('UNSAFE_PATH');
  }
}

/**
 * Validate one archive member name before any decompression. Backslashes,
 * absolute/drive paths, traversal segments, encoded traversal, control and
 * bidi characters and over-long/deep paths are rejected.
 *
 * @param {string} name
 * @param {typeof IMPORT_LIMITS} limits
 */
export function validateEntryName(name, limits = IMPORT_LIMITS) {
  if (typeof name !== 'string' || name.length === 0 || name.length > limits.maxPathLength) {
    throw new ImportError('UNSAFE_PATH');
  }
  if (name.startsWith('/') || name.includes('\\') || name.includes(':') || CONTROL_OR_BIDI.test(name)) {
    throw new ImportError('UNSAFE_PATH');
  }
  const isDirectory = name.endsWith('/');
  const body = isDirectory ? name.slice(0, -1) : name;
  if (body.length === 0) throw new ImportError('UNSAFE_PATH');
  const segments = body.split('/');
  if (segments.length === 0 || segments.length > limits.maxPathDepth) {
    throw new ImportError('UNSAFE_PATH');
  }
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new ImportError('UNSAFE_PATH');
    }
    let decoded = segment;
    for (let pass = 0; pass < 2; pass += 1) {
      if (!decoded.includes('%')) break;
      try {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      } catch {
        // A stray percent sign is harmless inside one path segment; the name
        // still has to pass the regex checks on the relevant file below.
        break;
      }
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      throw new ImportError('UNSAFE_PATH');
    }
  }
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/**
 * Parse and strictly validate the ZIP container before JSZip is invoked.
 *
 * JSZip only sees archives that pass this preflight:
 *  - single-disk, non-ZIP64 archive within the compressed-size limit
 *  - bounded entry count, path depth/length, and total uncompressed size
 *  - bounded per-entry uncompressed size and compression ratio
 *  - no encryption, symlinks, patched data or unsupported methods
 *  - local header and central directory agree on names, methods and flags
 *  - non-overlapping entry payload ranges inside the file
 *  - at least one `followers_<digits>.json` file
 *
 * @param {ArrayBuffer | ArrayBufferView} input
 * @param {typeof IMPORT_LIMITS} [limits]
 */
export function preflightZip(input, limits = IMPORT_LIMITS) {
  let bytes;
  try {
    bytes = asUint8Array(input);
  } catch {
    throw new ImportError('INVALID_ZIP');
  }
  const length = bytes.byteLength;
  if (length > limits.maxArchiveBytes) throw new ImportError('ARCHIVE_TOO_LARGE');
  if (length < 22) throw new ImportError('INVALID_ZIP');

  const view = new DataView(bytes.buffer, bytes.byteOffset, length);

  // End of central directory record. The comment can contain signature-like
  // bytes, so only accept a record whose comment length ends exactly at EOF.
  let eocdOffset = -1;
  const earliest = Math.max(0, length - 22 - 0xffff);
  for (let offset = length - 22; offset >= earliest; offset -= 1) {
    if (view.getUint32(offset, true) === SIG_EOCD) {
      const commentLength = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLength === length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new ImportError('INVALID_ZIP');

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDirectoryDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const entriesTotal = view.getUint16(eocdOffset + 10, true);
  const centralDirectorySize = view.getUint32(eocdOffset + 12, true);
  const centralDirectoryOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || centralDirectoryDisk !== 0 || entriesOnDisk !== entriesTotal) {
    throw new ImportError('UNSUPPORTED_ZIP_FEATURE');
  }
  if (
    entriesOnDisk === 0xffff ||
    entriesTotal === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff
  ) {
    throw new ImportError('UNSUPPORTED_ZIP_FEATURE');
  }
  if (entriesTotal > limits.maxEntries) throw new ImportError('TOO_MANY_ENTRIES');
  if (
    centralDirectoryOffset > length ||
    centralDirectorySize > length ||
    centralDirectoryOffset + centralDirectorySize > length ||
    centralDirectoryOffset + centralDirectorySize !== eocdOffset
  ) {
    throw new ImportError('INVALID_ZIP');
  }

  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  const entries = [];
  const names = new Set();
  let cursor = centralDirectoryOffset;
  let totalUncompressedBytes = 0;

  for (let index = 0; index < entriesTotal; index += 1) {
    if (cursor + 46 > centralDirectoryEnd) throw new ImportError('INVALID_ZIP');
    if (view.getUint32(cursor, true) !== SIG_CENTRAL_FILE) throw new ImportError('INVALID_ZIP');

    const versionMadeBy = view.getUint16(cursor + 4, true);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc32 = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const diskStart = view.getUint16(cursor + 34, true);
    const externalAttributes = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      diskStart === 0xffff
    ) {
      throw new ImportError('UNSUPPORTED_ZIP_FEATURE');
    }
    if (diskStart !== 0) throw new ImportError('UNSUPPORTED_ZIP_FEATURE');
    if (nameLength === 0) throw new ImportError('INVALID_ZIP');

    const centralHeaderEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (centralHeaderEnd > centralDirectoryEnd) throw new ImportError('INVALID_ZIP');

    const flagsCheck =
      flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION | FLAG_CENTRAL_DIRECTORY_ENCRYPTION);
    if (flagsCheck !== 0) throw new ImportError('ENCRYPTED_ARCHIVE');
    if ((flags & FLAG_PATCHED_DATA) !== 0) throw new ImportError('UNSUPPORTED_ZIP_FEATURE');
    if (method !== 0 && method !== 8) throw new ImportError('UNSUPPORTED_ZIP_FEATURE');

    const nameStart = cursor + 46;
    const nameBytes = bytes.subarray(nameStart, nameStart + nameLength);
    const name = decodeEntryName(nameBytes);
    validateEntryName(name, limits);

    if (names.has(name)) throw new ImportError('DUPLICATE_ENTRY');
    names.add(name);

    // Unix symlinks are rejected even though this importer never extracts to
    // the filesystem; no legitimate Instagram export needs them.
    const hostSystem = versionMadeBy >> 8;
    const unixMode = (externalAttributes >>> 16) & 0xffff;
    if (hostSystem === 3 && (unixMode & 0xf000) === 0xa000) {
      throw new ImportError('UNSAFE_PATH');
    }

    const isDirectory = name.endsWith('/');
    if (isDirectory) {
      if (uncompressedSize !== 0 || compressedSize !== 0) throw new ImportError('CORRUPT_ENTRY');
    } else {
      if (uncompressedSize > limits.maxEntryUncompressedBytes) {
        throw new ImportError('ENTRY_TOO_LARGE');
      }
      if (method === 8 && compressedSize === 0 && uncompressedSize > 0) {
        throw new ImportError('CORRUPT_ENTRY');
      }
      if (method === 0 && compressedSize !== uncompressedSize) {
        throw new ImportError('CORRUPT_ENTRY');
      }
      if (uncompressedSize >= limits.compressionRatioCheckMinBytes) {
        if (compressedSize === 0 || uncompressedSize / compressedSize > limits.maxCompressionRatio) {
          throw new ImportError('SUSPICIOUS_COMPRESSION_RATIO');
        }
      }
      totalUncompressedBytes += uncompressedSize;
      if (totalUncompressedBytes > limits.maxTotalUncompressedBytes) {
        throw new ImportError('ARCHIVE_TOO_LARGE_UNCOMPRESSED');
      }
    }

    // Local file header must be in range and agree with the central directory.
    if (localHeaderOffset + 30 > centralDirectoryOffset) throw new ImportError('INVALID_ZIP');
    if (view.getUint32(localHeaderOffset, true) !== SIG_LOCAL_FILE) {
      throw new ImportError('INVALID_ZIP');
    }
    const localFlags = view.getUint16(localHeaderOffset + 6, true);
    const localMethod = view.getUint16(localHeaderOffset + 8, true);
    const localNameLength = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLength = view.getUint16(localHeaderOffset + 28, true);

    if (
      localFlags &
      (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION | FLAG_CENTRAL_DIRECTORY_ENCRYPTION)
    ) {
      throw new ImportError('ENCRYPTED_ARCHIVE');
    }
    if ((localFlags & FLAG_PATCHED_DATA) !== 0) throw new ImportError('UNSUPPORTED_ZIP_FEATURE');
    if (localMethod !== method || localNameLength !== nameLength) {
      throw new ImportError('INVALID_ZIP');
    }
    const localNameStart = localHeaderOffset + 30;
    const localNameEnd = localNameStart + localNameLength;
    if (localNameEnd > centralDirectoryOffset) throw new ImportError('INVALID_ZIP');
    if (!bytesEqual(nameBytes, bytes.subarray(localNameStart, localNameEnd))) {
      throw new ImportError('INVALID_ZIP');
    }

    const dataStart = localNameEnd + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > centralDirectoryOffset || dataEnd > centralDirectoryOffset) {
      throw new ImportError('INVALID_ZIP');
    }

    const basename = name.slice(name.lastIndexOf('/') + 1);
    entries.push({
      name,
      basename,
      isDirectory,
      method,
      flags,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataStart,
      dataEnd
    });
    cursor = centralHeaderEnd;
  }

  if (cursor !== centralDirectoryEnd) throw new ImportError('INVALID_ZIP');

  // Reject overlapping payloads. Data descriptors may follow a payload and
  // are not included in compressedSize, so only payload ranges are compared.
  const payloadEntries = entries
    .filter((entry) => !entry.isDirectory && entry.compressedSize > 0)
    .sort((a, b) => a.dataStart - b.dataStart);
  for (let index = 1; index < payloadEntries.length; index += 1) {
    if (payloadEntries[index].dataStart < payloadEntries[index - 1].dataEnd) {
      throw new ImportError('CORRUPT_ENTRY');
    }
  }

  const followerFiles = entries
    .filter((entry) => !entry.isDirectory && /^followers_\d+\.json$/i.test(entry.basename))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  if (followerFiles.length === 0) throw new ImportError('NO_FOLLOWER_FILES');

  return {
    archiveBytes: length,
    totalUncompressedBytes,
    entries,
    followerFiles
  };
}
