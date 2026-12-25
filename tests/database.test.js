import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import {
  DB_NAME,
  DB_VERSION,
  META_KEYS,
  STORE_FOLLOWERS,
  STORE_META
} from '../src/utils/constants.js';
import { FollowTagDatabase, migrateSchema } from '../src/database/database.js';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_C = '33333333-3333-4333-8333-333333333333';
const AT = '2026-12-25T10:00:00.000Z';
const AT_LATER = '2026-12-25T11:00:00.000Z';

const REPORT = Object.freeze({
  filesProcessed: 1,
  recordsRead: 2,
  imported: 2,
  duplicates: 0,
  invalidSkipped: 0
});

function setup(t) {
  const factory = new IDBFactory();
  const db = new FollowTagDatabase({ indexedDB: factory });
  t.after(() => db.close());
  return { factory, db };
}

async function rawPut(factory, storeName, record) {
  const connection = await new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const transaction = connection.transaction(storeName, 'readwrite');
    transaction.objectStore(storeName).put(record);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
  connection.close();
}

async function rawGetAll(factory, storeName) {
  const connection = await new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const result = await new Promise((resolve, reject) => {
    const transaction = connection.transaction(storeName, 'readonly');
    const request = transaction.objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  connection.close();
  return result;
}

async function seed(db, usernames = ['alice', 'bob']) {
  await db.beginImport({ id: ID_A, startedAt: AT });
  return db.replaceFollowers({
    usernames,
    report: { ...REPORT, imported: usernames.length, recordsRead: usernames.length },
    importedAt: AT,
    importId: ID_A
  });
}

test('open creates the schema and an empty database reports a clean empty status', async (t) => {
  const { factory, db } = setup(t);
  await db.open();
  const status = await db.getStatus();
  assert.deepEqual(status, { dataset: null, lastImport: null, activeImport: null, corrupt: false });
  assert.equal(await db.lookupUsername('alice'), false);
  assert.equal(await db.lookupUsername('not a username'), false);

  const connection = await new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  assert.deepEqual(Array.from(connection.objectStoreNames).sort(), [STORE_FOLLOWERS, STORE_META]);
  connection.close();
});

test('migrateSchema creates missing stores and tolerates repeated calls', async () => {
  const factory = new IDBFactory();
  const connection = await new Promise((resolve, reject) => {
    const request = factory.open('migration-test', 1);
    request.onupgradeneeded = (event) => {
      migrateSchema(request.result, event.oldVersion, request.transaction);
      migrateSchema(request.result, 0, request.transaction);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  assert.equal(connection.objectStoreNames.contains(STORE_FOLLOWERS), true);
  assert.equal(connection.objectStoreNames.contains(STORE_META), true);
  connection.close();
});

test('open maps a missing IndexedDB implementation to STORAGE_UNAVAILABLE', async () => {
  const db = new FollowTagDatabase({ indexedDB: {} });
  await assert.rejects(
    () => db.getStatus(),
    (error) => error.code === 'STORAGE_UNAVAILABLE'
  );
});

test('beginImport records a lease and rejects a concurrent import', async (t) => {
  const { db } = setup(t);
  const lease = await db.beginImport({ id: ID_A, startedAt: AT });
  assert.deepEqual(lease, { id: ID_A, startedAt: AT });
  const status = await db.getStatus();
  assert.deepEqual(status.activeImport, { id: ID_A, startedAt: AT });

  await assert.rejects(
    () => db.beginImport({ id: ID_B, startedAt: AT_LATER }),
    (error) => error.code === 'IMPORT_IN_PROGRESS'
  );

  for (const bad of [
    { id: 'not-a-uuid', startedAt: AT },
    { id: ID_A, startedAt: 'yesterday' },
    { id: ID_A, startedAt: '2026-12-25T10:00:00Z' },
    null
  ]) {
    await assert.rejects(
      () => db.beginImport(bad),
      (error) => error.code === 'IMPORT_INVALID'
    );
  }
});

test('replaceFollowers atomically stores followers, dataset metadata and success history', async (t) => {
  const { db } = setup(t);
  await db.beginImport({ id: ID_A, startedAt: AT });
  const result = await db.replaceFollowers({
    usernames: ['alice', 'bob'],
    report: REPORT,
    importedAt: AT,
    importId: ID_A
  });
  assert.deepEqual(result, { count: 2, generation: 1 });

  const status = await db.getStatus();
  assert.equal(status.corrupt, false);
  assert.equal(status.activeImport, null);
  assert.deepEqual(status.dataset, {
    count: 2,
    importedAt: AT,
    generation: 1,
    report: REPORT
  });
  assert.deepEqual(status.lastImport, { status: 'success', at: AT, report: REPORT });
  assert.equal(await db.lookupUsername('alice'), true);
  assert.equal(await db.lookupUsername('bob'), true);
  assert.equal(await db.lookupUsername('carol'), false);
});

test('a second import replaces the previous dataset and increments generation', async (t) => {
  const { db } = setup(t);
  await seed(db, ['alice', 'bob']);
  await db.beginImport({ id: ID_B, startedAt: AT_LATER });
  const result = await db.replaceFollowers({
    usernames: ['carol'],
    report: { filesProcessed: 1, recordsRead: 1, imported: 1, duplicates: 0, invalidSkipped: 0 },
    importedAt: AT_LATER,
    importId: ID_B
  });
  assert.deepEqual(result, { count: 1, generation: 2 });
  assert.equal(await db.lookupUsername('alice'), false);
  assert.equal(await db.lookupUsername('bob'), false);
  assert.equal(await db.lookupUsername('carol'), true);
  const status = await db.getStatus();
  assert.equal(status.dataset.generation, 2);
  assert.equal(status.dataset.count, 1);
  assert.equal(status.lastImport.at, AT_LATER);
});

test('replaceFollowers accepts an empty follower list and no importId', async (t) => {
  const { db } = setup(t);
  const result = await db.replaceFollowers({
    usernames: [],
    report: { filesProcessed: 1, recordsRead: 0, imported: 0, duplicates: 0, invalidSkipped: 0 },
    importedAt: AT
  });
  assert.deepEqual(result, { count: 0, generation: 1 });
  const status = await db.getStatus();
  assert.equal(status.dataset.count, 0);
  assert.equal(status.corrupt, false);
});

test('replaceFollowers rejects invalid input without touching existing data', async (t) => {
  const { db } = setup(t);
  await seed(db, ['alice', 'bob']);
  await db.beginImport({ id: ID_B, startedAt: AT_LATER });

  const invalidInputs = [
    { usernames: ['carol', 'carol'], report: { ...REPORT, imported: 2 }, importedAt: AT_LATER, importId: ID_B },
    { usernames: ['Bad Name'], report: { ...REPORT, imported: 1, recordsRead: 1 }, importedAt: AT_LATER, importId: ID_B },
    { usernames: ['carol'], report: { ...REPORT, imported: 2, recordsRead: 2 }, importedAt: AT_LATER, importId: ID_B },
    { usernames: ['carol'], report: { ...REPORT, imported: 1, recordsRead: 5 }, importedAt: AT_LATER, importId: ID_B },
    { usernames: ['carol'], report: { ...REPORT, imported: 1, recordsRead: 1, duplicates: -1 }, importedAt: AT_LATER, importId: ID_B },
    { usernames: ['carol'], report: { ...REPORT, imported: 1, recordsRead: 1, filesProcessed: 0 }, importedAt: AT_LATER, importId: ID_B },
    { usernames: ['carol'], report: { ...REPORT, imported: 1, recordsRead: 1 }, importedAt: 'not-a-date', importId: ID_B },
    { usernames: ['carol'], report: { ...REPORT, imported: 1, recordsRead: 1 }, importedAt: AT_LATER, importId: ID_C },
    { usernames: ['carol'], report: null, importedAt: AT_LATER, importId: ID_B },
    { usernames: 'carol', report: { ...REPORT, imported: 1, recordsRead: 1 }, importedAt: AT_LATER, importId: ID_B }
  ];
  for (const input of invalidInputs) {
    await assert.rejects(
      () => db.replaceFollowers(input),
      (error) => error.code === 'IMPORT_INVALID'
    );
  }

  const status = await db.getStatus();
  assert.equal(status.dataset.count, 2);
  assert.equal(status.dataset.generation, 1);
  assert.equal(status.dataset.importedAt, AT);
  assert.equal(status.activeImport.id, ID_B);
  assert.equal(await db.lookupUsername('alice'), true);
  assert.equal(await db.lookupUsername('carol'), false);
});

test('replaceFollowers rolls back the whole transaction on a storage failure', async (t) => {
  const { factory, db } = setup(t);
  await seed(db, ['alice', 'bob']);
  await db.beginImport({ id: ID_B, startedAt: AT_LATER });

  const originalPut = IDBObjectStore.prototype.put;
  let followerPuts = 0;
  IDBObjectStore.prototype.put = function patchedPut(...args) {
    if (this.name === STORE_FOLLOWERS) {
      followerPuts += 1;
      if (followerPuts === 2) {
        throw new DOMException('simulated quota failure', 'QuotaExceededError');
      }
    }
    return originalPut.apply(this, args);
  };

  try {
    await assert.rejects(
      () =>
        db.replaceFollowers({
          usernames: ['carol', 'dave', 'erin'],
          report: { filesProcessed: 1, recordsRead: 3, imported: 3, duplicates: 0, invalidSkipped: 0 },
          importedAt: AT_LATER,
          importId: ID_B
        }),
      (error) => error.code === 'STORAGE_QUOTA'
    );
  } finally {
    IDBObjectStore.prototype.put = originalPut;
  }

  const status = await db.getStatus();
  assert.equal(status.corrupt, false);
  assert.equal(status.dataset.count, 2);
  assert.equal(status.dataset.generation, 1);
  assert.equal(status.dataset.importedAt, AT);
  assert.equal(status.activeImport.id, ID_B);
  assert.equal(await db.lookupUsername('alice'), true);
  assert.equal(await db.lookupUsername('bob'), true);
  assert.equal(await db.lookupUsername('carol'), false);
  assert.equal(await db.lookupUsername('dave'), false);
  assert.equal((await rawGetAll(factory, STORE_FOLLOWERS)).length, 2);
});

test('failImport releases the lease, records failure and preserves the snapshot', async (t) => {
  const { db } = setup(t);
  await seed(db, ['alice']);
  await db.beginImport({ id: ID_B, startedAt: AT_LATER });
  await db.failImport({ importId: ID_B, at: AT_LATER, errorCode: 'INVALID_ZIP' });

  const status = await db.getStatus();
  assert.equal(status.activeImport, null);
  assert.equal(status.dataset.count, 1);
  assert.equal(status.dataset.generation, 1);
  assert.deepEqual(status.lastImport, { status: 'failed', at: AT_LATER, errorCode: 'INVALID_ZIP' });
  assert.equal(await db.lookupUsername('alice'), true);

  await assert.rejects(
    () => db.failImport({ importId: ID_B, at: AT_LATER, errorCode: 'INVALID_ZIP' }),
    (error) => error.code === 'IMPORT_INVALID'
  );
  await db.beginImport({ id: ID_C, startedAt: AT_LATER });
  await assert.rejects(
    () => db.failImport({ importId: ID_B, at: AT_LATER, errorCode: 'INVALID_ZIP' }),
    (error) => error.code === 'IMPORT_INVALID'
  );
  await assert.rejects(
    () => db.failImport({ importId: ID_C, at: 'bad', errorCode: 'INVALID_ZIP' }),
    (error) => error.code === 'IMPORT_INVALID'
  );
});

test('interruptImport converts only the matching lease and reports whether it changed anything', async (t) => {
  const { db } = setup(t);
  assert.equal(await db.interruptImport({ at: AT }), false);

  await db.beginImport({ id: ID_A, startedAt: AT });
  assert.equal(await db.interruptImport({ at: AT_LATER, importId: ID_B }), false);
  assert.equal((await db.getStatus()).activeImport.id, ID_A);

  assert.equal(await db.interruptImport({ at: AT_LATER, importId: ID_A }), true);
  const status = await db.getStatus();
  assert.equal(status.activeImport, null);
  assert.deepEqual(status.lastImport, {
    status: 'interrupted',
    at: AT_LATER,
    errorCode: 'IMPORT_INTERRUPTED'
  });

  await db.beginImport({ id: ID_B, startedAt: AT_LATER });
  assert.equal(await db.interruptImport({ at: AT_LATER }), true);
  assert.equal((await db.getStatus()).activeImport, null);
});

test('clearAllData removes followers and metadata atomically', async (t) => {
  const { factory, db } = setup(t);
  await seed(db, ['alice', 'bob']);
  await db.beginImport({ id: ID_B, startedAt: AT_LATER });
  await db.clearAllData();

  const status = await db.getStatus();
  assert.deepEqual(status, { dataset: null, lastImport: null, activeImport: null, corrupt: false });
  assert.equal(await db.lookupUsername('alice'), false);
  assert.equal(await db.lookupUsername('bob'), false);
  assert.deepEqual(await rawGetAll(factory, STORE_FOLLOWERS), []);
  assert.deepEqual(await rawGetAll(factory, STORE_META), []);

  // Clearing an already empty database is a harmless no-op.
  await db.clearAllData();
  assert.equal((await db.getStatus()).dataset, null);
});

test('clearAllData rolls back if a store operation fails', async (t) => {
  const { factory, db } = setup(t);
  await seed(db, ['alice', 'bob']);

  const originalClear = IDBObjectStore.prototype.clear;
  IDBObjectStore.prototype.clear = function patchedClear(...args) {
    if (this.name === STORE_META) {
      throw new DOMException('simulated failure', 'UnknownError');
    }
    return originalClear.apply(this, args);
  };
  try {
    await assert.rejects(
      () => db.clearAllData(),
      (error) => error.code === 'STORAGE_UNAVAILABLE' || error.code === 'STORAGE_ERROR'
    );
  } finally {
    IDBObjectStore.prototype.clear = originalClear;
  }

  const status = await db.getStatus();
  assert.equal(status.corrupt, false);
  assert.equal(status.dataset.count, 2);
  assert.equal(await db.lookupUsername('alice'), true);
  assert.equal((await rawGetAll(factory, STORE_FOLLOWERS)).length, 2);
});

test('getStatus flags inconsistent metadata as corrupt without throwing', async (t) => {
  const { factory, db } = setup(t);
  await seed(db, ['alice']);
  await rawPut(factory, STORE_META, {
    key: META_KEYS.DATASET,
    value: { generation: 1, importedAt: AT, count: 5, report: REPORT }
  });
  let status = await db.getStatus();
  assert.equal(status.corrupt, true);
  assert.equal(status.dataset.count, 1);

  await rawPut(factory, STORE_META, { key: META_KEYS.LAST_IMPORT, value: { status: 'weird' } });
  status = await db.getStatus();
  assert.equal(status.corrupt, true);
  assert.equal(status.lastImport, null);

  await rawPut(factory, STORE_META, { key: META_KEYS.ACTIVE_IMPORT, value: { id: 'nope' } });
  status = await db.getStatus();
  assert.equal(status.corrupt, true);
  assert.equal(status.activeImport, null);
});

test('getStatus detects orphaned follower rows with no dataset metadata', async (t) => {
  const { factory, db } = setup(t);
  await db.open();
  await rawPut(factory, STORE_FOLLOWERS, { username: 'orphan' });
  const status = await db.getStatus();
  assert.equal(status.corrupt, true);
  assert.equal(status.dataset, null);
  assert.equal(status.lastImport, null);
});

test('data persists across closing and reopening the database', async () => {
  const factory = new IDBFactory();
  const first = new FollowTagDatabase({ indexedDB: factory });
  await seed(first, ['alice', 'bob']);
  await first.close();

  const second = new FollowTagDatabase({ indexedDB: factory });
  try {
    const status = await second.getStatus();
    assert.equal(status.corrupt, false);
    assert.equal(status.dataset.count, 2);
    assert.equal(await second.lookupUsername('alice'), true);
    assert.equal(await second.lookupUsername('carol'), false);
  } finally {
    await second.close();
  }
});

test('opening a database with an unexpected newer version fails safely', async () => {
  const factory = new IDBFactory();
  const connection = await new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION + 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  connection.close();
  const db = new FollowTagDatabase({ indexedDB: factory });
  await assert.rejects(
    () => db.getStatus(),
    (error) => error.code === 'DATABASE_CORRUPT'
  );
});
