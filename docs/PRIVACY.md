# Privacy Policy / Data Inventory

insta-follow-tag is designed so that follower data never leaves your device. This document describes exactly what the extension stores, where it is stored, and how it is removed.

> Independent project. Not affiliated with Instagram or Meta.

## Summary

- The extension makes **no network requests**. It has no analytics, telemetry, crash reporting, advertising, remote configuration or remote code.
- Follower data is read from the ZIP file you choose, processed in memory in a dedicated extension tab, and stored locally in IndexedDB inside your browser profile.
- The extension does not read Instagram cookies, passwords, session tokens, browsing history, tabs you are not on, or Instagram’s own network traffic/API.

Statements shown in the extension UI:

> Your follower data is processed and stored locally on this device. This extension does not upload your data to external servers.

> Follower information reflects your last imported Instagram data export and may be outdated.

## What is stored locally

The extension uses one IndexedDB database named `insta-follow-tag` in its own extension origin.

| Store | Key | Record | Contents |
| --- | --- | --- | --- |
| `followers` | `username` | `{ username }` | Normalized usernames (lowercase, 1–30 `[a-z0-9._]`) from `followers_*.json`. Nothing else from the export is kept. |
| `meta` → `dataset` | `key: "dataset"` | `{ generation, importedAt, count, report }` | Snapshot metadata: generation counter, ISO import time, follower count and the import report. |
| `meta` → `lastImport` | `key: "lastImport"` | `{ status, at, report? , errorCode? }` | Outcome of the most recent import attempt (`success`, `failed` or `interrupted`). |
| `meta` → `activeImport` | `key: "activeImport"` | `{ id, startedAt }` | Present only while an import is running. Converted to `interrupted` if the worker restarts. |

Not stored:

- Email addresses, phone numbers, display names, profile photos, timestamps or `href` fields from the export.
- The original ZIP file. It is never copied to disk or into extension storage; only the File object you select is read in the importer tab.
- People who do not follow you (`following.json` / `relationships_following`).
- Import file names, browsing history, page content, or any identifier of the pages you visit.
- Cookies, credentials, authentication tokens or device identifiers.

The popup shows only the stored follower count, the most recent import date/time and the last import result. It never lists individual usernames.

## Data flow

1. **You choose a file** in the importer tab (`src/importer/import.html`). The tab reads the selected `File` into memory with `File.arrayBuffer()`.
2. **Local parsing.** The archive is preflighted, and only `followers_*.json` members are inflated, checksum-verified and parsed. Everything else is ignored after path validation.
3. **You confirm by choosing the file;** the parsed usernames and report are sent over an in-extension port (`chrome.runtime.connect`) to the background service worker in the same browser process.
4. **Atomic commit.** The background validates the payload and replaces the `followers` store and metadata in one IndexedDB transaction.
5. **Lookups while browsing.** On `https://www.instagram.com/*`, the content script sends one normalized username inside a visible Followers/Following list to the background and receives only `true` or `false`. No username or result is sent anywhere else. Results are cached in memory for the lifetime of the page (and cleared when the list closes or data changes).
6. **Data-change signal.** After a commit or deletion, Instagram tabs receive a payload-free `IFT_DATA_CHANGED` message so stale badges disappear.
7. **Outbound link (browser navigation only).** The popup footer contains one link to the developer’s GitHub profile (`https://github.com/axiomdeploy`) that opens in a new browser tab. The extension sends no request and attaches no data when you click it; if you choose to open it, GitHub’s own privacy policy governs that page. No other extension page contains an external link, and no remote images, fonts or scripts are loaded.

There is no server component. The extension contains no `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, `importScripts` usage in extension code, or remote script loading. The extension-page Content Security Policy sets `connect-src 'none'` and `script-src 'self'`.

## Permissions

| Manifest field | Value | Why |
| --- | --- | --- |
| `permissions` | *(omitted)* | No browser permission APIs are needed. |
| `host_permissions` | `https://www.instagram.com/*` | Required to inject the static content script that shows badges on Instagram list pages. |
| `content_scripts` | `src/content/content.js`, `src/content/badge.css` on Instagram only | Detects Followers/Following list views and renders labels. |

The extension does not request `tabs`, `storage`, `cookies`, `history`, `webRequest`, `downloads`, `clipboardWrite` or optional permissions. It opens its own importer tab using `chrome.tabs.create` (no permission required for extension pages) and sends a message to tabs with `chrome.tabs.sendMessage` (host permission covers Instagram; other tabs cannot receive messages and errors are ignored).

## Data removal

- **Delete All Local Data** in the popup removes all records from both `followers` and `meta` in a single IndexedDB transaction, cancels any import in progress, notifies Instagram tabs and returns the popup to the empty state. There are no backups, shadow copies or secondary caches.
- Disabling or uninstalling the extension causes the browser to delete its IndexedDB storage according to browser policy. Clearing site data for the extension also removes it.
- In-memory lookup caches in open Instagram tabs are discarded when the list closes, when `IFT_DATA_CHANGED` arrives, or when the tab is closed/reloaded.

## Data freshness and third parties

Labels reflect your last imported export and may be outdated. The extension shares no data with the project maintainers or any third party. Downloading your Instagram export is handled entirely by Instagram under its own privacy policy; the extension only reads the ZIP file you select. The project has no servers, no accounts and no mailing list.

## Children’s privacy

The extension is a local utility and does not knowingly collect personal information from anyone, including children.

## Changes to this policy

Material changes will be made in the repository and reflected in this file. The extension’s data practices are enforced by static tests in `tests/security.test.js`; changes that add network access, extra permissions or new stored fields require updating this document and `docs/SECURITY.md`.

## Contact

Please open an issue in the project repository for privacy questions or concerns. Do not attach real Instagram exports, personal data or secrets to issues.
