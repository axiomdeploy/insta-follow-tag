# insta-follow-tag

A privacy-first Chrome / Brave extension (Manifest V3) that labels accounts which follow you inside Instagram **Followers** and **Following** lists, using a data export ZIP that you import manually and that stays on your device.

> **Download:** grab the ready-to-use ZIP from the [latest release](https://github.com/axiomdeploy/insta-follow-tag/releases/latest) — no Node.js needed. Extract it and load it unpacked (see [Install](#install-unpacked)).

> Independent project. Not affiliated with Instagram or Meta.

## Highlights

- **Local only.** The extension has no network code, no telemetry, no analytics, no remote code and no cookies or history access. Follower data lives in IndexedDB inside your browser profile.
- **Minimal permissions.** The manifest requests no `permissions` at all. The only host permission is `https://www.instagram.com/*`, needed to show badges in list views.
- **Scoped badges.** A “Follows You” label appears only on rows inside visible Followers and Following list interfaces (the dialog or a dedicated list route). Profile headers, feed, Reels, Explore, Stories, DMs, search, comments and notifications are never badged.
- **Strict import checks.** A custom ZIP preflight runs before any decompression and rejects encrypted, multi-disk, ZIP64, oversized, over-entry, zip-bomb, traversal, duplicate-entry and unsupported archives.
- **Atomic replacement.** A validated import replaces the previous snapshot in a single IndexedDB transaction. Failures, cancellation, a closed tab, an extension restart or deletion of data never leave a half-written snapshot.
- **Explicit deletion.** The popup shows stored follower count and import date, plus a clearly visible **Delete All Local Data** action with an inline confirmation step.

## Privacy notice

The extension UI displays these statements verbatim:

> Your follower data is processed and stored locally on this device. This extension does not upload your data to external servers.

> Follower information reflects your last imported Instagram data export and may be outdated.

See [docs/PRIVACY.md](docs/PRIVACY.md) for the full data inventory and [docs/SECURITY.md](docs/SECURITY.md) for the threat model.

## Install (unpacked)

insta-follow-tag is installed as an unpacked extension (it is not on the Chrome Web Store). Most people can install the ready-made build without installing Node.js.

### Option A — download the ready-to-use build (no Node.js needed)

1. Open the [latest release](https://github.com/axiomdeploy/insta-follow-tag/releases/latest) and download the `insta-follow-tag-v*.zip` asset (for v1.0.0: `insta-follow-tag-v1.0.0.zip`).
2. Extract the ZIP. It contains an `insta-follow-tag` folder with `manifest.json` directly inside.
3. Open `chrome://extensions/` (Chrome, Brave: `brave://extensions/`, Edge: `edge://extensions/`).
4. Enable **Developer mode**.
5. Click **Load unpacked** and select the extracted `insta-follow-tag` folder.
6. Pin **insta-follow-tag** to the toolbar.

Keep the extracted folder in place — the browser loads the extension from that folder. Each release ZIP is built from the verified source at the matching tag (`npm run check` and `npm run build`).

### Option B — build from source

1. Build the loadable folder (or use the repository root, which is also loadable):

   ```sh
   npm ci --ignore-scripts
   npm run build
   npm run verify
   ```

2. Open `chrome://extensions/` (Chrome, Brave: `brave://extensions/`, Edge: `edge://extensions/`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select `dist/insta-follow-tag` (or the repository root).
5. Pin **insta-follow-tag** to the toolbar.

> Note: Chromium-based browsers that do not honor `--load-extension` are still fine for manual loading via the extensions page.

## Usage

### 1. Get the right export from Instagram

1. In Instagram, open **Accounts Center** → **Your information and permissions** → **Export your information**.
2. Select **Followers and following** only.
3. Choose **JSON** as the format and download the ZIP.

HTML exports, `following.json`-only exports, photos/videos and archives over 25 MB are not accepted. The importer reads only files named `followers_<numbers>.json` (also inside nested folders).

### 2. Import it locally

1. Click the extension icon → **Import Instagram export** (or **Import another export**). A dedicated import tab opens.
2. Drop the ZIP on the page or choose it with **Choose export ZIP**.
3. Keep the tab open until the report appears. Closing the tab cancels the import and keeps the previous snapshot.
4. The report shows follower files processed, records read, followers saved locally, duplicates skipped, invalid records skipped and the save time.

Import states are always explicit: **not started**, **in progress** (with phase), **completed**, **failed** or **interrupted**. Success is only shown after the background has committed the snapshot.

### 3. View lists on Instagram

Open your own or another account’s **Followers** or **Following** list on `https://www.instagram.com`. Accounts present in your imported snapshot get a square grey **Follows You** label. The label is based on the imported snapshot, not live Instagram data.

### 4. Delete all local data

Open the popup → **Data Management** → **Delete All Local Data** → review the confirmation text → **Delete All Local Data** again. This atomically removes follower records, the import report and import history, cancels any import in progress and returns the popup to its empty state.

## Supported export structure

The importer accepts either of these shapes inside `followers_*.json`:

```json
[
  {
    "title": "",
    "media_list_data": [],
    "string_list_data": [
      { "href": "https://www.instagram.com/alice/", "value": "alice", "timestamp": 1700000000 }
    ]
  }
]
```

```json
{
  "relationships_followers": [
    {
      "title": "alice",
      "string_list_data": [{ "href": "https://www.instagram.com/alice/", "value": "alice" }]
    }
  ]
}
```

- Multiple `followers_*.json` shards are merged and duplicates are removed.
- Usernames are taken from `string_list_data[].value`, then an entry `title`, then an Instagram profile `href`. Invalid records are skipped and counted.
- `following.json`, `relationships_following` wrappers, unknown wrappers, HTML exports and malformed JSON are rejected or ignored as appropriate.
- An empty follower array is a valid import that saves an empty snapshot.

## Import limits

| Limit | Value |
| --- | --- |
| ZIP file size | 25 MiB |
| Archive entries | 5,000 |
| Total uncompressed bytes | 64 MiB |
| Single entry uncompressed | 24 MiB |
| Compression ratio | 120× (checked above 64 KiB uncompressed) |
| Archive path length / depth | 512 characters / 16 segments |
| JSON nesting depth | 16 |
| Follower records read | 250,000 |
| Unique followers stored | 100,000 |

Archives using ZIP64, multiple disks, encryption, data descriptors that patch sizes, compression methods other than stored/deflate, symlinks, duplicate names or unsafe paths are rejected before JSZip is called.

## How it works

```text
Instagram page (isolated world)
  src/content/content.js  ── LOOKUP_USERNAME(username) ──▶  service worker
        ▲                                                    src/background/service-worker.js
        │ IFT_DATA_CHANGED (no payload)                           │ controller + validation
        └─────────────────────────────────────────────────────── │
                                                                 ▼
Popup (src/popup/)   GET_STATUS / CLEAR_ALL_DATA      IndexedDB "insta-follow-tag"
Importer tab (src/importer/)  port "ift-importer"      followers + meta stores
        │
        └─ reads the local File, preflights ZIP, inflates only followers_*.json,
           parses JSON, sends COMMIT → background validates and atomically replaces
```

Key components:

| Path | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest: no `permissions`, only `https://www.instagram.com/*`, strict CSP |
| `src/background/service-worker.js` | Wiring: runtime messages, ports, status/data broadcasts, startup recovery |
| `src/background/controller.js` | Sender classification, message validation, serialized mutations, import lifecycle |
| `src/database/database.js` | IndexedDB schema v1 and atomic transactions |
| `src/importer/` | Importer page, ZIP preflight, parser, CRC32, importer UI logic |
| `src/content/content.js` | Classic isolated-world content script; list detection, badges, cleanup |
| `src/popup/` | Popup markup, styles and testable UI logic |
| `src/utils/` | Constants, fixed error messages, validation helpers, username rules |
| `vendor/jszip.min.js` | Reviewed JSZip 3.10.2 (used only after preflight passes) |
| `icons/`, `assets/icon.svg` | Original geometric monochrome label-tag icon artwork and PNG exports |

## Security

- No `fetch`, XHR, WebSocket, EventSource, `sendBeacon`, `eval`, dynamic code, HTML sinks or inline scripts in extension code.
- Strict extension-page CSP: `script-src 'self'`, `connect-src 'none'`, `object-src 'none'`, and more (see `manifest.json`).
- Content script tokens, no page-JS injection, no network interception, no scraping, no auto-scroll, bounded scans and observers that stop when a list closes.
- Background validates every runtime message and port message; extension pages and the Instagram content script are distinguished by sender URL/tab/frame; unknown keys and invalid payloads are rejected with fixed error codes.
- ZIP parsing is bounded and runs in memory; nothing is extracted to disk.
- The only external URL in the extension pages is the popup footer link to the developer’s GitHub profile (`https://github.com/axiomdeploy`), which opens in a new tab with `rel="noopener noreferrer"` and an inline SVG icon. No remote images or scripts are loaded.

Full details, the attacker model and the reviewed JSZip allowlist are in [docs/SECURITY.md](docs/SECURITY.md).

## Development

Requirements: Node.js ≥ 22 and npm. There are no production npm dependencies.

```sh
npm ci                    # uses .npmrc with ignore-scripts=true
npm run lint              # ESLint
npm run test:unit         # node:test unit tests (jsdom + fake-indexeddb)
npm run test:e2e          # real-browser E2E via Brave or Edge (Playwright persistent context)
npm run audit             # npm audit --audit-level=high
npm run check:secrets     # synthetic secret/data scan
npm run build             # copy runtime files to dist/insta-follow-tag
npm run verify            # verify build contents, manifest, icons, JSZip hash
npm run check             # lint + unit tests + audit + secret scan + build + verify
```

- E2E uses `playwright-core` against an installed Brave or Edge binary (`BRAVE_PATH` / `EDGE_PATH` can override discovery). It serves synthetic Instagram pages through request routing — it never contacts Instagram. Set `IFT_E2E_HEADED=1` to watch it run.
- Icons can be regenerated from `assets/icon.svg` with `npm run icons` (requires Brave or Edge).
- Test-only dev dependencies are exact-pinned; `package-lock.json` is committed.

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution rules and [docs/SECURITY.md](docs/SECURITY.md) for the security review process.

## Repository notes

- `node_modules/` and `dist/` are generated locally and are not committed. Recreate them with:

  ```sh
  npm ci --ignore-scripts
  npm run build
  ```

- **Making a release:** run `npm run check` (lint, 170 unit/static tests, audit, secret scan, build and verify), then ZIP the contents of `dist/insta-follow-tag` so that `manifest.json` sits at the root of the extracted `insta-follow-tag` folder, and attach that ZIP to a GitHub release tagged `vX.Y.Z`.
- `PROFILE_README.md` is the source for the separate GitHub profile repository (`axiomdeploy/axiomdeploy`); it is not part of the extension, its build or its CI.

## Known limitations

- **Instagram UI changes.** Badges depend on recognizable list structure (a dialog titled Followers/Following or a `/username/followers` or `/username/following` route, profile links, row controls). If Instagram changes its markup, badges may not appear; the extension errs toward showing nothing outside a list.
- **Snapshot, not live data.** The label reflects the last imported export. Unfollows, new followers or renamed accounts after the export are not reflected until you import a new export.
- **Own/other list coverage depends on visibility.** Only rows that Instagram actually renders in the DOM can be badged; the extension never auto-scrolls or fetches more rows.
- **No encryption at rest.** The IndexedDB data is protected by your browser profile and operating-system account, not by extension-level encryption. Anyone who can use your browser profile can open the extension popup and delete or trigger imports.
- **Export format changes.** New or changed Instagram export structures may be rejected as unsupported until the parser is updated.
- **Chromium-family browsers only.** The manifest targets Chromium MV3 (Chrome, Brave, Edge). Firefox/Safari are not supported.
- **Branded Chrome automation.** Automated `--load-extension` checks pass on Brave and Edge; branded Chrome ignores that flag when launched by automation. Manual “Load unpacked” works normally.

## License

[MIT](LICENSE). JSZip is vendored under its own MIT license in `vendor/JSZip-LICENSE.markdown`.
