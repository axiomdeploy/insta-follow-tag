# Security Model

This document is the threat model for insta-follow-tag: it describes what the extension protects, what it explicitly does not protect against, and where each control lives in the code and tests.

> No software can be called “100% secure”. This is a small, local-only extension with a deliberately narrow attack surface; it is not a hardened boundary against a compromised browser, operating system or malicious extension.

## Assets and privacy goals

1. **Follower list confidentiality** — the set of usernames from the imported export must never leave the device.
2. **Snapshot integrity** — a failed, cancelled, interrupted, malformed or malicious import must not corrupt or partially replace the previous snapshot.
3. **Scope integrity** — labels must never appear outside visible Followers/Following lists.
4. **Least privilege** — no browser permissions beyond Instagram host access.
5. **Predictable behavior on hostile input** — a crafted ZIP or export JSON must fail safely with bounded resource use and fixed error messages.

## Trust boundaries

| Boundary | Untrusted side | Trusted side | Controls |
| --- | --- | --- | --- |
| Importer page ↔ ZIP/JSON | User-selected file contents | Importer tab, background | File-type checks, ZIP preflight, decompression limits, CRC32, strict UTF-8, JSON depth and record limits, fixed error codes |
| Importer page ↔ background | Extension page messages | Service worker | Sender URL check, port name check, strict message schemas, serialized mutation queue, per-session import IDs |
| Popup ↔ background | Extension page messages | Service worker | Sender URL check, strict schemas, explicit `confirm: true` for deletion |
| Instagram page ↔ content script | Page DOM (attacker-influenced HTML) | Isolated world content script + background | No page-JS injection, DOM-safe rendering, read-only URL/DOM parsing, bounded scans, no HTML sinks, strict sender check on lookups |
| Content script ↔ background | Web page messages | Service worker | Lookup messages accepted only from the top-frame Instagram content script; only booleans returned; usernames re-validated |
| Extension ↔ network | — | — | No network code in extension sources; CSP `connect-src 'none'`; no remote code |

Clearly **out of scope**: a compromised browser binary/profile, malware or a malicious extension running in the same profile, someone with access to your unlocked device reading IndexedDB directly, or Instagram itself changing behavior in ways that require broader DOM access.

## Permissions and manifest

`manifest.json` intentionally requests:

- **No `permissions` key at all** (no `tabs`, `storage`, `cookies`, `history`, `webRequest`, `downloads`, `scripting`, etc.).
- `host_permissions: ["https://www.instagram.com/*"]` only.
- A static content script (`src/content/content.js`, `src/content/badge.css`) at `document_idle`, `all_frames: false`, isolated world.
- A module service worker and a strict extension-page CSP:

  ```text
  default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none';
  frame-src 'none'; connect-src 'none'; img-src 'self'; style-src 'self'; font-src 'self';
  media-src 'none'; worker-src 'self'; manifest-src 'self'
  ```

  This blocks network connections, inline/remote scripts, `eval` in extension pages, framing and form submission from extension pages.

`scripts/verify-build.mjs` re-checks the manifest of the built extension, and `tests/security.test.js` asserts the same invariants plus absence of inline scripts/handlers.

## Data storage security

- IndexedDB database `insta-follow-tag` (version 1), object stores `followers` and `meta`.
- Follower records contain only `{ username }`; the original ZIP, file names and timestamps are not stored.
- `replaceFollowers` validates every input before opening a transaction, then clears and rewrites `followers`, writes dataset and last-import metadata and removes the active-import lease in **one** readwrite transaction. Any thrown request or quota error aborts the transaction; the previous snapshot and lease remain intact (covered by rollback tests with a simulated `QuotaExceededError`).
- `clearAllData` clears both stores in a single transaction and rolls back if either clear fails.
- `getStatus` treats inconsistent metadata (count mismatch, orphaned rows, unknown statuses) as `corrupt` without exposing records, and the popup offers recovery by re-importing or deleting all data.
- Import leases make concurrent imports impossible. On service-worker startup, any lease left in storage is converted to `interrupted` without touching the snapshot. Lookups during an active import continue to see only the previous snapshot.
- Deletion while an import is active clears the database first, then marks sessions finished and sends `IMPORT_ABORTED`. Late `COMMIT`/`FAILED`/`CANCEL` messages from an invalidated session are rejected, so cleared data cannot be resurrected.

## ZIP import hardening

All checks run on the raw bytes in the importer tab. Nothing is written to disk.

### Preflight before decompression (`src/importer/zip-preflight.js`)

1. **Size and structure** — archive ≤ 25 MiB; valid EOCD whose comment ends exactly at EOF; central directory ends exactly at the EOCD record; no ZIP64, no multi-disk archives.
2. **Central directory** — entry count ≤ 5,000; exactly `entriesTotal` entries parsed; no truncated headers; member names must decode as strict UTF-8.
3. **Entry names** — strict UTF-8; no NUL/control characters, bidi overrides or zero-width characters; no backslashes, colons, absolute paths or drive letters; no empty/dot/dot-dot segments; no single- or double-encoded traversal (`%2e`, `%2f`, `%5c`); max 512 characters and 16 segments; exact duplicate names rejected; symlink entries (Unix host, mode `0xA000`) rejected.
4. **Entry metadata** — encryption flags rejected (`ENCRYPTED_ARCHIVE`); patched-data flag rejected; only methods 0 (stored) and 8 (deflate); directory entries must be zero-length; individual uncompressed size ≤ 24 MiB; total uncompressed ≤ 64 MiB.
5. **Zip bombs** — compression ratio ≤ 120× once uncompressed size reaches 64 KiB; overlapping payloads or payloads starting inside the central directory rejected; local headers must agree with the central directory (name, method, flags, sizes, offsets).
6. **Relevance** — at least one member whose basename matches `followers_<digits>.json` is required (`NO_FOLLOWER_FILES`). Other members (including `following.json`, `relationships_following`, media, HTML reports) are never inflated. Names in nested folders are allowed as long as the basename matches.

### Loading and parsing (`src/importer/zip-importer.js`, `src/importer/parser.js`)

- JSZip 3.10.2 is invoked only after preflight passes, with `checkCRC32: false` and `createFolders: false`. Only the preflight-selected follower entries are inflated (`file.async('uint8array')`), so non-follower entries are never decompressed by JSZip.
- The inflated byte length must equal the central-directory uncompressed size, and the extension computes **its own CRC32** and compares it with the recorded CRC (`CRC_MISMATCH`).
- Follower bytes must be strict UTF-8 (`TextDecoder(..., { fatal: true })`); a single BOM is stripped.
- A lexical pre-scan rejects JSON nested deeper than 16 before `JSON.parse` is called. `JSON.parse` is used strictly as a data parser (never evaluated as code), and the security-relevant fields (`relationships_followers`, `relationships_following`, `value`, `title`, `href`) are read with own-property checks rather than prototype lookups.
- Only two export shapes are accepted: a top-level array, or an object whose only relationship key is `relationships_followers`. `relationships_following`, unknown wrappers and HTML `href` lists are rejected. A non-empty follower file with zero recognized entries raises `UNSUPPORTED_EXPORT_FORMAT`.
- Usernames are normalized and validated: trim, one optional leading `@`, lowercase, 1–30 ASCII characters `[a-z0-9._]`, no leading/trailing dot, no `..`, reserved Instagram routes rejected, percent-encoded paths rejected, and export `href` values must be `https://instagram.com/...` or `https://www.instagram.com/...` without credentials or a port.
- Hard caps: 250,000 records read; 100,000 unique followers. Duplicate usernames across records/shards are counted and skipped.
- Errors surface as fixed codes mapped to fixed user-facing strings (`src/utils/constants.js`). Raw parser/library messages, file names or page-supplied strings are never rendered as errors.

## Background controller hardening (`src/background/controller.js`)

- **Sender classification** — extension pages are trusted only when `sender.id` equals this extension and the URL is exactly `chrome-extension://<id>/src/popup/popup.html` or `.../src/importer/import.html` with no query, fragment or port. Instagram lookups require `sender.id`, top frame (`frameId === 0`), a tab with an integer id, `https://www.instagram.com` origin and both `sender.url` and `tab.url` on `https://www.instagram.com`.
- **Message schemas** — runtime messages must be plain objects with a known `type` and only allowed keys. `GET_STATUS` is popup-only. `LOOKUP_USERNAME` is Instagram-only and accepts a single already-normalized valid username; `CLEAR_ALL_DATA` is popup-only and requires literally `confirm: true`. Invalid messages return `{ ok: false, error }` with fixed codes and never throw.
- **Port protocol** — the `ift-importer` port is accepted only from the importer page. `IMPORT_BEGIN` allocates a UUID lease after startup recovery; messages must match the exact schema and the session’s `importId`; progress phases are allow-listed. `IMPORT_COMMIT` re-validates the usernames, report consistency (`recordsRead = imported + duplicates + invalidSkipped`), counts and limits inside the serialized mutation queue.
- **Serialized mutations** — begin, commit, failure, cancel, clear and startup recovery run through a promise queue, preventing interleaving. Lookups are read-only and bypass the queue; IndexedDB transactions keep them atomic.
- **No data in responses** — `GET_STATUS` exposes counts and dates only; `LOOKUP_USERNAME` returns `{ ok: true, follows: boolean }`. Broadcasts carry no payload.
- **Disconnect handling** — a dropped importer port converts the lease to `interrupted` unless the session already finished. After a successful commit, a later disconnect cannot change the stored result.
- **Unconfirmed commits** — if the importer loses contact after sending `IMPORT_COMMIT`, it reports `IMPORT_UNCONFIRMED` and deliberately does **not** send `IMPORT_FAILED`/`IMPORT_CANCEL`, avoiding a race with a commit that may have succeeded. The popup always shows the authoritative stored status.

## Popup and importer UI

- All dynamic text is written with `textContent`; there are no HTML sinks or inline event handlers.
- Deletion requires opening an inline confirmation (`aria-expanded`, focus moves to **Cancel**, Escape cancels, focus returns to the trigger) and then pressing **Delete All Local Data** inside it. The confirmation enumerates what is removed, what is not removed, cancellation of an in-progress import and that it cannot be undone.
- Buttons are disabled while operations are in flight; stale status responses cannot overwrite newer ones (load token).
- Errors shown to the user come from a fixed dictionary keyed by known error codes; unknown codes map to a generic message.
- The importer never displays success before receiving a successful `IMPORT_RESULT` from the background. Cancellation, timeout, port disconnect and abort each lead to a non-success panel.
- The popup footer contains the only external URL in extension pages: a plain `<a href="https://github.com/axiomdeploy" target="_blank" rel="noopener noreferrer">` with an `aria-label` and an inline SVG GitHub icon. It is a user-initiated navigation link, not a network request from extension code; no remote images, fonts or scripts are loaded. `tests/security.test.js` allows exactly this one URL and rejects every other absolute URL or remote reference in extension pages.

## Content script hardening (`src/content/content.js`, `src/content/badge.css`)

- Classic IIFE in the isolated world; no access to page JavaScript objects, no injected `<script>`, no monkey-patching of `fetch`/XHR, no `webRequest` interception and no calls to Instagram APIs.
- **Scope detection** is conservative:
  - Dedicated list routes only: `/username/followers` or `/username/following` (username must be a valid non-reserved handle without `%`), inside visible `<main>` content.
  - Dialogs (`role="dialog"`) only when the accessible title or a nearby heading/label is exactly “Followers” or “Following”; labels such as “Suggested accounts” or “Followers you might know” are rejected, and blocks under “Suggested for you” headings are excluded.
  - Any other visible dialog on top hides badges until it closes.
  - No badges on profile headers, feeds, Reels, Explore, Stories, DMs, search, comments or notifications — the script stays inactive unless a list interface matches, and only inspects inside the list root.
- **DOM safety** — badges are built with `createElement`/`textContent`/`setAttribute` and inserted after the enclosing profile link, never inside row buttons. The badge class uses `all: unset` plus `!important` square styling and static positioning; it does not modify Instagram stylesheets.
- **Bounded work** — at most 1,500 anchors / 600 rows per scan, bounded title and ancestor walks, debounced scans, no auto-scroll or crawling. Only rows actually rendered by Instagram are inspected.
- **Lookup hygiene** — one normalized username per message; in-memory cache and in-flight map deduplicate repeated rows; cached answers are dropped on `IFT_DATA_CHANGED`; stale responses from a closed list are discarded via session checks; non-boolean or denied responses are ignored.
- **Lifecycle cleanup** — list open watchers, observers and re-check timers are disconnected when the list closes, disappears, is hidden, is replaced, when navigation changes the route, when the tab is hidden and persisted, or when the extension context is invalidated. No observer runs while no list is open (aside from a short bounded watcher after a Followers/Following trigger click).
- **Runtime messages** — only `IFT_DATA_CHANGED` from this extension’s own runtime id is accepted; everything else is ignored.

## Vendored dependency review

- `vendor/jszip.min.js` — JSZip **v3.10.2**, downloaded from the npm `jszip@3.10.2` release, 97,781 bytes, SHA-256 `7f839b2d4688b845c105ebf5d2f9803075f91ea0fe72bdaac176c3a04dd3d2c1`. License: MIT (`vendor/JSZip-LICENSE.markdown`).
- It is loaded only by the local importer page via `<script src="../../vendor/jszip.min.js">` (allowed by `script-src 'self'`). No other vendor code exists.
- Static allowlist of potentially sensitive tokens in the vendored file:
  - `new Function` — **one** occurrence in the bundled `setimmediate` polyfill (`"function"!=typeof e&&(e=new Function(""+e))`). The extension never calls `setImmediate`; the importer calls only `loadAsync` and `file.async`, which do not reach this path. Even if reached, the extension-page CSP (`script-src 'self'`, no `'unsafe-eval'`) blocks `new Function`.
  - `importScripts` — **one** occurrence used only as a feature test (`r.postMessage&&!r.importScripts`) inside the polyfill; JSZip never calls it.
  - Zero occurrences of `fetch(`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, `eval(`, `localStorage`, `document.cookie`.
- `npm audit --audit-level=high` is run in CI and locally. Dev dependencies are exact-pinned, `package-lock.json` is committed and `.npmrc` sets `ignore-scripts=true`. All npm dependencies are development-only; none ship in the extension.

## Security testing

Automated checks in this repository:

| Area | Where |
| --- | --- |
| ZIP preflight, bombs, traversal, encryption, CRC, JSON depth/shape, limits, sharding | `tests/importer.test.js` |
| Username normalization/validation and reserved names | `tests/username.test.js` |
| IndexedDB schema, atomic replace, rollback, corruption detection, persistence | `tests/database.test.js` |
| Sender classification, authorization matrix, protocol lifecycle, races, recovery | `tests/controller.test.js` |
| Content script scope, exclusions, dedupe, cleanup, stale responses, invalidation | `tests/content.test.js` |
| Popup states, copy, delete confirmation accessibility, stale responses | `tests/popup.test.js` |
| Importer lifecycle, cancellation, timeouts, aborts, disconnects, busy guards | `tests/importer-ui.test.js` |
| Static invariants: no network APIs/HTML sinks/inline code, manifest, CSP, vendor hash/allowlist, palette/radius rules, docs, secrets | `tests/security.test.js` |
| Real-extension end-to-end flow in Brave/Edge headless against synthetic pages | `tests/e2e.test.js` |
| Secret/data scan for committed files | `scripts/check-secrets.mjs` (`npm run check:secrets`) |
| Build containment, manifest references, icon dimensions, JSZip hash | `scripts/verify-build.mjs` (`npm run verify`) |

## Reporting a vulnerability

Please report suspected vulnerabilities privately through the repository’s security advisory / issue tracker before public disclosure. Include reproduction steps using **synthetic** archives or page markup; never attach a real Instagram export, credentials or personal data. This is a volunteer project with no bug bounty program.
