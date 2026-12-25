/**
 * insta-follow-tag content script (classic script, isolated world).
 *
 * Scope and privacy:
 *  - Reads profile usernames only from links inside a visible Followers or
 *    Following list interface (dialog or dedicated list route).
 *  - Never reads or intercepts Instagram network traffic, cookies, storage or
 *    page JavaScript. The page DOM is only inspected for list structure.
 *  - Sends one normalized username at a time to the background worker and
 *    receives only a boolean lookup result.
 *  - Renders square badges with createElement/textContent. No HTML sinks.
 */
(() => {
  'use strict';

  const BADGE_ATTRIBUTE = 'data-ift-badge';
  const BADGE_ATTRIBUTE_VALUE = 'insta-follow-tag';
  const BADGE_CLASS = 'ift-follows-you-badge';
  const BADGE_TEXT = 'Follows You';
  const BADGE_TITLE = 'Follows You — based on your locally imported snapshot, not live Instagram data.';
  const BADGE_ARIA_LABEL =
    'Follows You. Based on data imported from your local Instagram export, not live Instagram data.';
  const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
  const INSTAGRAM_HOSTS = new Set(['www.instagram.com', 'instagram.com']);

  const MAX_USERNAME_LENGTH = 30;
  const USERNAME_PATTERN = /^[a-z0-9._]+$/;
  const MAX_ANCHORS_SCANNED = 1500;
  const MAX_ROWS_PER_SCAN = 600;
  const MAX_TITLE_WALK = 260;
  const ENTRY_SCAN_DEBOUNCE_MS = 60;
  const WATCH_DEBOUNCE_MS = 50;
  const OPEN_WATCH_TIMEOUT_MS = 12000;
  const ROUTE_WATCH_TIMEOUT_MS = 12000;

  const RESERVED_USERNAMES = new Set([
    'about', 'accounts', 'accountscenter', 'ads', 'api', 'archive', 'business',
    'challenge', 'community', 'create', 'developer', 'developers', 'direct',
    'directory', 'discover', 'download', 'edit', 'emails', 'embed', 'explore',
    'facebook', 'favicon.ico', 'followers', 'following', 'graphql', 'help',
    'home', 'ig', 'images', 'invite', 'legal', 'lite', 'location', 'locations',
    'login', 'logout', 'manifest.json', 'messages', 'messenger', 'nametag',
    'notification', 'notifications', 'oauth', 'oembed', 'p', 'press', 'privacy',
    'professional', 'profile', 'reel', 'reels', 'robots.txt', 'saved', 'search',
    'serviceworker', 'session', 'sessions', 'settings', 'signin', 'signup',
    'static', 'stories', 'story', 'sw.js', 'tagged', 'terms', 'tv', 'web',
    'webclient', 'your_activity'
  ]);

  const LIST_TITLES = new Set(['followers', 'following']);
  const SUGGESTION_LABELS = new Set([
    'suggested',
    'suggested for you',
    'suggested accounts',
    'you might also like'
  ]);

  let activeSession = null;
  let watcher = null;
  let scanTimer = null;
  let extensionAlive = true;
  let cacheEpoch = 0;
  /** @type {Map<string, boolean>} */
  const lookupCache = new Map();
  /** @type {Map<string, Promise<boolean | null>>} */
  const pendingLookups = new Map();
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const recheckTimers = new Set();

  // ---------------------------------------------------------------------------
  // Small validation helpers (kept self-contained because content scripts
  // cannot use ES module imports without exposing extension resources).
  // ---------------------------------------------------------------------------

  function isValidUsername(value) {
    if (typeof value !== 'string') return false;
    if (value.length < 1 || value.length > MAX_USERNAME_LENGTH) return false;
    if (!USERNAME_PATTERN.test(value)) return false;
    if (value.startsWith('.') || value.endsWith('.') || value.includes('..')) return false;
    if (RESERVED_USERNAMES.has(value)) return false;
    return true;
  }

  function parsePathName(rawSegment) {
    if (typeof rawSegment !== 'string' || rawSegment.length === 0 || rawSegment.length > MAX_USERNAME_LENGTH) {
      return null;
    }
    if (rawSegment.includes('%')) return null;
    const lowered = rawSegment.toLowerCase();
    if (lowered !== rawSegment && !USERNAME_PATTERN.test(lowered)) return null;
    return isValidUsername(lowered) ? lowered : null;
  }

  function parseListRoute(pathname) {
    if (typeof pathname !== 'string' || pathname.length > 256) return null;
    const match = /^\/([^/]+)\/(followers|following)\/?$/.exec(pathname);
    if (!match) return null;
    const username = parsePathName(match[1]);
    if (!username) return null;
    return { username, list: match[2] };
  }

  function usernameFromProfileHref(href) {
    if (typeof href !== 'string' || href.length === 0 || href.length > 2048) return null;
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' || !INSTAGRAM_HOSTS.has(url.hostname)) return null;
    if (url.username !== '' || url.password !== '' || url.port !== '') return null;
    const match = /^\/([^/]+)\/?$/.exec(url.pathname);
    if (!match) return null;
    return parsePathName(match[1]);
  }

  function collapseText(value) {
    return (value || '').replace(/\s+/g, ' ').trim();
  }

  function normalizeLabel(value) {
    return collapseText(value).toLowerCase();
  }

  function normalizeHandleText(value) {
    let text = collapseText(value).toLowerCase();
    if (text.startsWith('@')) text = text.slice(1).trim();
    return text;
  }

  function listLabelFromText(text) {
    const normalized = normalizeLabel(text);
    return LIST_TITLES.has(normalized) ? normalized : null;
  }

  function locationKey() {
    return `${location.pathname}${location.search}${location.hash}`;
  }

  function urlFromHref(href) {
    try {
      return new URL(href, location.href);
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Visibility and list-context detection
  // ---------------------------------------------------------------------------

  function isElementShown(element, stopAt = null) {
    if (!element || !element.isConnected) return false;
    let node = element;
    while (node && node.nodeType === 1) {
      if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return false;
      let style;
      try {
        style = getComputedStyle(node);
      } catch {
        return false;
      }
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse'
      ) {
        return false;
      }
      if (node === stopAt || node === document.body || node === document.documentElement) break;
      node = node.parentElement;
    }
    return true;
  }

  function isInteractive(element, boundary) {
    let node = element;
    while (node && node !== boundary) {
      const tag = node.localName;
      const role = node.getAttribute('role');
      if (
        tag === 'a' ||
        tag === 'button' ||
        tag === 'select' ||
        tag === 'input' ||
        tag === 'textarea' ||
        role === 'button' ||
        role === 'link' ||
        role === 'tab' ||
        role === 'menuitem'
      ) {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  /**
   * Identify the title of a Followers/Following dialog. Semantic headings are
   * preferred; a bounded tree walk checks leaf text for Instagram builds that
   * do not expose heading semantics. Interactive labels such as row
   * "Following" buttons are ignored.
   */
  function getListTitle(dialog) {
    if (!dialog) return null;

    const ariaLabel = normalizeLabel(dialog.getAttribute('aria-label'));
    const ariaMatch = /^(followers|following)(?: list)?$/.exec(ariaLabel);
    if (ariaMatch) {
      return { el: dialog, list: ariaMatch[1] };
    }

    const headings = dialog.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]');
    const headingLimit = Math.min(headings.length, 30);
    for (let index = 0; index < headingLimit; index += 1) {
      const heading = headings[index];
      if (heading.closest('[role="dialog"]') !== dialog) continue;
      if (!isElementShown(heading, dialog)) continue;
      if (isInteractive(heading, dialog)) continue;
      const list = listLabelFromText(heading.textContent);
      if (list) return { el: heading, list };
    }

    if (typeof document.createTreeWalker === 'function') {
      const walker = document.createTreeWalker(dialog, NodeFilter.SHOW_ELEMENT);
      let visited = 0;
      let node = walker.nextNode();
      while (node && visited < MAX_TITLE_WALK) {
        visited += 1;
        const element = node;
        node = walker.nextNode();
        if (element.closest('[role="dialog"]') !== dialog) continue;
        if (element.children.length !== 0) continue;
        if (element.hasAttribute(BADGE_ATTRIBUTE)) continue;
        if (isInteractive(element, dialog)) continue;
        if (!isElementShown(element, dialog)) continue;
        const list = listLabelFromText(element.textContent);
        if (list) return { el: element, list };
      }
    }

    return null;
  }

  /**
   * Return the active list context, or null. Only the topmost visible dialog
   * is considered so badges are never shown through an unrelated overlay.
   */
  function findActiveContext() {
    const dialogs = document.querySelectorAll('[role="dialog"]');
    let topmostDialog = null;
    for (const dialog of dialogs) {
      if (isElementShown(dialog)) topmostDialog = dialog;
    }
    if (topmostDialog) {
      const titleInfo = getListTitle(topmostDialog);
      if (!titleInfo) return null;
      return { root: topmostDialog, kind: 'dialog', list: titleInfo.list };
    }

    const route = parseListRoute(location.pathname);
    if (!route) return null;

    const mains = document.querySelectorAll('main, [role="main"]');
    for (const main of mains) {
      if (isElementShown(main)) {
        return { root: main, kind: 'route', list: route.list, username: route.username };
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Entry extraction
  // ---------------------------------------------------------------------------

  function isHtmlElement(node) {
    return !!node && node.nodeType === 1 && node.namespaceURI === XHTML_NAMESPACE;
  }

  function shortElementText(element) {
    if (!element) return '';
    const raw = element.textContent || '';
    if (raw.length > 240) return '';
    return normalizeLabel(raw);
  }

  function elementHasSuggestionLabel(element) {
    if (!element) return false;
    if (SUGGESTION_LABELS.has(shortElementText(element))) return true;
    const heading = element.querySelector?.('h1, h2, h3, h4, h5, h6, [role="heading"]');
    if (heading && SUGGESTION_LABELS.has(shortElementText(heading))) return true;
    return false;
  }

  /**
   * Decide whether a row group sits under a "Suggested for you" heading.
   * Checking once per group (rather than per row) keeps the scan linear and
   * correctly excludes every row in a suggestion block, not just the first.
   */
  function groupIsInSuggestions(groupParent, firstRow, root) {
    for (const child of groupParent.children) {
      if (child === firstRow) break;
      if (elementHasSuggestionLabel(child)) return true;
    }
    let child = groupParent;
    let parent = groupParent.parentElement;
    let levels = 0;
    while (parent && parent !== root && levels < 30) {
      for (const sibling of parent.children) {
        if (sibling === child) break;
        if (elementHasSuggestionLabel(sibling)) return true;
      }
      child = parent;
      parent = parent.parentElement;
      levels += 1;
    }
    return false;
  }

  function findPlacementElement(rowInfo) {
    const { anchors, username, row } = rowInfo;
    const connectedAnchors = anchors.filter(
      (anchor) => anchor.isConnected && row.contains(anchor)
    );

    // 1. Anchor whose visible text is the username itself.
    for (const anchor of connectedAnchors) {
      if (normalizeHandleText(anchor.textContent) === username) {
        return anchor;
      }
    }

    // 2. Leaf text element showing exactly the username.
    const candidates = row.querySelectorAll('span, div, p, strong, b');
    for (const candidate of candidates) {
      if (!isHtmlElement(candidate) || candidate.children.length !== 0) continue;
      if (candidate.hasAttribute(BADGE_ATTRIBUTE)) continue;
      if (candidate.closest('button, [role="button"]')) continue;
      if (normalizeHandleText(candidate.textContent) === username) {
        // Prefer placing the badge after the enclosing profile link rather
        // than inside it, so the badge is not part of the clickable link.
        const link = candidate.closest('a[href]');
        return link && row.contains(link) ? link : candidate;
      }
    }

    // 3. Fall back to a profile anchor that carries text, then any anchor.
    for (const anchor of connectedAnchors) {
      if (normalizeHandleText(anchor.textContent) !== '') return anchor;
    }
    return connectedAnchors[0] || null;
  }

  /**
   * Extract entries from the rendered list inside `root`.
   *
   * Rows are discovered structurally: each profile anchor belongs to the
   * highest ancestor that still contains exactly one distinct username; row
   * groups are then formed by shared parent. The first group with two or more
   * rows is used. Single-row lists require an action control so profile header
   * fragments are not mistaken for list entries. Explicit "Suggested for you"
   * blocks are excluded.
   */
  function extractEntries(root) {
    if (!root) return [];
    const anchorNodes = root.querySelectorAll('a[href]');
    const anchors = [];
    const limit = Math.min(anchorNodes.length, MAX_ANCHORS_SCANNED);
    for (let index = 0; index < limit; index += 1) {
      const anchor = anchorNodes[index];
      if (!isHtmlElement(anchor)) continue;
      if (anchor.closest(`[${BADGE_ATTRIBUTE}]`)) continue;
      const href = anchor.getAttribute('href');
      const username = usernameFromProfileHref(href);
      if (!username) continue;
      anchors.push({ anchor, username });
    }
    if (anchors.length === 0) return [];

    /** @type {Map<Element, Set<string>>} */
    const ancestorUsernames = new Map();
    for (const info of anchors) {
      let node = info.anchor;
      let depth = 0;
      while (node && node !== root && depth < 80) {
        let usernames = ancestorUsernames.get(node);
        if (!usernames) {
          usernames = new Set();
          ancestorUsernames.set(node, usernames);
        }
        usernames.add(info.username);
        node = node.parentElement;
        depth += 1;
      }
    }

    const ACTION_CONTROL_SELECTOR =
      'button, [role="button"], input[type="button"], input[type="submit"]';

    /**
     * Find the row element that owns a profile anchor. The nearest ancestor
     * that contains an action control (Following / Remove / Follow back) and
     * only this username is the row; this keeps two rows for the same
     * username separate. Rows without an action control fall back to the
     * highest ancestor that still contains only this username.
     */
    function findRowForAnchor(anchor) {
      let node = anchor;
      let depth = 0;
      while (node && node !== root && depth < 80) {
        const names = ancestorUsernames.get(node);
        if (names && names.size > 1) break;
        if (node !== anchor && node.querySelector(ACTION_CONTROL_SELECTOR)) {
          return node;
        }
        node = node.parentElement;
        depth += 1;
      }
      let row = anchor;
      let fallbackDepth = 0;
      while (row.parentElement && row.parentElement !== root && fallbackDepth < 80) {
        const parentUsernames = ancestorUsernames.get(row.parentElement);
        if (!parentUsernames || parentUsernames.size !== 1) break;
        row = row.parentElement;
        fallbackDepth += 1;
      }
      return row;
    }

    /** @type {Map<Element, { row: Element, username: string, anchors: Element[] }>} */
    const rowsMap = new Map();
    for (const info of anchors) {
      const row = findRowForAnchor(info.anchor);
      let rowInfo = rowsMap.get(row);
      if (!rowInfo) {
        rowInfo = { row, username: info.username, anchors: [] };
        rowsMap.set(row, rowInfo);
      }
      if (rowInfo.username === info.username) {
        rowInfo.anchors.push(info.anchor);
      }
    }

    /** @type {Map<Element, Array<{ row: Element, username: string, anchors: Element[] }>>} */
    const groups = new Map();
    for (const rowInfo of rowsMap.values()) {
      if (!rowInfo.row.isConnected || !rowInfo.row.parentElement) continue;
      if (!isElementShown(rowInfo.row, root)) continue;
      const parent = rowInfo.row.parentElement;
      let group = groups.get(parent);
      if (!group) {
        group = [];
        groups.set(parent, group);
      }
      group.push(rowInfo);
    }

    // Drop groups that live inside a "Suggested for you" block.
    for (const [parent, rows] of [...groups.entries()]) {
      if (rows.length > 0 && groupIsInSuggestions(parent, rows[0].row, root)) {
        groups.delete(parent);
      }
    }

    let selected = null;
    for (const rows of groups.values()) {
      if (rows.length >= 2) {
        selected = rows;
        break;
      }
    }

    if (!selected) {
      let best = null;
      let bestScore = 0;
      for (const rows of groups.values()) {
        for (const rowInfo of rows) {
          let score = 0;
          if (rowInfo.row.querySelector(ACTION_CONTROL_SELECTOR)) score += 2;
          if (
            rowInfo.row.matches('li, [role="listitem"]') ||
            rowInfo.row.querySelector('li, [role="listitem"]')
          ) {
            score += 2;
          }
          const parent = rowInfo.row.parentElement;
          if (parent && parent.matches('ul, ol, [role="list"], [role="tabpanel"]')) score += 1;
          if (score >= 2 && score >= bestScore) {
            best = rowInfo;
            bestScore = score;
          }
        }
      }
      if (best) selected = [best];
    }

    if (!selected) return [];

    const entries = [];
    const usedElements = new Set();
    for (const rowInfo of selected) {
      const element = findPlacementElement(rowInfo);
      if (!element || usedElements.has(element)) continue;
      if (!rowInfo.row.contains(element)) continue;
      if (!element.parentNode) continue;
      usedElements.add(element);
      entries.push({ username: rowInfo.username, element, row: rowInfo.row });
      if (entries.length >= MAX_ROWS_PER_SCAN) break;
    }
    return entries;
  }

  // ---------------------------------------------------------------------------
  // Badge rendering
  // ---------------------------------------------------------------------------

  function createBadge() {
    const badge = document.createElement('span');
    badge.className = BADGE_CLASS;
    badge.setAttribute(BADGE_ATTRIBUTE, BADGE_ATTRIBUTE_VALUE);
    badge.setAttribute('role', 'note');
    badge.setAttribute('aria-label', BADGE_ARIA_LABEL);
    badge.title = BADGE_TITLE;
    badge.textContent = BADGE_TEXT;
    return badge;
  }

  function removeStrayBadges(allowedBadges = new Set()) {
    const existing = document.querySelectorAll(`[${BADGE_ATTRIBUTE}="${BADGE_ATTRIBUTE_VALUE}"]`);
    for (const badge of existing) {
      if (!allowedBadges.has(badge)) badge.remove();
    }
  }

  /**
   * Synchronize badges with the current entries and cached lookup results.
   * Existing badges are reused only when still immediately after the same
   * placement element and inside the active root; otherwise they are removed
   * and recreated once. No HTML parsing is involved.
   */
  function renderBadges(session, entries) {
    if (session !== activeSession) return;
    const nextBadges = new Map();
    const nextBadgeSet = new Set();

    for (const entry of entries) {
      if (lookupCache.get(entry.username) !== true) continue;
      const element = entry.element;
      if (
        !element ||
        !element.isConnected ||
        !element.parentNode ||
        !session.root.contains(element) ||
        !entry.row.contains(element)
      ) {
        continue;
      }
      let badge = session.activeBadges.get(element);
      const reusable =
        badge &&
        badge.isConnected &&
        badge.getAttribute(BADGE_ATTRIBUTE) === BADGE_ATTRIBUTE_VALUE &&
        badge.parentNode === element.parentNode &&
        element.nextSibling === badge;
      if (!reusable) {
        badge = createBadge();
        element.parentNode.insertBefore(badge, element.nextSibling);
      }
      nextBadges.set(element, badge);
      nextBadgeSet.add(badge);
    }

    for (const badge of session.activeBadges.values()) {
      if (!nextBadgeSet.has(badge)) badge.remove();
    }
    session.activeBadges = nextBadges;
    removeStrayBadges(nextBadgeSet);
  }

  // ---------------------------------------------------------------------------
  // Local username lookups through the background service worker
  // ---------------------------------------------------------------------------

  function invalidateLookups() {
    cacheEpoch += 1;
    lookupCache.clear();
    pendingLookups.clear();
  }

  function isContextInvalidatedError(error) {
    return !!(
      error &&
      typeof error === 'object' &&
      typeof error.message === 'string' &&
      error.message.includes('Extension context invalidated')
    );
  }

  function requestLookup(username, epoch) {
    const existing = pendingLookups.get(username);
    if (existing) return existing;

    const promise = Promise.resolve()
      .then(() => {
        if (!extensionAlive || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
          return null;
        }
        return chrome.runtime.sendMessage({ type: 'LOOKUP_USERNAME', username });
      })
      .then((response) => {
        if (epoch !== cacheEpoch || !extensionAlive) return null;
        if (
          !response ||
          typeof response !== 'object' ||
          response.ok !== true ||
          typeof response.follows !== 'boolean'
        ) {
          return null;
        }
        lookupCache.set(username, response.follows);
        return response.follows;
      })
      .catch((error) => {
        if (isContextInvalidatedError(error)) {
          extensionAlive = false;
          deactivateSession();
          stopWatcher();
        }
        return null;
      })
      .finally(() => {
        if (pendingLookups.get(username) === promise) pendingLookups.delete(username);
      });

    pendingLookups.set(username, promise);
    promise.then((result) => {
      if (result !== null && epoch === cacheEpoch && extensionAlive && activeSession) {
        scheduleScan(0);
      }
    });
    return promise;
  }

  // ---------------------------------------------------------------------------
  // Active-list scanning
  // ---------------------------------------------------------------------------

  function scheduleScan(delay = ENTRY_SCAN_DEBOUNCE_MS) {
    if (!activeSession || !extensionAlive) return;
    if (scanTimer !== null) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      performScan();
    }, delay);
  }

  function performScan() {
    const session = activeSession;
    if (!session || !extensionAlive) return;
    if (!session.root.isConnected || !isElementShown(session.root)) {
      attemptActivate();
      return;
    }
    if (session.urlKey !== locationKey()) {
      attemptActivate();
      return;
    }

    const entries = extractEntries(session.root);
    const epoch = cacheEpoch;
    for (const entry of entries) {
      if (lookupCache.has(entry.username) || pendingLookups.has(entry.username)) continue;
      requestLookup(entry.username, epoch);
    }
    renderBadges(session, entries);
  }

  function activate(context) {
    stopWatcher();
    if (activeSession) deactivateSession();
    invalidateLookups();

    const session = {
      root: context.root,
      kind: context.kind,
      list: context.list,
      urlKey: locationKey(),
      activeBadges: new Map(),
      entryObserver: null,
      rootObserver: null,
      visibilityObserver: null
    };

    session.entryObserver = new MutationObserver(() => {
      if (activeSession !== session) return;
      scheduleScan(ENTRY_SCAN_DEBOUNCE_MS);
    });
    session.entryObserver.observe(context.root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['href']
    });

    // Hidden/class changes on the list root itself can close a modal without
    // removing it, so watch only a small attribute set on the root node.
    session.visibilityObserver = new MutationObserver(() => {
      if (activeSession !== session) return;
      attemptActivate();
    });
    session.visibilityObserver.observe(context.root, {
      attributes: true,
      attributeFilter: ['hidden', 'aria-hidden', 'style', 'class']
    });

    if (document.body) {
      session.rootObserver = new MutationObserver(() => {
        if (activeSession !== session) return;
        // Portals (dialogs, overlays) are attached directly under <body>.
        // Re-evaluate context so a closed or covered list stops immediately.
        attemptActivate();
      });
      session.rootObserver.observe(document.body, { childList: true });
    }

    activeSession = session;
    scheduleScan(0);
  }

  function deactivateSession() {
    const session = activeSession;
    activeSession = null;
    if (scanTimer !== null) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    if (session) {
      session.entryObserver?.disconnect();
      session.rootObserver?.disconnect();
      session.visibilityObserver?.disconnect();
      for (const badge of session.activeBadges.values()) badge.remove();
      session.activeBadges.clear();
    }
    invalidateLookups();
    removeStrayBadges();
  }

  function attemptActivate() {
    if (!extensionAlive) return;
    const context = findActiveContext();

    if (activeSession) {
      if (context && context.root === activeSession.root) {
        activeSession.kind = context.kind;
        activeSession.list = context.list;
        activeSession.urlKey = locationKey();
        scheduleScan(0);
        return;
      }
      deactivateSession();
    }

    if (context) {
      activate(context);
      return;
    }

    // A dedicated list route may render its <main> asynchronously. Watch
    // briefly for it rather than polling or staying observed indefinitely.
    if (parseListRoute(location.pathname)) startWatcher('route');
  }

  // ---------------------------------------------------------------------------
  // Short-lived watcher: only used while a list is opening or hydrating
  // ---------------------------------------------------------------------------

  function stopWatcher() {
    if (!watcher) return;
    watcher.observer.disconnect();
    clearTimeout(watcher.timeout);
    if (watcher.checkTimer !== null) clearTimeout(watcher.checkTimer);
    watcher = null;
  }

  function startWatcher(kind) {
    if (watcher || !extensionAlive) return;
    const state = {
      kind,
      observer: null,
      timeout: null,
      checkTimer: null
    };
    state.observer = new MutationObserver(() => {
      if (watcher !== state || state.checkTimer !== null) return;
      state.checkTimer = setTimeout(() => {
        state.checkTimer = null;
        if (watcher !== state) return;
        attemptActivate();
      }, WATCH_DEBOUNCE_MS);
    });
    state.observer.observe(document.documentElement, { childList: true, subtree: true });
    state.timeout = setTimeout(
      () => {
        if (watcher === state) stopWatcher();
      },
      kind === 'route' ? ROUTE_WATCH_TIMEOUT_MS : OPEN_WATCH_TIMEOUT_MS
    );
    watcher = state;
  }

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------

  function matchesListTriggerText(text) {
    const normalized = normalizeLabel(text);
    if (normalized.length === 0 || normalized.length > 80) return false;
    return /^(?:\d[\d.,\s]*\s*)?(?:followers|following)$/.test(normalized);
  }

  function isListTrigger(target) {
    if (!(target instanceof Element)) return false;
    const anchor = target.closest('a[href]');
    if (anchor) {
      const url = urlFromHref(anchor.getAttribute('href'));
      if (url && url.protocol === 'https:' && INSTAGRAM_HOSTS.has(url.hostname) && parseListRoute(url.pathname)) {
        return true;
      }
    }

    let node = target;
    for (let depth = 0; depth < 5 && node && node !== document.body; depth += 1) {
      if (matchesListTriggerText(node.textContent || '')) return true;
      if (matchesListTriggerText(node.getAttribute('aria-label') || '')) return true;
      if (node.matches?.('a[href], button, [role="button"]')) break;
      node = node.parentElement;
    }
    return false;
  }

  function scheduleRecheck(delay) {
    const timer = setTimeout(() => {
      recheckTimers.delete(timer);
      attemptActivate();
    }, delay);
    recheckTimers.add(timer);
  }

  function onClick(event) {
    if (!extensionAlive) return;
    const target = event.target;
    if (!(target instanceof Element)) return;

    if (activeSession) {
      // Dialogs can be removed or covered after a click (close button,
      // backdrop, navigation, overlay). Re-evaluate once now and once after
      // common close transitions; no permanent timer is installed.
      scheduleRecheck(70);
      scheduleRecheck(450);
      return;
    }

    if (isListTrigger(target)) {
      startWatcher('open');
      scheduleRecheck(700);
    }
    // One cheap context check after any click lets an overlay close and
    // reveal a list underneath without installing a persistent observer.
    scheduleRecheck(80);
  }

  function onNavigationEvent() {
    if (!extensionAlive) return;
    scheduleRecheck(60);
    scheduleRecheck(350);
  }

  function onVisibilityChange() {
    if (!extensionAlive) return;
    if (document.visibilityState === 'visible') attemptActivate();
  }

  function onRuntimeMessage(message, sender) {
    if (!extensionAlive) return false;
    if (!sender || sender.id !== chrome.runtime?.id) return false;
    if (!message || typeof message !== 'object' || message.type !== 'IFT_DATA_CHANGED') return false;
    // Only the type field is meaningful. Clearing cached booleans forces fresh
    // lookups; no dataset content is ever accepted from a message.
    invalidateLookups();
    if (activeSession) scheduleScan(0);
    return false;
  }

  // ---------------------------------------------------------------------------
  // Bootstrap
  // ---------------------------------------------------------------------------

  function start() {
    window.addEventListener('click', onClick, true);
    window.addEventListener('popstate', onNavigationEvent);
    window.addEventListener('hashchange', onNavigationEvent);
    // Only react to bfcache restores; the initial pageshow fires right after
    // load and would otherwise cause a redundant scan on every page.
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) onNavigationEvent();
    });
    document.addEventListener('visibilitychange', onVisibilityChange);

    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage?.addListener) {
      chrome.runtime.onMessage.addListener(onRuntimeMessage);
    }

    attemptActivate();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
