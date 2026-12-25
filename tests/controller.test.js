import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { FollowTagDatabase } from '../src/database/database.js';
import { createController } from '../src/background/controller.js';
import {
  IMPORT_ERROR_CODES,
  PORT_MESSAGES,
  PORT_NAME,
  RUNTIME_MESSAGES
} from '../src/utils/constants.js';
import { StorageError } from '../src/utils/errors.js';

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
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

const popupSender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/src/popup/popup.html` };
const importerSender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/src/importer/import.html` };
const instagramSender = {
  id: EXT_ID,
  url: 'https://www.instagram.com/alice/followers/',
  origin: 'https://www.instagram.com',
  tab: { id: 7, url: 'https://www.instagram.com/alice/followers/' },
  frameId: 0
};

function createPort(name = PORT_NAME) {
  const messageListeners = [];
  const disconnectListeners = [];
  return {
    name,
    posted: [],
    disconnected: false,
    postMessage(message) {
      if (this.disconnected) throw new Error('port disconnected');
      this.posted.push(message);
    },
    disconnect() {
      this.disconnected = true;
    },
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    emit(message) {
      for (const fn of [...messageListeners]) fn(message);
    },
    close() {
      if (this.disconnected) return;
      this.disconnected = true;
      for (const fn of [...disconnectListeners]) fn();
    }
  };
}

async function waitFor(predicate, label = 'condition') {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function setup(t, overrides = {}) {
  const factory = new IDBFactory();
  const db = overrides.db ?? new FollowTagDatabase({ indexedDB: factory });
  const events = { status: 0, data: 0 };
  const ids = overrides.ids ?? [ID_A, ID_B, ID_C];
  let idIndex = 0;
  const controller = createController({
    db,
    extensionId: EXT_ID,
    now: overrides.now ?? (() => AT),
    makeId: overrides.makeId ?? (() => ids[idIndex++] ?? ID_C),
    broadcastStatus: () => {
      events.status += 1;
      overrides.onStatus?.();
    },
    notifyInstagramTabs: () => {
      events.data += 1;
    }
  });
  t.after(() => db.close());
  return { db, controller, events, factory };
}

async function begin(controller, port, sender = importerSender) {
  controller.handlePort(port, sender);
  port.emit({ type: PORT_MESSAGES.BEGIN });
  await waitFor(
    () => port.posted.some((message) => message.type === PORT_MESSAGES.STARTED || message.type === PORT_MESSAGES.ERROR),
    'IMPORT_STARTED'
  );
  return port.posted.find((message) => message.type === PORT_MESSAGES.STARTED) ?? null;
}

async function waitForResult(port, previousCount = 0) {
  await waitFor(
    () => port.posted.slice(previousCount).some((message) => message.type === PORT_MESSAGES.RESULT),
    'IMPORT_RESULT'
  );
  return port.posted.slice(previousCount).find((message) => message.type === PORT_MESSAGES.RESULT);
}

async function seed(db, usernames = ['alice', 'bob']) {
  await db.beginImport({ id: ID_A, startedAt: AT });
  await db.replaceFollowers({
    usernames,
    report: { filesProcessed: 1, recordsRead: usernames.length, imported: usernames.length, duplicates: 0, invalidSkipped: 0 },
    importedAt: AT,
    importId: ID_A
  });
}

test('classifySender accepts only the popup, importer and top-frame Instagram content script', (t) => {
  const { controller } = setup(t);
  assert.equal(controller.classifySender(popupSender), 'popup');
  assert.equal(controller.classifySender(importerSender), 'importer');
  assert.equal(controller.classifySender(instagramSender), 'instagram');

  const rejected = [
    null,
    undefined,
    'popup',
    {},
    { ...popupSender, id: 'otherextensionidotherextensionid' },
    { ...popupSender, url: `chrome-extension://${EXT_ID}/src/popup/other.html` },
    { ...popupSender, url: `chrome-extension://${EXT_ID}/src/importer/import.html?x=1` },
    { ...popupSender, url: `https://${EXT_ID}.example/popup.html` },
    { ...importerSender, url: 'not a url' },
    { ...instagramSender, frameId: 1 },
    { ...instagramSender, frameId: undefined },
    { ...instagramSender, tab: undefined },
    { ...instagramSender, tab: { id: '7', url: instagramSender.tab.url } },
    { ...instagramSender, tab: { id: 7, url: 'https://www.instagram.com.evil.example/' } },
    { ...instagramSender, tab: { id: 7, url: 'http://www.instagram.com/alice/' } },
    { ...instagramSender, tab: { id: 7, url: 'chrome://newtab/' } },
    { ...instagramSender, url: 'https://evil.example/alice/' },
    { ...instagramSender, url: 'http://www.instagram.com/alice/' },
    { ...instagramSender, origin: 'https://evil.example' }
  ];
  for (const sender of rejected) {
    assert.equal(controller.classifySender(sender), null, JSON.stringify(sender));
  }
});

test('GET_STATUS is restricted to the popup and returns only counts and metadata', async (t) => {
  const { db, controller } = setup(t);
  await seed(db, ['alice', 'bob']);

  const response = await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS }, popupSender);
  assert.equal(response.ok, true);
  assert.deepEqual(Object.keys(response).sort(), ['ok', 'status']);
  assert.deepEqual(Object.keys(response.status).sort(), [
    'activeImport',
    'corrupt',
    'dataset',
    'hasLocalData',
    'lastImport'
  ]);
  assert.equal(response.status.dataset.count, 2);
  assert.equal(response.status.hasLocalData, true);
  assert.equal(JSON.stringify(response).includes('alice'), false);

  for (const sender of [importerSender, instagramSender, null, { ...popupSender, id: 'x' }]) {
    const denied = await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS }, sender);
    assert.deepEqual(denied, { ok: false, error: IMPORT_ERROR_CODES.FORBIDDEN });
  }
  assert.deepEqual(
    await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS, extra: 1 }, popupSender),
    { ok: false, error: IMPORT_ERROR_CODES.INVALID_REQUEST }
  );
});

test('LOOKUP_USERNAME returns only a boolean to the Instagram content script', async (t) => {
  const { db, controller } = setup(t);
  await seed(db, ['alice']);

  assert.deepEqual(
    await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.LOOKUP_USERNAME, username: 'alice' }, instagramSender),
    { ok: true, follows: true }
  );
  assert.deepEqual(
    await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.LOOKUP_USERNAME, username: 'bob' }, instagramSender),
    { ok: true, follows: false }
  );

  for (const username of ['Alice', 'bad name', '', 'explore', 42, null]) {
    assert.deepEqual(
      await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.LOOKUP_USERNAME, username }, instagramSender),
      { ok: false, error: IMPORT_ERROR_CODES.INVALID_REQUEST }
    );
  }
  assert.deepEqual(
    await controller.handleRuntimeMessage(
      { type: RUNTIME_MESSAGES.LOOKUP_USERNAME, username: 'alice', extra: true },
      instagramSender
    ),
    { ok: false, error: IMPORT_ERROR_CODES.INVALID_REQUEST }
  );
  for (const sender of [popupSender, importerSender, null]) {
    assert.deepEqual(
      await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.LOOKUP_USERNAME, username: 'alice' }, sender),
      { ok: false, error: IMPORT_ERROR_CODES.FORBIDDEN }
    );
  }
});

test('unknown and malformed runtime messages are rejected without throwing', async (t) => {
  const { controller } = setup(t);
  for (const message of [null, undefined, 'GET_STATUS', [], {}, { type: 42 }, { type: 'NOPE' }]) {
    assert.deepEqual(await controller.handleRuntimeMessage(message, popupSender), {
      ok: false,
      error: IMPORT_ERROR_CODES.INVALID_REQUEST
    });
  }
});

test('invalid ports are disconnected without receiving listeners', (t) => {
  const { controller } = setup(t);
  const wrongName = createPort('other-port');
  assert.equal(controller.handlePort(wrongName, importerSender), null);
  assert.equal(wrongName.disconnected, true);

  const wrongSender = createPort();
  assert.equal(controller.handlePort(wrongSender, popupSender), null);
  assert.equal(wrongSender.disconnected, true);

  assert.equal(controller.handlePort(null, importerSender), null);
});

test('a complete import lifecycle starts, reports progress, commits and notifies', async (t) => {
  const { db, controller, events } = setup(t);
  const port = createPort();
  const started = await begin(controller, port);
  assert.equal(started.type, PORT_MESSAGES.STARTED);
  assert.equal(started.importId, ID_A);

  let status = await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS }, popupSender);
  assert.deepEqual(status.status.activeImport, { startedAt: AT, phase: 'starting' });
  assert.equal(status.status.hasLocalData, true);

  port.emit({ type: PORT_MESSAGES.PROGRESS, importId: ID_A, phase: 'parsing' });
  await waitFor(async () => {
    const current = await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS }, popupSender);
    return current.status.activeImport?.phase === 'parsing';
  }, 'phase update');

  const before = port.posted.length;
  port.emit({
    type: PORT_MESSAGES.COMMIT,
    importId: ID_A,
    usernames: ['alice', 'bob'],
    report: REPORT
  });
  const result = await waitForResult(port, before);
  assert.deepEqual(result, {
    type: PORT_MESSAGES.RESULT,
    ok: true,
    importedAt: AT,
    report: REPORT
  });

  status = await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS }, popupSender);
  assert.equal(status.status.activeImport, null);
  assert.equal(status.status.dataset.count, 2);
  assert.equal(status.status.dataset.generation, 1);
  assert.equal(status.status.lastImport.status, 'success');
  assert.equal(await db.lookupUsername('alice'), true);
  assert.equal(events.data, 1);
  assert.ok(events.status >= 3);

  // A completed port cannot start another import.
  port.emit({ type: PORT_MESSAGES.BEGIN });
  await waitFor(() => port.posted.some((message) => message.type === PORT_MESSAGES.ERROR), 'second begin error');
  assert.equal(port.posted.at(-1).error, IMPORT_ERROR_CODES.IMPORT_IN_PROGRESS);
});

test('progress messages with invalid phases or IDs are ignored', async (t) => {
  const { controller } = setup(t);
  const port = createPort();
  await begin(controller, port);
  port.emit({ type: PORT_MESSAGES.PROGRESS, importId: ID_A, phase: 'bogus' });
  port.emit({ type: PORT_MESSAGES.PROGRESS, importId: ID_B, phase: 'saving' });
  port.emit({ type: PORT_MESSAGES.PROGRESS, importId: ID_A, phase: 'starting' });
  port.emit({ type: PORT_MESSAGES.PROGRESS, importId: ID_A, phase: 'saving', extra: 1 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const status = await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS }, popupSender);
  assert.equal(status.status.activeImport.phase, 'starting');
});

test('a second concurrent import is rejected while the first stays active', async (t) => {
  const { controller } = setup(t);
  const first = createPort();
  const second = createPort();
  await begin(controller, first);
  controller.handlePort(second, importerSender);
  second.emit({ type: PORT_MESSAGES.BEGIN });
  await waitFor(() => second.posted.length > 0, 'second port response');
  assert.deepEqual(second.posted[0], {
    type: PORT_MESSAGES.ERROR,
    error: IMPORT_ERROR_CODES.IMPORT_IN_PROGRESS
  });

  const status = await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS }, popupSender);
  assert.equal(status.status.activeImport.phase, 'starting');
});

test('an invalid commit fails the session, preserves old data and reports a fixed code', async (t) => {
  const { db, controller, events } = setup(t);
  await seed(db, ['alice', 'bob']);

  // Extra fields are rejected as a malformed message before the session is
  // touched; the session can still be cancelled cleanly afterwards.
  const strictPort = createPort();
  const strictStarted = await begin(controller, strictPort);
  strictPort.emit({
    type: PORT_MESSAGES.COMMIT,
    importId: strictStarted.importId,
    usernames: ['carol'],
    report: { ...REPORT, imported: 1, recordsRead: 1 },
    extra: true
  });
  await waitFor(() => strictPort.posted.some((message) => message.type === PORT_MESSAGES.ERROR), 'strict error');
  assert.equal(strictPort.posted.at(-1).error, IMPORT_ERROR_CODES.INVALID_REQUEST);
  const beforeCancel = strictPort.posted.length;
  strictPort.emit({ type: PORT_MESSAGES.CANCEL, importId: strictStarted.importId });
  await waitForResult(strictPort, beforeCancel);

  const invalidCommits = [
    { usernames: ['carol', 'carol'], report: { ...REPORT, imported: 2 } },
    { usernames: ['Bad Name'], report: { ...REPORT, imported: 1, recordsRead: 1 } },
    { usernames: ['carol'], report: { ...REPORT, imported: 2, recordsRead: 2 } },
    { usernames: ['carol'], report: { ...REPORT, imported: 1, recordsRead: 2 } }
  ];

  for (const payload of invalidCommits) {
    const attemptPort = createPort();
    const started = await begin(controller, attemptPort);
    assert.ok(started);
    const before = attemptPort.posted.length;
    attemptPort.emit({ type: PORT_MESSAGES.COMMIT, importId: started.importId, ...payload });
    const result = await waitForResult(attemptPort, before);
    assert.deepEqual(result, {
      type: PORT_MESSAGES.RESULT,
      ok: false,
      error: IMPORT_ERROR_CODES.IMPORT_INVALID
    });
  }

  const status = await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS }, popupSender);
  assert.equal(status.status.activeImport, null);
  assert.equal(status.status.dataset.count, 2);
  assert.equal(status.status.dataset.generation, 1);
  assert.equal(status.status.lastImport.status, 'failed');
  assert.equal(status.status.lastImport.errorCode, IMPORT_ERROR_CODES.IMPORT_INVALID);
  assert.equal(await db.lookupUsername('alice'), true);
  assert.equal(await db.lookupUsername('carol'), false);
  assert.equal(events.data, 0);
});

test('a commit with the wrong import ID is rejected without ending the active session', async (t) => {
  const { controller } = setup(t);
  const port = createPort();
  await begin(controller, port);
  const before = port.posted.length;
  port.emit({
    type: PORT_MESSAGES.COMMIT,
    importId: ID_B,
    usernames: ['alice'],
    report: { filesProcessed: 1, recordsRead: 1, imported: 1, duplicates: 0, invalidSkipped: 0 }
  });
  const result = await waitForResult(port, before);
  assert.equal(result.ok, false);
  assert.equal(result.error, IMPORT_ERROR_CODES.IMPORT_INVALID);

  const status = await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS }, popupSender);
  assert.equal(status.status.activeImport.phase, 'starting');
});

test('a storage failure during commit fails safely and preserves the old snapshot', async (t) => {
  const factory = new IDBFactory();
  const realDb = new FollowTagDatabase({ indexedDB: factory });
  await seed(realDb, ['alice', 'bob']);
  const failingDb = Object.create(realDb);
  failingDb.replaceFollowers = async () => {
    throw new StorageError('STORAGE_QUOTA');
  };
  const { controller } = setup(t, { db: failingDb });
  const port = createPort();
  await begin(controller, port);
  const before = port.posted.length;
  port.emit({
    type: PORT_MESSAGES.COMMIT,
    importId: ID_A,
    usernames: ['carol'],
    report: { filesProcessed: 1, recordsRead: 1, imported: 1, duplicates: 0, invalidSkipped: 0 }
  });
  const result = await waitForResult(port, before);
  assert.deepEqual(result, {
    type: PORT_MESSAGES.RESULT,
    ok: false,
    error: IMPORT_ERROR_CODES.STORAGE_QUOTA
  });
  const status = await realDb.getStatus();
  assert.equal(status.dataset.count, 2);
  assert.equal(status.activeImport, null);
  assert.equal(status.lastImport.status, 'failed');
  assert.equal(status.lastImport.errorCode, IMPORT_ERROR_CODES.STORAGE_QUOTA);
  await realDb.close();
});

test('IMPORT_FAILED records the failure and preserves the old snapshot', async (t) => {
  const { db, controller } = setup(t);
  await seed(db, ['alice']);
  const port = createPort();
  await begin(controller, port);
  const before = port.posted.length;
  port.emit({ type: PORT_MESSAGES.FAILED, importId: ID_A, errorCode: 'MALFORMED_JSON' });
  const result = await waitForResult(port, before);
  assert.deepEqual(result, {
    type: PORT_MESSAGES.RESULT,
    ok: false,
    error: IMPORT_ERROR_CODES.MALFORMED_JSON
  });
  const status = await db.getStatus();
  assert.equal(status.dataset.count, 1);
  assert.equal(status.activeImport, null);
  assert.deepEqual(status.lastImport, {
    status: 'failed',
    at: AT,
    errorCode: IMPORT_ERROR_CODES.MALFORMED_JSON
  });
});

test('unknown failure codes are normalized to UNKNOWN_ERROR', async (t) => {
  const { db, controller } = setup(t);
  const port = createPort();
  await begin(controller, port);
  const before = port.posted.length;
  port.emit({ type: PORT_MESSAGES.FAILED, importId: ID_A, errorCode: '<script>alert(1)</script>' });
  const result = await waitForResult(port, before);
  assert.equal(result.error, IMPORT_ERROR_CODES.UNKNOWN_ERROR);
  assert.equal((await db.getStatus()).lastImport.errorCode, IMPORT_ERROR_CODES.UNKNOWN_ERROR);
});

test('IMPORT_CANCEL marks the import interrupted and preserves the old snapshot', async (t) => {
  const { db, controller } = setup(t);
  await seed(db, ['alice']);
  const port = createPort();
  await begin(controller, port);
  const before = port.posted.length;
  port.emit({ type: PORT_MESSAGES.CANCEL, importId: ID_A });
  const result = await waitForResult(port, before);
  assert.deepEqual(result, {
    type: PORT_MESSAGES.RESULT,
    ok: false,
    error: IMPORT_ERROR_CODES.IMPORT_INTERRUPTED
  });
  const status = await db.getStatus();
  assert.equal(status.dataset.count, 1);
  assert.equal(status.activeImport, null);
  assert.equal(status.lastImport.status, 'interrupted');
});

test('disconnecting an active importer port interrupts the import', async (t) => {
  const { db, controller } = setup(t);
  await seed(db, ['alice']);
  const port = createPort();
  await begin(controller, port);
  port.close();
  await waitFor(async () => (await db.getStatus()).activeImport === null, 'lease release');
  const status = await db.getStatus();
  assert.equal(status.dataset.count, 1);
  assert.equal(status.lastImport.status, 'interrupted');
  assert.equal(status.lastImport.errorCode, IMPORT_ERROR_CODES.IMPORT_INTERRUPTED);
});

test('disconnecting after a successful commit does not alter the result', async (t) => {
  const { db, controller } = setup(t);
  const port = createPort();
  await begin(controller, port);
  const before = port.posted.length;
  port.emit({
    type: PORT_MESSAGES.COMMIT,
    importId: ID_A,
    usernames: ['alice'],
    report: { filesProcessed: 1, recordsRead: 1, imported: 1, duplicates: 0, invalidSkipped: 0 }
  });
  await waitForResult(port, before);
  port.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const status = await db.getStatus();
  assert.equal(status.lastImport.status, 'success');
  assert.equal(status.dataset.count, 1);
});

test('startup recovery converts a stale lease to interrupted without touching data', async (t) => {
  const { db, controller, events } = setup(t);
  await seed(db, ['alice', 'bob']);
  await db.beginImport({ id: ID_B, startedAt: AT_LATER });

  await controller.initialize();
  const status = await db.getStatus();
  assert.equal(status.activeImport, null);
  assert.equal(status.dataset.count, 2);
  assert.equal(status.lastImport.status, 'interrupted');
  assert.ok(events.status >= 1);

  // Calling initialize again is a no-op.
  const before = events.status;
  await controller.initialize();
  assert.equal(events.status, before);
});

test('GET_STATUS repairs a stale lease even if initialize was never awaited', async (t) => {
  const { db, controller } = setup(t);
  await seed(db, ['alice']);
  await db.beginImport({ id: ID_B, startedAt: AT_LATER });
  const response = await controller.handleRuntimeMessage({ type: RUNTIME_MESSAGES.GET_STATUS }, popupSender);
  assert.equal(response.ok, true);
  assert.equal(response.status.activeImport, null);
  assert.equal(response.status.dataset.count, 1);
  assert.equal(response.status.lastImport.status, 'interrupted');
});

test('CLEAR_ALL_DATA requires popup sender and explicit confirmation', async (t) => {
  const { db, controller } = setup(t);
  await seed(db, ['alice']);

  for (const [message, sender, code] of [
    [{ type: RUNTIME_MESSAGES.CLEAR_ALL_DATA }, popupSender, IMPORT_ERROR_CODES.INVALID_REQUEST],
    [{ type: RUNTIME_MESSAGES.CLEAR_ALL_DATA, confirm: false }, popupSender, IMPORT_ERROR_CODES.INVALID_REQUEST],
    [{ type: RUNTIME_MESSAGES.CLEAR_ALL_DATA, confirm: 'true' }, popupSender, IMPORT_ERROR_CODES.INVALID_REQUEST],
    [{ type: RUNTIME_MESSAGES.CLEAR_ALL_DATA, confirm: true, extra: 1 }, popupSender, IMPORT_ERROR_CODES.INVALID_REQUEST],
    [{ type: RUNTIME_MESSAGES.CLEAR_ALL_DATA, confirm: true }, instagramSender, IMPORT_ERROR_CODES.FORBIDDEN],
    [{ type: RUNTIME_MESSAGES.CLEAR_ALL_DATA, confirm: true }, importerSender, IMPORT_ERROR_CODES.FORBIDDEN]
  ]) {
    assert.deepEqual(await controller.handleRuntimeMessage(message, sender), { ok: false, error: code });
  }
  assert.equal((await db.getStatus()).dataset.count, 1);
});

test('CLEAR_ALL_DATA removes everything, notifies tabs and aborts an active import', async (t) => {
  const { db, controller, events } = setup(t);
  await seed(db, ['alice', 'bob']);
  const port = createPort();
  await begin(controller, port);

  const dataBefore = events.data;
  const response = await controller.handleRuntimeMessage(
    { type: RUNTIME_MESSAGES.CLEAR_ALL_DATA, confirm: true },
    popupSender
  );
  assert.deepEqual(response, { ok: true });
  assert.equal(events.data, dataBefore + 1);

  await waitFor(() => port.posted.some((message) => message.type === PORT_MESSAGES.ABORTED), 'aborted message');
  assert.deepEqual(port.posted.at(-1), { type: PORT_MESSAGES.ABORTED, reason: 'DATA_CLEARED' });

  const status = await db.getStatus();
  assert.deepEqual(status, { dataset: null, lastImport: null, activeImport: null, corrupt: false });
  assert.equal(await db.lookupUsername('alice'), false);

  // A late commit from the aborted session cannot write data.
  const before = port.posted.length;
  port.emit({
    type: PORT_MESSAGES.COMMIT,
    importId: ID_A,
    usernames: ['mallory'],
    report: { filesProcessed: 1, recordsRead: 1, imported: 1, duplicates: 0, invalidSkipped: 0 }
  });
  const result = await waitForResult(port, before);
  assert.equal(result.ok, false);
  assert.equal((await db.getStatus()).dataset, null);
});

test('clearing while a commit is already queued lets the commit finish and then clears everything', async (t) => {
  const factory = new IDBFactory();
  const realDb = new FollowTagDatabase({ indexedDB: factory });
  let releaseCommit;
  const commitGate = new Promise((resolve) => {
    releaseCommit = resolve;
  });
  const delayedDb = Object.create(realDb);
  delayedDb.replaceFollowers = async (input) => {
    await commitGate;
    return realDb.replaceFollowers(input);
  };
  const { controller } = setup(t, { db: delayedDb });
  const port = createPort();
  await begin(controller, port);

  const before = port.posted.length;
  port.emit({
    type: PORT_MESSAGES.COMMIT,
    importId: ID_A,
    usernames: ['alice'],
    report: { filesProcessed: 1, recordsRead: 1, imported: 1, duplicates: 0, invalidSkipped: 0 }
  });
  // Give the port chain a moment to enqueue the commit before clearing.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const clearPromise = controller.handleRuntimeMessage(
    { type: RUNTIME_MESSAGES.CLEAR_ALL_DATA, confirm: true },
    popupSender
  );
  releaseCommit();
  const [result, clearResult] = await Promise.all([waitForResult(port, before), clearPromise]);
  assert.equal(result.ok, true);
  assert.deepEqual(clearResult, { ok: true });

  const status = await realDb.getStatus();
  assert.deepEqual(status, { dataset: null, lastImport: null, activeImport: null, corrupt: false });
  await realDb.close();
});

test('lookups during an active import see only the previous snapshot', async (t) => {
  const { db, controller } = setup(t);
  await seed(db, ['alice']);
  const port = createPort();
  await begin(controller, port);
  const response = await controller.handleRuntimeMessage(
    { type: RUNTIME_MESSAGES.LOOKUP_USERNAME, username: 'alice' },
    instagramSender
  );
  assert.deepEqual(response, { ok: true, follows: true });
  const bob = await controller.handleRuntimeMessage(
    { type: RUNTIME_MESSAGES.LOOKUP_USERNAME, username: 'bob' },
    instagramSender
  );
  assert.deepEqual(bob, { ok: true, follows: false });
  assert.equal((await db.getStatus()).activeImport.id, ID_A);
});

test('malformed port messages receive fixed errors without crashing the session', async (t) => {
  const { controller } = setup(t);
  const port = createPort();
  controller.handlePort(port, importerSender);
  port.emit(null);
  port.emit({ type: 'UNKNOWN' });
  port.emit({ type: PORT_MESSAGES.BEGIN, extra: true });
  await waitFor(() => port.posted.length >= 3, 'three errors');
  assert.deepEqual(port.posted, [
    { type: PORT_MESSAGES.ERROR, error: IMPORT_ERROR_CODES.INVALID_REQUEST },
    { type: PORT_MESSAGES.ERROR, error: IMPORT_ERROR_CODES.INVALID_REQUEST },
    { type: PORT_MESSAGES.ERROR, error: IMPORT_ERROR_CODES.INVALID_REQUEST }
  ]);
});

test('an invalid generated import ID fails safely without creating a lease', async (t) => {
  const { db, controller } = setup(t, { makeId: () => 'not-a-uuid' });
  const port = createPort();
  controller.handlePort(port, importerSender);
  port.emit({ type: PORT_MESSAGES.BEGIN });
  await waitFor(() => port.posted.length > 0, 'error response');
  assert.deepEqual(port.posted[0], {
    type: PORT_MESSAGES.ERROR,
    error: IMPORT_ERROR_CODES.UNKNOWN_ERROR
  });
  assert.equal((await db.getStatus()).activeImport, null);
});
