import { MAX_USERNAME_LENGTH } from './constants.js';

/**
 * Top-level Instagram routes that are never account usernames. This list is
 * intentionally applied in addition to the character/length checks.
 */
const RESERVED_USERNAMES = new Set([
  'about',
  'accounts',
  'accountscenter',
  'ads',
  'api',
  'archive',
  'business',
  'challenge',
  'community',
  'create',
  'developer',
  'developers',
  'direct',
  'directory',
  'discover',
  'download',
  'edit',
  'emails',
  'embed',
  'explore',
  'facebook',
  'favicon.ico',
  'followers',
  'following',
  'graphql',
  'help',
  'home',
  'ig',
  'images',
  'invite',
  'legal',
  'lite',
  'location',
  'locations',
  'login',
  'logout',
  'manifest.json',
  'messages',
  'messenger',
  'nametag',
  'notification',
  'notifications',
  'oauth',
  'oembed',
  'p',
  'press',
  'privacy',
  'professional',
  'profile',
  'reel',
  'reels',
  'robots.txt',
  'saved',
  'search',
  'serviceworker',
  'session',
  'sessions',
  'settings',
  'signin',
  'signup',
  'static',
  'stories',
  'story',
  'sw.js',
  'tagged',
  'terms',
  'tv',
  'web',
  'webclient',
  'your_activity'
]);

const USERNAME_PATTERN = /^[a-z0-9._]+$/;
const PROFILE_SEGMENT_PATTERN = /^[a-z0-9._]+$/;
const INSTAGRAM_HOSTS = new Set(['www.instagram.com', 'instagram.com']);

/**
 * Validate an already-normalized username.
 *
 * Instagram usernames are 1–30 characters of ASCII letters, digits, periods
 * and underscores. A period may not start or end the name and two periods may
 * not be adjacent. Reserved routes are rejected so malformed URLs cannot be
 * mistaken for profiles.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidUsername(value) {
  if (typeof value !== 'string') return false;
  if (value.length < 1 || value.length > MAX_USERNAME_LENGTH) return false;
  if (!USERNAME_PATTERN.test(value)) return false;
  if (value.startsWith('.') || value.endsWith('.') || value.includes('..')) return false;
  if (RESERVED_USERNAMES.has(value)) return false;
  return true;
}

/**
 * Normalize a candidate username for storage and comparison.
 * Returns null when the value cannot be a valid username.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeUsername(value) {
  if (typeof value !== 'string') return null;
  if (value.length > 256) return null;

  let candidate = value.trim();
  if (candidate.startsWith('@')) {
    candidate = candidate.slice(1).trim();
  }
  candidate = candidate.toLowerCase();

  return isValidUsername(candidate) ? candidate : null;
}

function decodePathSegment(segment) {
  if (segment.length === 0 || segment.length > MAX_USERNAME_LENGTH) return null;
  // Encoded paths are rejected rather than decoded so double-encoded traversal
  // and lookalike path tricks never reach username validation.
  if (segment.includes('%')) return null;
  if (!PROFILE_SEGMENT_PATTERN.test(segment)) return null;
  return isValidUsername(segment) ? segment : null;
}

/**
 * Parse a pathname that must be exactly `/username` or `/username/`.
 *
 * @param {string} pathname
 * @returns {string | null}
 */
export function profileUsernameFromPath(pathname) {
  if (typeof pathname !== 'string' || pathname.length > 256) return null;
  const match = /^\/([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  return decodePathSegment(match[1]);
}

function parseInstagramUrl(href, base) {
  if (typeof href !== 'string' || href.length === 0 || href.length > 2048) return null;
  let url;
  try {
    url = new URL(href, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (!INSTAGRAM_HOSTS.has(url.hostname)) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.port !== '') return null;
  return url;
}

/**
 * Extract a profile username from an Instagram profile link (used by the
 * content script and general validation). Only `https://instagram.com/name`
 * and `https://www.instagram.com/name/` forms match.
 *
 * @param {unknown} href
 * @param {string} [base]
 * @returns {string | null}
 */
export function profileUsernameFromHref(href, base = 'https://www.instagram.com/') {
  const url = parseInstagramUrl(href, base);
  if (!url) return null;
  return profileUsernameFromPath(url.pathname);
}

/**
 * Parse the href stored in an Instagram export. Besides normal profile links,
 * exports may use the `/_u/<username>` form.
 *
 * @param {unknown} href
 * @returns {string | null}
 */
export function usernameFromExportHref(href) {
  const url = parseInstagramUrl(href, 'https://www.instagram.com/');
  if (!url) return null;
  const match = /^\/_u\/([^/]+)\/?$/.exec(url.pathname);
  if (match) {
    return decodePathSegment(match[1]);
  }
  return profileUsernameFromPath(url.pathname);
}

/**
 * Parse a Followers/Following list route:
 * `/username/followers/`, `/username/following/` and their non-trailing-slash
 * variants.
 *
 * @param {unknown} pathname
 * @returns {{ username: string, list: 'followers' | 'following' } | null}
 */
export function parseListRoute(pathname) {
  if (typeof pathname !== 'string' || pathname.length > 256) return null;
  const match = /^\/([^/]+)\/(followers|following)\/?$/.exec(pathname);
  if (!match) return null;
  const username = decodePathSegment(match[1]);
  if (!username) return null;
  return { username, list: match[2] };
}

export function isReservedUsername(value) {
  return typeof value === 'string' && RESERVED_USERNAMES.has(value);
}
