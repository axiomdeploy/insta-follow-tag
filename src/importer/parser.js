import { IMPORT_LIMITS } from '../utils/constants.js';
import { ImportError } from '../utils/errors.js';
import { isPlainRecord } from '../utils/messages.js';
import {
  isValidUsername,
  normalizeUsername,
  usernameFromExportHref
} from '../utils/username.js';

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * Scan JSON text for bracket/brace nesting before calling JSON.parse. This
 * stops deeply nested arrays or objects from becoming an expensive parser
 * workload. Quotes and escapes are handled so brackets inside strings do not
 * count.
 *
 * @param {string} text
 * @param {number} maxDepth
 */
export function assertJsonDepth(text, maxDepth = IMPORT_LIMITS.maxJsonDepth) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (code === 0x5c) {
        escaped = true;
      } else if (code === 0x22) {
        inString = false;
      }
      continue;
    }
    if (code === 0x22) {
      inString = true;
    } else if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth > maxDepth) throw new ImportError('JSON_TOO_DEEP');
    } else if (code === 0x7d || code === 0x5d) {
      depth -= 1;
      if (depth < 0) return;
    }
  }
}

function candidateFromRecord(entry, item) {
  // Older exports store the username in `value`. Empty value strings appear in
  // some exports, in which case the username is checked in `title`, then the
  // profile `href` is used as a last resort. Non-string values fail closed.
  if (hasOwn(item, 'value')) {
    if (typeof item.value === 'string') {
      if (item.value.trim() !== '') return normalizeUsername(item.value);
    } else if (item.value !== null && item.value !== undefined) {
      return null;
    }
  }

  if (hasOwn(entry, 'title')) {
    if (typeof entry.title === 'string') {
      if (entry.title.trim() !== '') return normalizeUsername(entry.title);
    } else if (entry.title !== null && entry.title !== undefined) {
      return null;
    }
  }

  if (hasOwn(item, 'href')) {
    if (typeof item.href === 'string') {
      if (item.href.trim() !== '') {
        const fromHref = usernameFromExportHref(item.href);
        return fromHref && isValidUsername(fromHref) ? fromHref : null;
      }
    } else if (item.href !== null && item.href !== undefined) {
      return null;
    }
  }

  return null;
}

/**
 * Parse one `followers_<digits>.json` document.
 *
 * Supported documented follower export shapes:
 *   1. A bare array of entries with a `string_list_data` array.
 *   2. An object wrapping the same array in `relationships_followers`.
 *
 * An object wrapped in `relationships_following` is rejected as unsupported,
 * as is any other top-level shape. Malformed individual records inside an
 * otherwise recognized list are counted as invalid instead of being silently
 * accepted.
 *
 * @param {string} text
 * @param {typeof IMPORT_LIMITS} [limits]
 * @returns {{ valid: string[], recordsRead: number, invalidSkipped: number }}
 */
export function parseFollowerJson(text, limits = IMPORT_LIMITS) {
  if (typeof text !== 'string') throw new ImportError('MALFORMED_JSON');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.trim() === '') throw new ImportError('MALFORMED_JSON');

  assertJsonDepth(text, limits.maxJsonDepth);

  let root;
  try {
    root = JSON.parse(text);
  } catch {
    throw new ImportError('MALFORMED_JSON');
  }

  let entries;
  if (Array.isArray(root)) {
    entries = root;
  } else if (
    isPlainRecord(root) &&
    hasOwn(root, 'relationships_followers') &&
    Array.isArray(root.relationships_followers) &&
    !hasOwn(root, 'relationships_following')
  ) {
    entries = root.relationships_followers;
  } else {
    throw new ImportError('UNSUPPORTED_EXPORT_FORMAT');
  }

  if (entries.length > limits.maxFollowerRecords) throw new ImportError('TOO_MANY_RECORDS');

  const valid = [];
  let recordsRead = 0;
  let invalidSkipped = 0;
  let recognizedEntries = 0;

  for (const entry of entries) {
    if (!isPlainRecord(entry) || !Array.isArray(entry.string_list_data)) {
      recordsRead += 1;
      invalidSkipped += 1;
      if (recordsRead > limits.maxFollowerRecords) throw new ImportError('TOO_MANY_RECORDS');
      continue;
    }
    recognizedEntries += 1;
    const dataItems = entry.string_list_data;
    if (dataItems.length === 0) {
      recordsRead += 1;
      invalidSkipped += 1;
      if (recordsRead > limits.maxFollowerRecords) throw new ImportError('TOO_MANY_RECORDS');
      continue;
    }
    for (const item of dataItems) {
      recordsRead += 1;
      if (recordsRead > limits.maxFollowerRecords) throw new ImportError('TOO_MANY_RECORDS');
      if (!isPlainRecord(item)) {
        invalidSkipped += 1;
        continue;
      }
      const username = candidateFromRecord(entry, item);
      if (username === null || !isValidUsername(username)) {
        invalidSkipped += 1;
      } else {
        valid.push(username);
      }
    }
  }

  if (entries.length > 0 && recognizedEntries === 0) {
    throw new ImportError('UNSUPPORTED_EXPORT_FORMAT');
  }

  return { valid, recordsRead, invalidSkipped };
}
