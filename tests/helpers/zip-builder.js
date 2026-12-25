/**
 * Synthetic ZIP builder for tests. Produces standards-shaped archives with
 * optional deliberate defects so every preflight rule can be exercised without
 * committing binary fixtures.
 */
import { deflateRawSync } from 'node:zlib';
import { crc32 } from '../../src/importer/zip-importer.js';

const encoder = new TextEncoder();

export function toBytes(data) {
  if (typeof data === 'string') return encoder.encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError('Unsupported entry data');
}

/**
 * @param {Array<Record<string, any>>} entries
 * @param {{ comment?: string, eocd?: Record<string, number>, central?: Record<string, number> }} [options]
 * @returns {Buffer}
 */
export function buildZip(entries, options = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const offsets = [];

  for (const entry of entries) {
    const name = entry.name;
    const data = entry.data === undefined ? new Uint8Array(0) : toBytes(entry.data);
    const method = entry.method ?? 0;
    const flags = entry.flags ?? 0;
    const crc = entry.crc32 ?? crc32(data);
    const compressed =
      entry.compressedData !== undefined
        ? toBytes(entry.compressedData)
        : method === 8
          ? deflateRawSync(data)
          : data;
    const compressedSize = entry.compressedSize ?? compressed.length;
    const uncompressedSize = entry.uncompressedSize ?? data.length;

    offsets.push(offset);
    if (entry.skipLocal) continue;

    const localNameBytes = entry.localNameBytes ?? encoder.encode(entry.localName ?? name);
    const localExtra = entry.localExtra ? toBytes(entry.localExtra) : new Uint8Array(0);
    const localFlags = entry.localFlags ?? flags;
    const localMethod = entry.localMethod ?? method;
    const localCrc = entry.localCrc32 ?? crc;
    const localCompressedSize = entry.localCompressedSize ?? compressedSize;
    const localUncompressedSize = entry.localUncompressedSize ?? uncompressedSize;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(entry.versionNeeded ?? 20, 4);
    local.writeUInt16LE(localFlags, 6);
    local.writeUInt16LE(localMethod, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(localCrc >>> 0, 14);
    local.writeUInt32LE(localCompressedSize >>> 0, 18);
    local.writeUInt32LE(localUncompressedSize >>> 0, 22);
    local.writeUInt16LE(localNameBytes.length, 26);
    local.writeUInt16LE(localExtra.length, 28);

    localParts.push(local, Buffer.from(localNameBytes), Buffer.from(localExtra), Buffer.from(compressed));
    offset += local.length + localNameBytes.length + localExtra.length + compressed.length;
  }

  const centralStart = offset;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const nameBytes = entry.nameBytes ?? encoder.encode(entry.name);
    const data = entry.data === undefined ? new Uint8Array(0) : toBytes(entry.data);
    const method = entry.method ?? 0;
    const flags = entry.flags ?? 0;
    const crc = entry.crc32 ?? crc32(data);
    const compressed =
      entry.compressedData !== undefined
        ? toBytes(entry.compressedData)
        : method === 8
          ? deflateRawSync(data)
          : data;
    const compressedSize = entry.compressedSize ?? compressed.length;
    const uncompressedSize = entry.uncompressedSize ?? data.length;
    const centralExtra = entry.centralExtra ? toBytes(entry.centralExtra) : new Uint8Array(0);
    const centralComment = entry.comment ? encoder.encode(entry.comment) : new Uint8Array(0);
    const localHeaderOffset =
      entry.localHeaderOffset !== undefined
        ? entry.localHeaderOffset
        : entry.reuseLocalOf !== undefined
          ? offsets[entry.reuseLocalOf]
          : offsets[index];

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.versionMadeBy ?? 20, 4);
    central.writeUInt16LE(entry.versionNeeded ?? 20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(compressedSize >>> 0, 20);
    central.writeUInt32LE(uncompressedSize >>> 0, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt16LE(centralComment.length, 32);
    central.writeUInt16LE(entry.diskStart ?? 0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((entry.externalAttributes ?? 0) >>> 0, 38);
    central.writeUInt32LE(localHeaderOffset >>> 0, 42);

    centralParts.push(
      central,
      Buffer.from(nameBytes),
      Buffer.from(centralExtra),
      Buffer.from(centralComment)
    );
  }

  const centralBuffer = Buffer.concat(centralParts);
  const commentBytes = options.comment ? encoder.encode(options.comment) : new Uint8Array(0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.eocd?.diskNumber ?? 0, 4);
  eocd.writeUInt16LE(options.eocd?.centralDirectoryDisk ?? 0, 6);
  eocd.writeUInt16LE(options.eocd?.entriesOnDisk ?? entries.length, 8);
  eocd.writeUInt16LE(options.eocd?.entriesTotal ?? entries.length, 10);
  eocd.writeUInt32LE((options.eocd?.centralDirectorySize ?? centralBuffer.length) >>> 0, 12);
  eocd.writeUInt32LE((options.eocd?.centralDirectoryOffset ?? centralStart) >>> 0, 16);
  eocd.writeUInt16LE(options.eocd?.commentLength ?? commentBytes.length, 20);

  return Buffer.concat([
    ...localParts,
    centralBuffer,
    eocd,
    Buffer.from(commentBytes)
  ]);
}

export function followerEntry(username) {
  return {
    title: '',
    media_list_data: [],
    string_list_data: [
      {
        href: `https://www.instagram.com/${username}`,
        value: username,
        timestamp: 1700000000
      }
    ]
  };
}

export function followersJson(usernames) {
  return JSON.stringify(usernames.map((username) => followerEntry(username)));
}

export function zipWithFollowers(files, extraEntries = [], options = {}) {
  const entries = Object.entries(files).map(([name, content]) => ({
    name,
    data: typeof content === 'string' ? content : JSON.stringify(content),
    method: 8
  }));
  return buildZip([...entries, ...extraEntries], options);
}

export function toArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}
