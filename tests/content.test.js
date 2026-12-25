import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXTENSION_ID,
  createContentHarness,
  dialogHtml,
  rowHtml,
  sleep,
  waitFor
} from './helpers/content-harness.js';

function tracker(t) {
  const harnesses = [];
  t.after(() => {
    for (const harness of harnesses) harness.close();
  });
  return (options) => {
    const harness = createContentHarness(options);
    harnesses.push(harness);
    return harness;
  };
}

function profileBody(extra = '') {
  return `
    <header>
      <a href="/alice/">alice</a>
      <a href="/alice/followers/">1,234 followers</a>
      <a href="/alice/following/">321 following</a>
    </header>
    <main>
      <article>
        <a href="/bob/">bob</a>
        <p>Feed post text mentioning followers and following.</p>
      </article>
      <section class="suggested">
        <h2>Suggested for you</h2>
        ${rowHtml('dave')}
        ${rowHtml('erin')}
      </section>
    </main>
    ${extra}
  `;
}

test('no badges, lookups or observers on non-list pages', async (t) => {
  const make = tracker(t);
  const urls = [
    'https://www.instagram.com/',
    'https://www.instagram.com/alice/',
    'https://www.instagram.com/reels/',
    'https://www.instagram.com/reel/abc123/',
    'https://www.instagram.com/explore/',
    'https://www.instagram.com/explore/search/',
    'https://www.instagram.com/direct/inbox/',
    'https://www.instagram.com/notifications/',
    'https://www.instagram.com/alice/p/abc123/',
    'https://www.instagram.com/stories/alice/123/'
  ];
  for (const url of urls) {
    const harness = make({ url, body: profileBody(), follows: ['alice', 'bob', 'dave', 'erin'] });
    await sleep(120);
    assert.equal(harness.badges().length, 0, url);
    assert.equal(harness.lookups.length, 0, url);
    assert.equal(harness.observerStats.active, 0, url);
  }
});

test('badges known followers inside a Followers dialog and cleans up on close', async (t) => {
  const make = tracker(t);
  const harness = make({
    body: dialogHtml({ rows: [rowHtml('alice'), rowHtml('bob'), rowHtml('carol')] }),
    follows: ['alice', 'carol']
  });
  await waitFor(() => harness.badges().length === 2, 'two badges');

  const aliceRow = harness.document.querySelector('.row[data-user="alice"]');
  const bobRow = harness.document.querySelector('.row[data-user="bob"]');
  const carolRow = harness.document.querySelector('.row[data-user="carol"]');
  assert.equal(aliceRow.querySelectorAll('[data-ift-badge]').length, 1);
  assert.equal(bobRow.querySelectorAll('[data-ift-badge]').length, 0);
  assert.equal(carolRow.querySelectorAll('[data-ift-badge]').length, 1);

  const badge = aliceRow.querySelector('[data-ift-badge]');
  assert.equal(badge.textContent, 'Follows You');
  assert.equal(badge.className, 'ift-follows-you-badge');
  assert.equal(badge.getAttribute('data-ift-badge'), 'insta-follow-tag');
  assert.equal(badge.getAttribute('role'), 'note');
  assert.match(badge.getAttribute('aria-label'), /not live Instagram data/i);
  assert.match(badge.title, /not live Instagram data/i);
  assert.equal(badge.previousElementSibling, aliceRow.querySelector('a.name'));
  assert.equal(badge.closest('button'), null);

  assert.deepEqual(harness.lookupUsernames().sort(), ['alice', 'bob', 'carol']);
  assert.ok(harness.observerStats.active >= 1);

  harness.document.getElementById('list-dialog').remove();
  await waitFor(() => harness.badges().length === 0, 'badges removed');
  await waitFor(() => harness.observerStats.active === 0, 'observers disconnected');

  // With the list closed and no trigger click, a new dialog must not be
  // scanned and no lookups may be issued.
  const lookupsBefore = harness.lookups.length;
  harness.document.body.insertAdjacentHTML(
    'beforeend',
    dialogHtml({ id: 'second', rows: [rowHtml('alice'), rowHtml('carol')] })
  );
  await sleep(150);
  assert.equal(harness.badges().length, 0);
  assert.equal(harness.lookups.length, lookupsBefore);
  assert.equal(harness.observerStats.active, 0);
});

test('recognizes Following dialogs, aria-label titles and leaf-text titles', async (t) => {
  const make = tracker(t);
  const variants = [
    dialogHtml({ title: 'Following', rows: [rowHtml('alice'), rowHtml('bob')] }),
    dialogHtml({ title: '', ariaLabel: 'Followers', rows: [rowHtml('alice'), rowHtml('bob')] }),
    dialogHtml({ title: '', ariaLabel: 'Following list', rows: [rowHtml('alice'), rowHtml('bob')] }),
    `<div role="dialog"><div class="title">Followers</div><div class="list">${rowHtml('alice')}${rowHtml('bob')}</div></div>`
  ];
  for (const body of variants) {
    const harness = make({ body, follows: ['alice'] });
    await waitFor(() => harness.badges().length === 1, 'one badge');
    assert.equal(harness.badges()[0].closest('.row').dataset.user, 'alice');
  }
});

test('does not treat row action buttons or unrelated dialog titles as list titles', async (t) => {
  const make = tracker(t);
  const bodies = [
    `<div role="dialog"><div class="list">${rowHtml('alice')}${rowHtml('bob')}</div></div>`,
    `<div role="dialog"><h2>Suggested accounts</h2><div class="list">${rowHtml('alice')}${rowHtml('bob')}</div></div>`,
    `<div role="dialog"><h2>Followers you might know</h2><div class="list">${rowHtml('alice')}${rowHtml('bob')}</div></div>`
  ];
  for (const body of bodies) {
    const harness = make({ body, follows: ['alice', 'bob'] });
    await sleep(150);
    assert.equal(harness.badges().length, 0);
    assert.equal(harness.lookups.length, 0);
    assert.equal(harness.observerStats.active, 0);
  }
});

test('excludes every row in Suggested for you blocks, flat or nested', async (t) => {
  const make = tracker(t);
  const suggestionRows = [rowHtml('dave'), rowHtml('erin'), rowHtml('frank')].join('');
  const extras = [
    `<div class="suggestions"><h2>Suggested for you</h2>${suggestionRows}</div>`,
    `<div class="suggestions"><h2>Suggested for you</h2><div class="inner">${suggestionRows}</div></div>`,
    `<div class="suggestions"><div class="label">Suggested for you</div><div class="inner">${suggestionRows}</div></div>`
  ];
  for (const extra of extras) {
    const harness = make({
      body: dialogHtml({ rows: [rowHtml('alice'), rowHtml('bob')], extra }),
      follows: ['alice', 'bob', 'dave', 'erin', 'frank']
    });
    await waitFor(() => harness.badges().length === 2, 'two main badges');
    assert.deepEqual(harness.lookupUsernames().sort(), ['alice', 'bob']);
    const badged = harness.badges().map((badge) => badge.closest('.row').dataset.user).sort();
    assert.deepEqual(badged, ['alice', 'bob']);
  }
});

test('badges dynamically added rows and removes badges when rows disappear', async (t) => {
  const make = tracker(t);
  const harness = make({
    body: dialogHtml({ rows: [rowHtml('alice'), rowHtml('bob')] }),
    follows: ['alice', 'bob', 'carol']
  });
  await waitFor(() => harness.badges().length === 2, 'initial badges');

  const list = harness.document.querySelector('.list');
  list.insertAdjacentHTML('beforeend', rowHtml('carol'));
  await waitFor(() => harness.badges().length === 3, 'carol badge');
  assert.equal(harness.document.querySelector('.row[data-user="carol"] [data-ift-badge]').textContent, 'Follows You');

  harness.document.querySelector('.row[data-user="carol"]').remove();
  await waitFor(() => harness.badges().length === 2, 'carol badge removed');
  assert.equal(harness.document.querySelectorAll('.row[data-user="carol"]').length, 0);
});

test('deduplicates lookups and badges for repeated usernames', async (t) => {
  const make = tracker(t);
  const harness = make({
    body: dialogHtml({ rows: [rowHtml('alice'), rowHtml('alice'), rowHtml('bob')] }),
    follows: ['alice']
  });
  await waitFor(() => harness.badges().length === 2, 'two alice badges');
  assert.deepEqual(harness.lookupUsernames().sort(), ['alice', 'bob']);
  assert.equal(harness.document.querySelector('.row[data-user="bob"] [data-ift-badge]'), null);
});

test('deduplicates in-flight lookups for the same username', async (t) => {
  const make = tracker(t);
  const pending = new Map();
  const harness = make({
    body: dialogHtml({ rows: [rowHtml('alice'), rowHtml('alice')] }),
    lookupImpl: (message) =>
      new Promise((resolve) => {
        pending.set(message.username, resolve);
      })
  });
  await waitFor(() => pending.has('alice'), 'pending lookup');
  await sleep(100);
  assert.equal(harness.lookupUsernames().filter((name) => name === 'alice').length, 1);
  assert.equal(harness.badges().length, 0);

  pending.get('alice')({ ok: true, follows: true });
  await waitFor(() => harness.badges().length === 2, 'two badges after resolve');
});

test('IFT_DATA_CHANGED invalidates cached lookups and refreshes badges', async (t) => {
  const make = tracker(t);
  const harness = make({
    body: dialogHtml({ rows: [rowHtml('alice'), rowHtml('bob')] }),
    follows: []
  });
  await waitFor(() => harness.lookupUsernames().length === 2, 'initial lookups');
  await sleep(80);
  assert.equal(harness.badges().length, 0);

  harness.follows.add('alice');
  harness.dispatchRuntimeMessage({ type: 'IFT_DATA_CHANGED' });
  await waitFor(() => harness.badges().length === 1, 'alice badge after data change');
  assert.equal(harness.badges()[0].closest('.row').dataset.user, 'alice');
  assert.equal(harness.lookupUsernames().filter((name) => name === 'alice').length, 2);

  // Messages from another sender or of another type are ignored.
  const lookupsBefore = harness.lookups.length;
  harness.dispatchRuntimeMessage({ type: 'IFT_DATA_CHANGED' }, { id: 'someone-else' });
  harness.dispatchRuntimeMessage({ type: 'OTHER_MESSAGE' });
  harness.dispatchRuntimeMessage(null);
  await sleep(100);
  assert.equal(harness.lookups.length, lookupsBefore);
  assert.equal(harness.badges().length, 1);
});

test('a stale lookup resolving after the list closes never inserts a badge', async (t) => {
  const make = tracker(t);
  const deferred = [];
  const harness = make({
    url: 'https://www.instagram.com/alice/',
    body: profileBody('<div id="portal"></div>'),
    lookupImpl: (message) =>
      new Promise((resolve) => {
        deferred.push({ username: message.username, resolve });
      })
  });

  const trigger = harness.document.querySelector('a[href="/alice/followers/"]');
  harness.click(trigger);
  await waitFor(() => harness.observerStats.active >= 1, 'watcher started');
  harness.document.body.insertAdjacentHTML(
    'beforeend',
    dialogHtml({ rows: [rowHtml('alice'), rowHtml('bob')] })
  );
  await waitFor(() => deferred.length === 2, 'lookups started');

  harness.document.getElementById('list-dialog').remove();
  await waitFor(() => harness.observerStats.active === 0, 'observers stopped');

  for (const item of deferred) item.resolve({ ok: true, follows: true });
  await sleep(120);
  assert.equal(harness.badges().length, 0);

  // Reopening starts a fresh session with a fresh lookup; the stale response
  // must not have populated the new cache.
  harness.click(trigger);
  harness.document.body.insertAdjacentHTML(
    'beforeend',
    dialogHtml({ id: 'reopened', rows: [rowHtml('alice'), rowHtml('bob')] })
  );
  await waitFor(() => deferred.length === 4, 'fresh lookups');
  await sleep(80);
  assert.equal(harness.badges().length, 0);
  deferred[2].resolve({ ok: true, follows: true });
  deferred[3].resolve({ ok: true, follows: false });
  await waitFor(() => harness.badges().length === 1, 'fresh badge');
  assert.equal(harness.badges()[0].closest('.row').dataset.user, 'alice');
});

test('clicking a followers trigger watches briefly for the dialog, then stops on close', async (t) => {
  const make = tracker(t);
  const harness = make({
    url: 'https://www.instagram.com/alice/',
    body: profileBody(),
    follows: ['alice', 'bob']
  });
  assert.equal(harness.observerStats.active, 0);

  const trigger = harness.document.querySelector('a[href="/alice/followers/"]');
  harness.click(trigger);
  await waitFor(() => harness.observerStats.active === 1, 'watcher observer');

  harness.document.body.insertAdjacentHTML(
    'beforeend',
    dialogHtml({ rows: [rowHtml('alice'), rowHtml('bob')] })
  );
  await waitFor(() => harness.badges().length === 2, 'badges after trigger');
  // Watcher is disconnected and replaced by the active-session observers.
  assert.equal(harness.observerStats.instances[0].active, false);
  assert.ok(harness.observerStats.active >= 1);

  // Hiding the dialog without removing it must also clean up.
  const dialog = harness.document.getElementById('list-dialog');
  dialog.style.display = 'none';
  await waitFor(() => harness.badges().length === 0, 'badges removed on hide');
  await waitFor(() => harness.observerStats.active === 0, 'observers stopped on hide');
});

test('supports dedicated followers and following list routes inside main', async (t) => {
  const make = tracker(t);
  for (const [url, title] of [
    ['https://www.instagram.com/alice/followers/', 'followers'],
    ['https://www.instagram.com/alice/following', 'following']
  ]) {
    const harness = make({
      url,
      body: `<main><h1>${title}</h1><div class="list">${rowHtml('alice')}${rowHtml('bob')}</div></main>`,
      follows: ['bob']
    });
    await waitFor(() => harness.badges().length === 1, `${title} badge`);
    assert.equal(harness.badges()[0].closest('.row').dataset.user, 'bob');
  }

  const hidden = make({
    url: 'https://www.instagram.com/alice/followers/',
    body: `<main style="display:none"><div class="list">${rowHtml('alice')}${rowHtml('bob')}</div></main>`,
    follows: ['alice']
  });
  await sleep(150);
  assert.equal(hidden.badges().length, 0);
  assert.equal(hidden.lookups.length, 0);
});

test('a non-list dialog on top hides badges until it closes', async (t) => {
  const make = tracker(t);
  const harness = make({
    url: 'https://www.instagram.com/alice/followers/',
    body: `<main><div class="list">${rowHtml('alice')}${rowHtml('bob')}</div></main>`,
    follows: ['alice', 'bob']
  });
  await waitFor(() => harness.badges().length === 2, 'route badges');

  harness.document.body.insertAdjacentHTML(
    'beforeend',
    '<div role="dialog" id="post-dialog" aria-label="Post"><p>Post viewer</p></div>'
  );
  await waitFor(() => harness.badges().length === 0, 'badges hidden under overlay');

  harness.document.getElementById('post-dialog').remove();
  await waitFor(() => harness.badges().length === 2, 'badges restored');
});

test('switching list content or title updates badges without stale entries', async (t) => {
  const make = tracker(t);
  const harness = make({
    body: dialogHtml({ rows: [rowHtml('alice'), rowHtml('bob')] }),
    follows: ['alice', 'carol']
  });
  await waitFor(() => harness.badges().length === 1, 'alice badge');

  // Same dialog root, title changes to Following and rows are replaced.
  harness.document.querySelector('h2').textContent = 'Following';
  const list = harness.document.querySelector('.list');
  list.textContent = '';
  list.insertAdjacentHTML('beforeend', rowHtml('carol') + rowHtml('dave'));
  await waitFor(() => harness.badges().length === 1, 'carol badge');
  assert.equal(harness.badges()[0].closest('.row').dataset.user, 'carol');
  assert.equal(harness.document.querySelector('.row[data-user="alice"]'), null);
});

test('closing one list dialog and opening another via a click activates the new list', async (t) => {
  const make = tracker(t);
  const harness = make({
    body: dialogHtml({ rows: [rowHtml('alice'), rowHtml('bob')] }),
    follows: ['alice', 'carol']
  });
  await waitFor(() => harness.badges().length === 1, 'alice badge');

  // Simulate clicking a "Following" tab inside the dialog, then the old dialog
  // is replaced by the Following dialog.
  harness.click(harness.document.querySelector('.row[data-user="alice"] button'));
  harness.document.getElementById('list-dialog').remove();
  harness.document.body.insertAdjacentHTML(
    'beforeend',
    dialogHtml({ id: 'following-dialog', title: 'Following', rows: [rowHtml('carol'), rowHtml('dave')] })
  );
  await waitFor(() => harness.badges().length === 1, 'carol badge in new dialog');
  assert.equal(harness.badges()[0].closest('.row').dataset.user, 'carol');
  assert.equal(harness.document.querySelector('.row[data-user="alice"]'), null);
});

test('single-row lists require an action control or list semantics', async (t) => {
  const make = tracker(t);
  const withButton = make({
    body: dialogHtml({ rows: [rowHtml('alice')] }),
    follows: ['alice']
  });
  await waitFor(() => withButton.badges().length === 1, 'single row with button');

  const withoutButton = make({
    body: dialogHtml({ rows: [rowHtml('alice', { button: '' })] }),
    follows: ['alice']
  });
  await sleep(150);
  assert.equal(withoutButton.badges().length, 0);
  assert.equal(withoutButton.lookups.length, 0);

  const listItem = make({
    body: `<div role="dialog"><h2>Followers</h2><ul><li>${rowHtml('alice', { button: '' })}</li></ul></div>`,
    follows: ['alice']
  });
  await waitFor(() => listItem.badges().length === 1, 'single list item');
});

test('ignores malformed, external and non-profile links inside a list', async (t) => {
  const make = tracker(t);
  const rows = [
    rowHtml('alice'),
    '<div class="row"><a href="https://evil.example/bob/">bob</a><button>Following</button></div>',
    '<div class="row"><a href="/%63arol/">carol</a><button>Following</button></div>',
    '<div class="row"><a href="/dave/p/">dave</a><button>Following</button></div>',
    '<div class="row"><a href="/explore/">explore</a><button>Following</button></div>',
    '<div class="row"><a href="http://www.instagram.com/erin/">erin</a><button>Following</button></div>',
    '<div class="row"><a href="/frank/followers/">frank</a><button>Following</button></div>',
    '<div class="row"><a href="https://www.instagram.com:8443/grace/">grace</a><button>Following</button></div>'
  ];
  const harness = make({
    body: dialogHtml({ rows }),
    follows: ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace']
  });
  await waitFor(() => harness.badges().length === 1, 'only alice badge');
  assert.deepEqual(harness.lookupUsernames(), ['alice']);
  assert.equal(harness.badges()[0].closest('.row').dataset.user, 'alice');
});

test('stops cleanly when the extension context is invalidated', async (t) => {
  const make = tracker(t);
  const harness = make({
    body: dialogHtml({ rows: [rowHtml('alice'), rowHtml('bob')] }),
    lookupImpl: () => Promise.reject(new Error('Extension context invalidated.'))
  });
  await waitFor(() => harness.lookupUsernames().length >= 1, 'lookup attempted');
  await waitFor(() => harness.observerStats.active === 0, 'observers stopped');
  assert.equal(harness.badges().length, 0);

  const lookupsBefore = harness.lookups.length;
  harness.dispatchRuntimeMessage({ type: 'IFT_DATA_CHANGED' });
  await sleep(100);
  assert.equal(harness.lookups.length, lookupsBefore);
  assert.equal(harness.badges().length, 0);
});

test('ignores lookup responses that are malformed or denied', async (t) => {
  const make = tracker(t);
  const responses = [
    null,
    { ok: false, error: 'FORBIDDEN' },
    { ok: true, follows: 'yes' },
    { ok: true, follows: true, extra: 'ignored' }
  ];
  let index = 0;
  const harness = make({
    body: dialogHtml({ rows: [rowHtml('alice'), rowHtml('bob')] }),
    lookupImpl: () => Promise.resolve(responses[index++ % responses.length])
  });
  await waitFor(() => harness.lookupUsernames().length === 2, 'lookups');
  await sleep(120);
  assert.equal(harness.badges().length, 0);
  assert.equal(EXTENSION_ID, 'test-extension-id');
});
