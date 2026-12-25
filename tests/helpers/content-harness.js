/**
 * jsdom harness for the classic content script. Loads the real
 * src/content/content.js source into a jsdom window with a fake chrome.runtime
 * and tracks MutationObserver instances so tests can assert cleanup.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const CONTENT_PATH = fileURLToPath(new URL('../../src/content/content.js', import.meta.url));
const CONTENT_SOURCE = fs.readFileSync(CONTENT_PATH, 'utf8');

export const EXTENSION_ID = 'test-extension-id';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate, label = 'condition', timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/**
 * @param {{
 *   url?: string,
 *   body?: string,
 *   follows?: Iterable<string>,
 *   lookupImpl?: (message: any) => any,
 *   readyState?: string
 * }} [options]
 */
export function createContentHarness(options = {}) {
  const url = options.url ?? 'https://www.instagram.com/alice/';
  const body = options.body ?? '';
  const follows = new Set(options.follows ?? []);
  const lookups = [];
  const runtimeListeners = [];
  const observerStats = { created: 0, active: 0, instances: [] };

  const dom = new JSDOM(`<!doctype html><html><head><title>Instagram</title></head><body>${body}</body></html>`, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const { window } = dom;
  const NativeMutationObserver = window.MutationObserver;

  function TrackingMutationObserver(callback) {
    const real = new NativeMutationObserver(callback);
    const record = { active: false, real };
    observerStats.created += 1;
    observerStats.instances.push(record);
    this.observe = (target, observeOptions) => {
      if (!record.active) {
        record.active = true;
        observerStats.active += 1;
      }
      real.observe(target, observeOptions);
    };
    this.disconnect = () => {
      if (record.active) {
        record.active = false;
        observerStats.active -= 1;
      }
      real.disconnect();
    };
    this.takeRecords = () => real.takeRecords();
  }
  window.MutationObserver = TrackingMutationObserver;

  window.chrome = {
    runtime: {
      id: EXTENSION_ID,
      sendMessage: (message) => {
        lookups.push(message);
        if (options.lookupImpl) return options.lookupImpl(message);
        if (message && message.type === 'LOOKUP_USERNAME') {
          return Promise.resolve({ ok: true, follows: follows.has(message.username) });
        }
        return Promise.resolve({ ok: false, error: 'INVALID_REQUEST' });
      },
      onMessage: {
        addListener: (listener) => runtimeListeners.push(listener)
      }
    }
  };

  window.eval(CONTENT_SOURCE);
  if (window.document.readyState === 'loading') {
    window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  }

  return {
    dom,
    window,
    document: window.document,
    lookups,
    observerStats,
    follows,
    badges: () => [...window.document.querySelectorAll('[data-ift-badge="insta-follow-tag"]')],
    badgeTexts: () => [...window.document.querySelectorAll('[data-ift-badge="insta-follow-tag"]')].map((b) => b.textContent),
    lookupUsernames: () => lookups.filter((m) => m && m.type === 'LOOKUP_USERNAME').map((m) => m.username),
    dispatchRuntimeMessage(message, sender = { id: EXTENSION_ID }) {
      for (const listener of [...runtimeListeners]) listener(message, sender);
    },
    click(element) {
      element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    },
    close() {
      dom.window.close();
    }
  };
}

export function rowHtml(username, { button = 'Following', extra = '' } = {}) {
  return `<div class="row" data-user="${username}">
    <a class="avatar" href="/${username}/"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a>
    <div class="meta">
      <a class="name" href="/${username}/"><span>${username}</span></a>
      <span class="fullname">${username} display</span>
    </div>
    ${button ? `<button type="button">${button}</button>` : ''}
    ${extra}
  </div>`;
}

export function dialogHtml({
  title = 'Followers',
  rows = [],
  ariaLabel = '',
  headingTag = 'h2',
  extra = '',
  id = 'list-dialog'
} = {}) {
  const heading = title ? `<${headingTag}>${title}</${headingTag}>` : '';
  const aria = ariaLabel ? ` aria-label="${ariaLabel}"` : '';
  return `<div role="dialog" id="${id}"${aria}>
    ${heading}
    <div class="list">${rows.join('')}</div>
    ${extra}
  </div>`;
}
