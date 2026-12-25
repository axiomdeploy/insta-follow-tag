import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isReservedUsername,
  isValidUsername,
  normalizeUsername,
  parseListRoute,
  profileUsernameFromHref,
  profileUsernameFromPath,
  usernameFromExportHref
} from '../src/utils/username.js';

test('isValidUsername accepts normal Instagram usernames', () => {
  for (const name of ['a', 'alice', 'alice.smith', 'a_b.c', 'user123', 'x'.repeat(30), '0']) {
    assert.equal(isValidUsername(name), true, name);
  }
});

test('isValidUsername rejects malformed, reserved and non-string values', () => {
  const invalid = [
    '',
    'x'.repeat(31),
    'Alice',
    '@alice',
    'alice smith',
    'alice-smith',
    'alice!',
    '.alice',
    'alice.',
    'alice..smith',
    'ali\nce',
    'алиса',
    'followers',
    'following',
    'explore',
    'reels',
    'accounts',
    null,
    undefined,
    42,
    {}
  ];
  for (const value of invalid) {
    assert.equal(isValidUsername(value), false, String(value));
  }
});

test('normalizeUsername trims, strips one leading @ and lowercases', () => {
  assert.equal(normalizeUsername('  @Alice.Smith  '), 'alice.smith');
  assert.equal(normalizeUsername('@@alice'), null);
  assert.equal(normalizeUsername('@ alice'), 'alice');
  assert.equal(normalizeUsername('ALICE'), 'alice');
  assert.equal(normalizeUsername(''), null);
  assert.equal(normalizeUsername('   '), null);
  assert.equal(normalizeUsername('@'), null);
  assert.equal(normalizeUsername('a'.repeat(257)), null);
  assert.equal(normalizeUsername(null), null);
  assert.equal(normalizeUsername(123), null);
});

test('profileUsernameFromPath only accepts a single profile segment', () => {
  assert.equal(profileUsernameFromPath('/alice'), 'alice');
  assert.equal(profileUsernameFromPath('/alice/'), 'alice');
  assert.equal(profileUsernameFromPath('/alice/p'), null);
  assert.equal(profileUsernameFromPath('/alice/followers'), null);
  assert.equal(profileUsernameFromPath('/'), null);
  assert.equal(profileUsernameFromPath('//alice'), null);
  assert.equal(profileUsernameFromPath('/%61lice'), null);
  assert.equal(profileUsernameFromPath('/explore'), null);
  assert.equal(profileUsernameFromPath('/alice?x=1'), null);
  assert.equal(profileUsernameFromPath(null), null);
});

test('profileUsernameFromHref requires https Instagram links without credentials or ports', () => {
  assert.equal(profileUsernameFromHref('https://www.instagram.com/alice/'), 'alice');
  assert.equal(profileUsernameFromHref('https://instagram.com/alice'), 'alice');
  assert.equal(profileUsernameFromHref('/alice', 'https://www.instagram.com/'), 'alice');
  assert.equal(profileUsernameFromHref('https://www.instagram.com/alice?igsh=abc'), 'alice');
  assert.equal(profileUsernameFromHref('http://www.instagram.com/alice'), null);
  assert.equal(profileUsernameFromHref('https://evil.example/alice'), null);
  assert.equal(profileUsernameFromHref('https://www.instagram.com.evil.example/alice'), null);
  assert.equal(profileUsernameFromHref('https://user:pass@www.instagram.com/alice'), null);
  assert.equal(profileUsernameFromHref('https://www.instagram.com:8443/alice'), null);
  // eslint-disable-next-line no-script-url -- deliberately checks script URL rejection
  assert.equal(profileUsernameFromHref('javascript:alert(1)'), null);
  assert.equal(profileUsernameFromHref('https://www.instagram.com/alice/p/'), null);
  assert.equal(profileUsernameFromHref(''), null);
  assert.equal(profileUsernameFromHref('x'.repeat(3000)), null);
});

test('usernameFromExportHref supports profile and /_u/ export links', () => {
  assert.equal(usernameFromExportHref('https://www.instagram.com/alice'), 'alice');
  assert.equal(usernameFromExportHref('https://www.instagram.com/_u/alice/'), 'alice');
  assert.equal(usernameFromExportHref('https://instagram.com/_u/alice'), 'alice');
  assert.equal(usernameFromExportHref('https://www.instagram.com/_u/%61lice'), null);
  assert.equal(usernameFromExportHref('https://www.instagram.com/_u/alice/extra'), null);
  assert.equal(usernameFromExportHref('http://www.instagram.com/alice'), null);
  assert.equal(usernameFromExportHref('https://evil.example/alice'), null);
  assert.equal(usernameFromExportHref('https://www.instagram.com/followers'), null);
  assert.equal(usernameFromExportHref(null), null);
});

test('parseListRoute accepts followers and following routes only', () => {
  assert.deepEqual(parseListRoute('/alice/followers/'), { username: 'alice', list: 'followers' });
  assert.deepEqual(parseListRoute('/alice/following'), { username: 'alice', list: 'following' });
  assert.deepEqual(parseListRoute('/alice.smith/followers'), {
    username: 'alice.smith',
    list: 'followers'
  });
  assert.equal(parseListRoute('/alice/followers/extra'), null);
  assert.equal(parseListRoute('/alice'), null);
  assert.equal(parseListRoute('/followers/alice'), null);
  assert.equal(parseListRoute('/explore/followers'), null);
  assert.equal(parseListRoute('/%61lice/followers'), null);
  assert.equal(parseListRoute('/alice/FOLLOWERS'), null);
  assert.equal(parseListRoute('/alice/followers?x=1'), null);
  assert.equal(parseListRoute(null), null);
});

test('isReservedUsername reports reserved top-level routes', () => {
  assert.equal(isReservedUsername('explore'), true);
  assert.equal(isReservedUsername('alice'), false);
  assert.equal(isReservedUsername(''), false);
});
