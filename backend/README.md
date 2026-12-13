# COLLABSPACE backend

This backend serves the COLLABSPACE frontend, authenticated workspace APIs, SQLite persistence, the JSON collaboration socket at `/ws`, and the SyncSpace-compatible Yjs room socket at `/<roomId>`. It checks active workspace membership and role on protected writes, and derives attributed changes from the authenticated session rather than a client-supplied name.

For complete setup, Windows commands, LAN multi-device testing, security boundaries, and limitations, read the [project README](../README.md).

## Requirements and startup

Use Node.js 22.13 or newer and npm.

```bash
cd backend
npm ci
npm start
```

The server listens on `0.0.0.0:1234` by default. The health endpoint is `/api/health`. The frontend is served from `backend/public` when it exists; build it first from `frontend` with `npm ci && npm run build`.

## Development settings

Copy `.env.example` to `.env` to set local configuration. SQLite defaults to `backend/data/studio.sqlite`. During development, the file vault creates a local key at `backend/data/.vault-development-key`. Keep the database, vault data, and key together when backing up files. The source archive intentionally excludes this runtime directory.

A production-mode server requires `COLLAB_FILE_ENCRYPTION_KEY` to be a 64-character hexadecimal key and should use HTTPS with `COOKIE_SECURE=true`. Use persistent storage for the SQLite database and vault. A free Render service without a persistent disk can lose local database and vault data when the instance restarts or is replaced. The server can decrypt stored files. This is server-side encryption at rest, not end-to-end encryption. Whiteboard and Sheets state, including browser IndexedDB replicas, is not encrypted at rest. Do not expose this prototype directly to the public internet.

## Collaboration and export notes

Yjs applies edits locally before server acknowledgement. Sheet attribution stores the latest authenticated actor and time per recognized cell reference; the browser shows colored latest-editor markers across the 50-by-20 grid. This is last-editor attribution, not per-cell history. The audit log receives batched sheet edit events with cell references, not cell values. Successful file downloads are audited. Viewers can list and download files, while workspace write routes block their uploads, deletion, and restores.

The browser can export Sheets as CSV, one-tab XLSX, and an A3 landscape PDF file. CSV import replaces the sheet after confirmation and accepts up to 1 MB within the fixed A1:T50 grid. The Sheet PDF contains calculated display values for the supported formulas. Workspace owners can export up to the 200 most recent audit events as a PDF. Whiteboard export supports PNG, a direct one-page rasterized PDF download, and browser Print / Save as PDF. Vault files download in their original format; arbitrary file-to-PDF conversion is not implemented. Local-first interaction reduces perceived delay, but remote delivery and persistence depend on the network and server.

Multiple sheet tabs, cell formatting, comments, full per-cell history, folders, file preview, per-file permissions, share links, confidentiality labels, two-factor sign-in, board/Sheets at-rest encryption, audit filters, automatic backups, and a restore workflow remain unimplemented.

## Tests

```bash
npm test
```

The test suite includes authenticated API and WebSocket checks as well as compatibility coverage for the earlier SyncSpace collaboration and recovery paths.

## Main modules

- `src/services/authService.js`: account registration/login, opaque sessions, invitations, roles, and audit events.
- `src/services/fileVaultService.js`: per-version authenticated encryption and file-version metadata.
- `src/services/yjsWorkspaceManager.js`: Yjs state persistence, board projections, authenticated sheet-cell attribution, batched sheet audit writes, and recovery integration.
- `src/routes/api.js`: REST authentication, membership checks, administration, and file routes.
- `src/ws/syncSpaceCompat.js`: authenticated SyncSpace y-websocket rooms and awareness identity sanitization.
- `src/ws/wsServer.js`: authenticated JSON WebSocket collaboration protocol.
