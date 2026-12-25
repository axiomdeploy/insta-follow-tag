import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { IMPORT_LIMITS } from '../src/utils/constants.js';
import { assertJsonDepth, parseFollowerJson } from '../src/importer/parser.js';
import { crc32, parseExportZip, validateFileSelection } from '../src/importer/zip-importer.js';
import { preflightZip, validateEntryName } from '../src/importer/zip-preflight.js';
import {
  buildZip,
  followerEntry,
  followersJson,
  toArrayBuffer,
  zipWithFollowers
} from './helpers/zip-builder.js';

const KiB = 1024;

function limitsWith(overrides) {
  return { ...IMPORT_LIMITS, ...overrides };
}

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

async function expectRejectCode(fn, code) {
  await assert.rejects(fn, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

function validFollowerZip(files, extra = [], options = {}) {
  return zipWithFollowers(files, extra, options);
}

test('crc32 matches the standard check vector', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test('assertJsonDepth counts nesting outside strings only', () => {
  assert.doesNotThrow(() => assertJsonDepth('{"a":[1,2,{"b":3}]}', 4));
  assert.doesNotThrow(() => assertJsonDepth('{"a":"[[[[[[[[[[[[[[[[[[[[["}', 2));
  assert.doesNotThrow(() => assertJsonDepth('{"a":"\\"[[[[["}', 2));
  expectCode(() => assertJsonDepth('[[[[[', 4), 'JSON_TOO_DEEP');
  expectCode(() => assertJsonDepth('{"a":{"b":{"c":1}}}', 2), 'JSON_TOO_DEEP');
});

test('parseFollowerJson reads the documented bare array shape and counts invalid records', () => {
  const entries = [
    followerEntry('alice'),
    { title: 'Bob', string_list_data: [{ href: 'https://www.instagram.com/bob', value: '' }] },
    { title: '', string_list_data: [{ href: 'https://www.instagram.com/_u/carol', value: '' }] },
    { title: 'dave', string_list_data: [{ value: null, href: 'https://www.instagram.com/dave' }] },
    { title: 'bad name', string_list_data: [{ value: 'bad name' }] },
    { title: 'x', string_list_data: [{ value: 123 }] },
    { title: 'nope' },
    { title: 'empty', string_list_data: [] },
    { title: 'multi', string_list_data: [{ value: 'eve' }, { value: '@Frank' }] }
  ];
  const parsed = parseFollowerJson(JSON.stringify(entries));
  assert.deepEqual(parsed.valid, ['alice', 'bob', 'carol', 'dave', 'eve', 'frank']);
  assert.equal(parsed.recordsRead, 10);
  assert.equal(parsed.invalidSkipped, 4);
  assert.equal(parsed.valid.length + parsed.invalidSkipped, parsed.recordsRead);
});

test('parseFollowerJson accepts the relationships_followers wrapper and BOM', () => {
  const text = `\ufeff${JSON.stringify({ relationships_followers: [followerEntry('zoe')] })}`;
  const parsed = parseFollowerJson(text);
  assert.deepEqual(parsed.valid, ['zoe']);
  assert.equal(parsed.recordsRead, 1);
  assert.equal(parsed.invalidSkipped, 0);
});

test('parseFollowerJson accepts an empty follower array', () => {
  assert.deepEqual(parseFollowerJson('[]'), { valid: [], recordsRead: 0, invalidSkipped: 0 });
  assert.deepEqual(parseFollowerJson('{"relationships_followers":[]}'), {
    valid: [],
    recordsRead: 0,
    invalidSkipped: 0
  });
});

test('parseFollowerJson rejects following wrappers and unknown structures', () => {
  const cases = [
    JSON.stringify({ relationships_following: [followerEntry('alice')] }),
    JSON.stringify({ relationships_followers: [], relationships_following: [] }),
    JSON.stringify({ followers: [followerEntry('alice')] }),
    JSON.stringify({ data: [] }),
    JSON.stringify([{ title: 'alice' }, { foo: 'bar' }]),
    JSON.stringify({ relationships_followers: 'nope' }),
    JSON.stringify('just a string'),
    JSON.stringify(42),
    JSON.stringify(null)
  ];
  for (const text of cases) {
    expectCode(() => parseFollowerJson(text), 'UNSUPPORTED_EXPORT_FORMAT');
  }
});

test('parseFollowerJson rejects malformed JSON, empty input and deep nesting', () => {
  for (const text of ['', '   ', '\ufeff', '{', '[{"value":}]', 'not json']) {
    expectCode(() => parseFollowerJson(text), 'MALFORMED_JSON');
  }
  expectCode(() => parseFollowerJson(null), 'MALFORMED_JSON');

  const deep = `${'['.repeat(20)}${']'.repeat(20)}`;
  expectCode(() => parseFollowerJson(deep), 'JSON_TOO_DEEP');

  const deepInRecord = JSON.stringify([
    { title: 'x', string_list_data: [{ value: 'alice' }], extra: JSON.parse(deep) }
  ]);
  expectCode(() => parseFollowerJson(deepInRecord), 'JSON_TOO_DEEP');
});

test('parseFollowerJson skips reserved names and enforces the record limit', () => {
  const parsed = parseFollowerJson(
    JSON.stringify([
      { title: 'x', string_list_data: [{ value: 'explore' }] },
      { title: 'x', string_list_data: [{ value: 'alice' }] }
    ])
  );
  assert.deepEqual(parsed.valid, ['alice']);
  assert.equal(parsed.invalidSkipped, 1);

  const three = JSON.stringify([followerEntry('a'), followerEntry('b'), followerEntry('c')]);
  expectCode(() => parseFollowerJson(three, limitsWith({ maxFollowerRecords: 2 })), 'TOO_MANY_RECORDS');

  const multi = JSON.stringify([
    { title: 'x', string_list_data: [{ value: 'a' }, { value: 'b' }, { value: 'c' }] }
  ]);
  expectCode(() => parseFollowerJson(multi, limitsWith({ maxFollowerRecords: 2 })), 'TOO_MANY_RECORDS');
});

test('validateFileSelection checks extension, MIME type and size', () => {
  assert.doesNotThrow(() =>
    validateFileSelection({ name: 'export.zip', type: 'application/zip', size: 100 })
  );
  assert.doesNotThrow(() => validateFileSelection({ name: 'EXPORT.ZIP', type: '', size: 1 }));
  assert.doesNotThrow(() =>
    validateFileSelection({ name: 'export.zip', type: 'application/x-zip-compressed', size: 1 })
  );
  assert.doesNotThrow(() =>
    validateFileSelection({ name: 'export.zip', type: 'application/octet-stream', size: 1 })
  );

  for (const file of [
    null,
    {},
    { name: 'export.json', type: 'application/json', size: 10 },
    { name: 'export.zip.exe', type: 'application/zip', size: 10 },
    { name: '', type: 'application/zip', size: 10 },
    { name: `${'a'.repeat(252)}.zip`, type: 'application/zip', size: 10 },
    { name: 'export.zip', type: 'text/html', size: 10 },
    { name: 'export.zip', type: 'application/zip', size: 0 },
    { name: 'export.zip', type: 'application/zip', size: -1 },
    { name: 'export.zip', type: 'application/zip', size: Number.NaN }
  ]) {
    expectCode(() => validateFileSelection(file), file?.size === 0 || file?.size === -1 || Number.isNaN(file?.size) ? 'INVALID_ZIP' : 'UNSUPPORTED_FILE_TYPE');
  }
  expectCode(
    () => validateFileSelection({ name: 'export.zip', type: 'application/zip', size: IMPORT_LIMITS.maxArchiveBytes + 1 }),
    'FILE_TOO_LARGE'
  );
});

test('preflightZip accepts a valid archive and selects only followers_<digits>.json', () => {
  const zip = buildZip(
    [
      { name: 'connections/', data: '', method: 0 },
      { name: 'connections/followers_and_following/followers_2.json', data: followersJson(['bob']), method: 8 },
      { name: 'connections/followers_and_following/followers_1.json', data: followersJson(['alice']), method: 8 },
      { name: 'connections/followers_and_following/following.json', data: '{}', method: 8 },
      { name: 'connections/followers_and_following/followers_.json', data: '[]', method: 8 },
      { name: 'connections/followers_and_following/my_followers_1.json', data: '[]', method: 8 },
      { name: 'café/followers_10.JSON', data: '[]', method: 8 }
    ],
    { comment: 'synthetic export' }
  );
  const result = preflightZip(toArrayBuffer(zip));
  assert.deepEqual(
    result.followerFiles.map((entry) => entry.name),
    [
      'café/followers_10.JSON',
      'connections/followers_and_following/followers_1.json',
      'connections/followers_and_following/followers_2.json'
    ]
  );
  assert.equal(result.entries.length, 7);
  assert.equal(result.archiveBytes, zip.length);
  assert.ok(result.totalUncompressedBytes > 0);
  assert.doesNotThrow(() => preflightZip(new Uint8Array(toArrayBuffer(zip))));
});

test('preflightZip rejects malformed containers and unsupported ZIP features', () => {
  expectCode(() => preflightZip(new Uint8Array(0)), 'INVALID_ZIP');
  expectCode(() => preflightZip(new Uint8Array(21)), 'INVALID_ZIP');
  expectCode(() => preflightZip('not a buffer'), 'INVALID_ZIP');
  expectCode(() => preflightZip(new Uint8Array(IMPORT_LIMITS.maxArchiveBytes + 1)), 'ARCHIVE_TOO_LARGE');

  const valid = validFollowerZip({ 'followers_1.json': followersJson(['alice']) });
  expectCode(() => preflightZip(Buffer.concat([valid, Buffer.from([0])])), 'INVALID_ZIP');
  expectCode(
    () => preflightZip(buildZip([{ name: 'followers_1.json', data: '[]' }], { eocd: { commentLength: 5 } })),
    'INVALID_ZIP'
  );
  expectCode(
    () => preflightZip(buildZip([{ name: 'followers_1.json', data: '[]' }], { eocd: { centralDirectoryOffset: 1 } })),
    'INVALID_ZIP'
  );
  expectCode(
    () => preflightZip(buildZip([{ name: 'followers_1.json', data: '[]' }], { eocd: { centralDirectorySize: 1 } })),
    'INVALID_ZIP'
  );

  const base = [{ name: 'followers_1.json', data: '[]' }];
  expectCode(() => preflightZip(buildZip(base, { eocd: { diskNumber: 1 } })), 'UNSUPPORTED_ZIP_FEATURE');
  expectCode(
    () => preflightZip(buildZip(base, { eocd: { entriesOnDisk: 0, entriesTotal: 1 } })),
    'UNSUPPORTED_ZIP_FEATURE'
  );
  expectCode(() => preflightZip(buildZip(base, { eocd: { entriesTotal: 0xffff } })), 'UNSUPPORTED_ZIP_FEATURE');
  expectCode(
    () => preflightZip(buildZip(base, { eocd: { centralDirectorySize: 0xffffffff } })),
    'UNSUPPORTED_ZIP_FEATURE'
  );
  expectCode(
    () => preflightZip(buildZip([{ name: 'followers_1.json', data: '[]', diskStart: 1 }])),
    'UNSUPPORTED_ZIP_FEATURE'
  );
  expectCode(
    () => preflightZip(buildZip([{ name: 'followers_1.json', data: '[]', compressedSize: 0xffffffff }])),
    'UNSUPPORTED_ZIP_FEATURE'
  );
  expectCode(
    () => preflightZip(buildZip([{ name: 'followers_1.json', data: '[]', uncompressedSize: 0xffffffff }])),
    'UNSUPPORTED_ZIP_FEATURE'
  );
  expectCode(
    () => preflightZip(buildZip([{ name: 'followers_1.json', data: '[]', localHeaderOffset: 0xffffffff }])),
    'UNSUPPORTED_ZIP_FEATURE'
  );
});

test('preflightZip rejects unsafe member names', () => {
  const unsafe = [
    '../followers_1.json',
    'a/../followers_1.json',
    '/followers_1.json',
    'C:/followers_1.json',
    'a\\followers_1.json',
    'a//b/followers_1.json',
    './followers_1.json',
    'a/./followers_1.json',
    'a/%2e%2e/followers_1.json',
    'a/%2E%2E/followers_1.json',
    'a/%2f/b/followers_1.json',
    'a/%5c/b/followers_1.json',
    'a/\u0001/followers_1.json',
    'a/\u202e/followers_1.json',
    'a/\u0000/followers_1.json',
    `${'a/'.repeat(16)}followers_1.json`,
    `${'a'.repeat(500)}/followers_1.json`
  ];
  for (const name of unsafe) {
    expectCode(() => validateEntryName(name), 'UNSAFE_PATH');
    expectCode(() => preflightZip(buildZip([{ name, data: '[]' }])), 'UNSAFE_PATH');
  }
  expectCode(() => validateEntryName(''), 'UNSAFE_PATH');
  expectCode(() => validateEntryName(null), 'UNSAFE_PATH');

  // Invalid UTF-8 in the member name is rejected before decoding.
  expectCode(
    () => preflightZip(buildZip([{ name: 'x', nameBytes: Buffer.from([0xff, 0xfe]), data: '[]' }])),
    'UNSAFE_PATH'
  );

  // A stray percent sign is not traversal and is allowed in an unrelated file.
  assert.doesNotThrow(() => validateEntryName('notes/100% done.txt'));
  assert.doesNotThrow(() => validateEntryName('a/b/followers_1.json'));
});

test('preflightZip rejects duplicate entries', () => {
  const zip = buildZip([
    { name: 'followers_1.json', data: '[]' },
    { name: 'followers_1.json', data: '[]' }
  ]);
  expectCode(() => preflightZip(zip), 'DUPLICATE_ENTRY');
});

test('preflightZip rejects encryption, patched data, unsupported methods and symlinks', () => {
  const base = { name: 'followers_1.json', data: '[]' };
  expectCode(() => preflightZip(buildZip([{ ...base, flags: 0x0001 }])), 'ENCRYPTED_ARCHIVE');
  expectCode(() => preflightZip(buildZip([{ ...base, flags: 0x0040 }])), 'ENCRYPTED_ARCHIVE');
  expectCode(() => preflightZip(buildZip([{ ...base, flags: 0x2000 }])), 'ENCRYPTED_ARCHIVE');
  expectCode(() => preflightZip(buildZip([{ ...base, localFlags: 0x0001 }])), 'ENCRYPTED_ARCHIVE');
  expectCode(() => preflightZip(buildZip([{ ...base, flags: 0x0020 }])), 'UNSUPPORTED_ZIP_FEATURE');
  expectCode(() => preflightZip(buildZip([{ ...base, localFlags: 0x0020 }])), 'UNSUPPORTED_ZIP_FEATURE');
  expectCode(() => preflightZip(buildZip([{ ...base, method: 12 }])), 'UNSUPPORTED_ZIP_FEATURE');

  expectCode(
    () =>
      preflightZip(
        buildZip([
          {
            ...base,
            versionMadeBy: 0x031e,
            externalAttributes: (0o120777 << 16) >>> 0
          }
        ])
      ),
    'UNSAFE_PATH'
  );
  assert.doesNotThrow(() =>
    preflightZip(
      buildZip([
        {
          ...base,
          versionMadeBy: 0x031e,
          externalAttributes: (0o100644 << 16) >>> 0
        }
      ])
    )
  );
});

test('preflightZip enforces entry count, size, total size and compression ratio limits', () => {
  const three = buildZip([
    { name: 'a.txt', data: 'a' },
    { name: 'b.txt', data: 'b' },
    { name: 'followers_1.json', data: '[]' }
  ]);
  expectCode(() => preflightZip(three, limitsWith({ maxEntries: 2 })), 'TOO_MANY_ENTRIES');

  const oversizedEntry = buildZip([
    {
      name: 'followers_1.json',
      data: '[]',
      method: 8,
      uncompressedSize: IMPORT_LIMITS.maxEntryUncompressedBytes + 1
    }
  ]);
  expectCode(() => preflightZip(oversizedEntry), 'ENTRY_TOO_LARGE');

  const twoEntries = buildZip([
    { name: 'a.txt', data: 'a'.repeat(60) },
    { name: 'followers_1.json', data: 'b'.repeat(60) }
  ]);
  expectCode(
    () => preflightZip(twoEntries, limitsWith({ maxTotalUncompressedBytes: 100 })),
    'ARCHIVE_TOO_LARGE_UNCOMPRESSED'
  );

  const zeros = new Uint8Array(70 * KiB);
  const ratioBomb = buildZip([{ name: 'followers_1.json', data: zeros, method: 8 }]);
  expectCode(() => preflightZip(ratioBomb), 'SUSPICIOUS_COMPRESSION_RATIO');

  const smallZeros = buildZip([{ name: 'followers_1.json', data: new Uint8Array(50), method: 8 }]);
  assert.doesNotThrow(() => preflightZip(smallZeros));

  const customRatio = buildZip([{ name: 'followers_1.json', data: new Uint8Array(100), method: 8 }]);
  expectCode(
    () =>
      preflightZip(
        customRatio,
        limitsWith({ compressionRatioCheckMinBytes: 10, maxCompressionRatio: 2 })
      ),
    'SUSPICIOUS_COMPRESSION_RATIO'
  );
});

test('preflightZip rejects inconsistent local headers and payloads', () => {
  const base = { name: 'followers_1.json', data: '[]' };
  expectCode(() => preflightZip(buildZip([{ ...base, localName: 'other.json' }])), 'INVALID_ZIP');
  expectCode(() => preflightZip(buildZip([{ ...base, method: 8, localMethod: 0 }])), 'INVALID_ZIP');
  expectCode(() => preflightZip(buildZip([{ ...base, localHeaderOffset: 10_000 }])), 'INVALID_ZIP');
  expectCode(
    () => preflightZip(buildZip([{ ...base, method: 0, compressedSize: 1 }])),
    'CORRUPT_ENTRY'
  );
  expectCode(
    () =>
      preflightZip(
        buildZip([{ ...base, method: 8, compressedData: Buffer.alloc(0), uncompressedSize: 2 }])
      ),
    'CORRUPT_ENTRY'
  );
  expectCode(
    () => preflightZip(buildZip([{ name: 'dir/', data: 'x' }])),
    'CORRUPT_ENTRY'
  );
});

test('preflightZip rejects overlapping entry payloads', () => {
  // Hand-built layout: entry A's payload spans bytes 35..235 while entry B's
  // local header sits at byte 40 and its payload at 86..88, inside A's range.
  const nameA = Buffer.from('a.txt');
  const nameB = Buffer.from('followers_1.json');
  const dataA = Buffer.alloc(200, 0x41);
  const dataB = Buffer.from('[]');
  const localA = Buffer.alloc(30);
  localA.writeUInt32LE(0x04034b50, 0);
  localA.writeUInt16LE(20, 4);
  localA.writeUInt32LE(crc32(dataA), 14);
  localA.writeUInt32LE(dataA.length, 18);
  localA.writeUInt32LE(dataA.length, 22);
  localA.writeUInt16LE(nameA.length, 26);

  const localB = Buffer.alloc(30);
  localB.writeUInt32LE(0x04034b50, 0);
  localB.writeUInt16LE(20, 4);
  localB.writeUInt32LE(crc32(dataB), 14);
  localB.writeUInt32LE(dataB.length, 18);
  localB.writeUInt32LE(dataB.length, 22);
  localB.writeUInt16LE(nameB.length, 26);

  const body = Buffer.alloc(235, 0x41);
  localA.copy(body, 0);
  nameA.copy(body, 30);
  localB.copy(body, 40);
  nameB.copy(body, 70);
  dataB.copy(body, 86);

  function centralRecord(name, crc, size, localOffset) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(size, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(localOffset, 42);
    return Buffer.concat([header, name]);
  }
  const central = Buffer.concat([
    centralRecord(nameA, crc32(dataA), dataA.length, 0),
    centralRecord(nameB, crc32(dataB), dataB.length, 40)
  ]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(2, 8);
  eocd.writeUInt16LE(2, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(body.length, 16);

  const zip = Buffer.concat([body, central, eocd]);
  expectCode(() => preflightZip(zip), 'CORRUPT_ENTRY');
});

test('preflightZip requires at least one followers_<digits>.json file', () => {
  for (const entries of [
    [{ name: 'following.json', data: '[]' }],
    [{ name: 'followers_.json', data: '[]' }],
    [{ name: 'followers_1.json.bak', data: '[]' }],
    [{ name: 'my_followers_1.json', data: '[]' }],
    [{ name: 'followers_abc.json', data: '[]' }],
    [{ name: 'followers_1.html', data: '<html></html>' }],
    [{ name: 'connections/', data: '' }]
  ]) {
    expectCode(() => preflightZip(buildZip(entries)), 'NO_FOLLOWER_FILES');
  }
});

test('parseExportZip merges shards, deduplicates and reports exact counts', async () => {
  const zip = validFollowerZip(
    {
      'connections/followers_and_following/followers_1.json': JSON.stringify([
        followerEntry('alice'),
        followerEntry('bob'),
        followerEntry('alice')
      ]),
      'connections/followers_and_following/followers_2.json': JSON.stringify([
        followerEntry('bob'),
        followerEntry('carol'),
        { title: 'broken' }
      ])
    },
    [
      { name: 'connections/followers_and_following/following.json', data: 'not json at all', method: 8 },
      { name: 'connections/followers_and_following/other.json', data: '{"x":1}', method: 8 }
    ]
  );
  const phases = [];
  const result = await parseExportZip(toArrayBuffer(zip), {
    JSZip,
    onPhase: (phase) => phases.push(phase)
  });
  assert.deepEqual(result.usernames, ['alice', 'bob', 'carol']);
  assert.deepEqual(result.report, {
    filesProcessed: 2,
    recordsRead: 6,
    imported: 3,
    duplicates: 2,
    invalidSkipped: 1
  });
  assert.deepEqual(phases, ['validating', 'parsing']);
  assert.equal(
    result.report.recordsRead,
    result.report.imported + result.report.duplicates + result.report.invalidSkipped
  );
});

test('parseExportZip accepts a ZIP generated by JSZip itself', async () => {
  const zip = new JSZip();
  zip.file('connections/followers_and_following/followers_1.json', followersJson(['zoe', 'yan']));
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const result = await parseExportZip(bytes, { JSZip });
  assert.deepEqual(result.usernames, ['zoe', 'yan']);
  assert.equal(result.report.filesProcessed, 1);
});

test('parseExportZip handles BOM, empty lists and invalid UTF-8', async () => {
  const bomZip = buildZip([
    { name: 'followers_1.json', data: `\ufeff${followersJson(['alice'])}`, method: 8 }
  ]);
  assert.deepEqual((await parseExportZip(bomZip, { JSZip })).usernames, ['alice']);

  const emptyZip = buildZip([{ name: 'followers_1.json', data: '[]', method: 8 }]);
  const empty = await parseExportZip(emptyZip, { JSZip });
  assert.deepEqual(empty.usernames, []);
  assert.deepEqual(empty.report, {
    filesProcessed: 1,
    recordsRead: 0,
    imported: 0,
    duplicates: 0,
    invalidSkipped: 0
  });

  const badUtf8 = buildZip([
    { name: 'followers_1.json', data: Buffer.from([0xff, 0xfe, 0xfd]), method: 0 }
  ]);
  await expectRejectCode(() => parseExportZip(badUtf8, { JSZip }), 'MALFORMED_JSON');
});

test('parseExportZip rejects CRC mismatches and corrupt compressed data', async () => {
  const badCrc = buildZip([
    { name: 'followers_1.json', data: followersJson(['alice']), method: 8, crc32: 0x12345678 }
  ]);
  await expectRejectCode(() => parseExportZip(badCrc, { JSZip }), 'CRC_MISMATCH');

  const corruptDeflate = buildZip([
    {
      name: 'followers_1.json',
      data: 'x',
      method: 8,
      compressedData: Buffer.from([0xff, 0xff, 0xff]),
      compressedSize: 3,
      uncompressedSize: 10,
      crc32: 0
    }
  ]);
  await expectRejectCode(() => parseExportZip(corruptDeflate, { JSZip }), 'CORRUPT_ENTRY');
});

test('parseExportZip surfaces JSON and format errors with fixed codes', async () => {
  const cases = [
    ['{broken', 'MALFORMED_JSON'],
    [JSON.stringify({ relationships_following: [followerEntry('alice')] }), 'UNSUPPORTED_EXPORT_FORMAT'],
    [JSON.stringify([{ foo: 'bar' }]), 'UNSUPPORTED_EXPORT_FORMAT'],
    ['['.repeat(30) + ']'.repeat(30), 'JSON_TOO_DEEP']
  ];
  for (const [content, code] of cases) {
    const zip = buildZip([{ name: 'followers_1.json', data: content, method: 8 }]);
    await expectRejectCode(() => parseExportZip(zip, { JSZip }), code);
  }
});

test('parseExportZip enforces unique follower and total record limits across files', async () => {
  const zip = validFollowerZip({
    'followers_1.json': followersJson(['alice', 'bob']),
    'followers_2.json': followersJson(['carol'])
  });
  await expectRejectCode(
    () => parseExportZip(zip, { JSZip, limits: limitsWith({ maxFollowers: 2 }) }),
    'TOO_MANY_FOLLOWERS'
  );
  await expectRejectCode(
    () => parseExportZip(zip, { JSZip, limits: limitsWith({ maxFollowerRecords: 2 }) }),
    'TOO_MANY_RECORDS'
  );
});

test('parseExportZip requires a JSZip implementation', async () => {
  const zip = validFollowerZip({ 'followers_1.json': followersJson(['alice']) });
  await expectRejectCode(() => parseExportZip(zip, {}), 'UNKNOWN_ERROR');
});
