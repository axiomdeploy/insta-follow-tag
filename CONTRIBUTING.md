# Contributing

Thanks for helping improve insta-follow-tag. This project handles personal data, so contributions are reviewed with privacy, least privilege and fail-safe behavior as first-class requirements.

## Ground rules

1. **No network code.** Do not add `fetch`, XHR, WebSocket, EventSource, `sendBeacon`, remote scripts, analytics, telemetry or external APIs to extension code or extension pages.
2. **No new permissions or hosts.** The manifest must stay free of `permissions`; `host_permissions` must remain only `https://www.instagram.com/*`.
3. **No HTML sinks or dynamic code** in extension code: no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, inline scripts or inline event handlers. Build DOM with `createElement`/`textContent`.
4. **Stay in scope.** Badges belong only inside visible Followers/Following lists. Do not add profile-header, feed, Reels, Explore, Stories, DM or search badging, and do not intercept network traffic, scrape or auto-scroll.
5. **Synthetic fixtures only.** Never commit real Instagram exports, ZIP archives, screenshots containing personal data, account names from real people, cookies, session IDs or secrets. Build test archives in memory (see `tests/helpers/zip-builder.js`).
6. **Fail safely.** Parse and validate untrusted input before use; keep fixed error codes/messages; never show success before storage commits; preserve the previous snapshot on every failure path.
7. **Vendored code stays pinned and reviewed.** Do not add or upgrade `vendor/jszip.min.js` without updating its SHA-256 in `scripts/verify-build.mjs`, `tests/security.test.js` and `docs/SECURITY.md` and documenting any sensitive tokens.

## Development setup

```sh
npm ci
npm run check          # lint, unit tests, audit, secret scan, build, verify
npm run test:e2e       # real-browser E2E (Brave or Edge required)
```

- Node.js ≥ 22, npm, and a Chromium-family browser (Brave or Edge) for E2E and icon generation.
- `.npmrc` sets `ignore-scripts=true`. Do not remove it.
- Dev dependencies are exact-pinned (`save-exact=true`); commit `package-lock.json` with any dependency change. There are no runtime npm dependencies — do not add one without a strong reason and prior discussion.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run lint` | ESLint over source, tests, scripts and config |
| `npm run test:unit` | Node test runner: username, importer, database, controller, content, popup, importer UI, static security |
| `npm run test:e2e` | Headless real-extension E2E against synthetic Instagram pages |
| `npm run audit` | `npm audit --audit-level=high` |
| `npm run check:secrets` | Secret and real-data scan over repository files |
| `npm run build` | Copies the 28 runtime files into `dist/insta-follow-tag` |
| `npm run verify` | Verifies the built extension (manifest, references, icons, vendor hash, no leaks) |

## Making a change

1. Open an issue or draft PR describing the behavior change, privacy impact and tests.
2. Keep changes small and consistent with surrounding style (2-space indent, single quotes, semicolons, ESM except the classic content script).
3. Add or update tests:
   - importer/ZIP/parser changes → `tests/importer.test.js`
   - background protocol/validation → `tests/controller.test.js`
   - storage → `tests/database.test.js`
   - content script → `tests/content.test.js`
   - popup/importer UI → `tests/popup.test.js` / `tests/importer-ui.test.js`
   - static invariants, manifest, docs → `tests/security.test.js`
4. If you add a runtime file, add it to `FILES` in `scripts/build.mjs` and review `tests/security.test.js` allowlists.
5. Update `docs/PRIVACY.md` and `docs/SECURITY.md` when data handling, permissions, limits or dependencies change.
6. Run `npm run check` and `npm run test:e2e` where a browser is available, and paste the real results in the PR.

## Commit and PR guidance

- Use clear, focused commit messages; one logical change per PR when practical.
- Describe what was tested and how, and call out anything not tested.
- Do not claim absolute security. Describe concrete controls and remaining risks.
- Never include browser profiles, `dist/`, logs or local export files.

## Reporting security issues

Follow the reporting guidance in [docs/SECURITY.md](docs/SECURITY.md). Use synthetic reproduction data and report privately before public disclosure.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
