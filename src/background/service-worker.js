/**
 * insta-follow-tag background service worker.
 *
 * Wiring only: all validation and state-management logic lives in the
 * testable controller. This worker never performs network I/O.
 */
import { FollowTagDatabase } from '../database/database.js';
import { RUNTIME_MESSAGES } from '../utils/constants.js';
import { createController } from './controller.js';

const db = new FollowTagDatabase();
const extensionId = chrome.runtime.id;

async function broadcastStatus() {
  try {
    // Delivered only to extension pages (popup). Content scripts never receive
    // this runtime broadcast and no follower data is included.
    await chrome.runtime.sendMessage({ type: RUNTIME_MESSAGES.STATUS_CHANGED });
  } catch {
    // No popup is listening; nothing to update.
  }
}

async function notifyInstagramTabs() {
  // Send a data-free invalidation signal. Content scripts outside Instagram
  // do not exist, so messages to other tabs simply fail and are ignored.
  const tabs = await chrome.tabs.query({});
  await Promise.allSettled(
    tabs
      .filter((tab) => Number.isInteger(tab.id))
      .map((tab) => chrome.tabs.sendMessage(tab.id, { type: RUNTIME_MESSAGES.DATA_CHANGED }))
  );
}

const controller = createController({
  db,
  extensionId,
  broadcastStatus,
  notifyInstagramTabs
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  controller
    .handleRuntimeMessage(message, sender)
    .then((response) => sendResponse(response))
    .catch(() => sendResponse({ ok: false, error: 'UNKNOWN_ERROR' }));
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  controller.handlePort(port, port.sender);
});

// Recover an interrupted import lease left behind by a previous worker,
// browser crash, extension reload or update. Failure is harmless here and is
// retried on the next message because the database is still unavailable.
controller.initialize().catch(() => {});
