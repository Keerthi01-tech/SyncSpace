# COLLABSPACE

COLLABSPACE is a local-first team collaboration prototype that combines the existing SyncSpace whiteboard with authenticated workspaces, a lightweight collaborative spreadsheet, an encrypted-at-rest file vault, and an activity dashboard. Workspace links do not grant access by themselves: users need an account and active membership.

The project is intended for learning, review, and trusted-network testing. It is not an enterprise-ready service and does not promise zero latency, zero errors, or zero data loss.

## Implemented features

- **Accounts and workspace access:** password-hashed accounts, server-side sessions in HttpOnly cookies, first-account bootstrap, single-use expiring invitations, and Owner, Editor, and Viewer roles. After the first account is created, new accounts require an invitation.
- **Whiteboard:** the existing PixiJS board remains available with notes, shapes, text, connectors, freehand drawing, selection, zoom, presence, and per-user undo/redo. It exports PNG, downloads a one-page rasterized PDF of the complete board, and offers browser Print / Save as PDF. Server write paths check current membership and role. Edit attribution is based on the authenticated session rather than a submitted user ID.
- **Sheets:** a Yjs-synchronized 50-row by 20-column grid with local IndexedDB persistence, cell editing, copy/paste, undo/redo, and `SUM`, `AVERAGE`, `COUNT`, `MIN`, and `MAX` over rectangular ranges. CSV export evaluates recognized formulas and escapes formula-like text. CSV import replaces the sheet after confirmation, with a 1 MB import limit and the same 50-by-20 grid limit. XLSX export creates a one-tab Open XML workbook; PDF export downloads an A3 landscape PDF file. The latest authenticated editor is shown across the grid with colored cell-corner markers and on selection with edit time. Attribution is last-editor-only. Sheet edits also create batched audit events with cell references, not cell contents.
- **Files Vault:** file versions are encrypted on the server with AES-256-GCM using a random data key per version. Workspace members, including Viewers, can list and download files. Successful downloads are recorded in the audit log. Editors and Owners can upload, restore versions, and delete files. The prototype accepts files up to 10 MB.
- **Workspace dashboard:** member roles, invitation links, recent audit activity, online presence, and daily activity counts. Activity labels include sheet edits, file downloads, and shared-document edits. Owners can change roles, remove members, and revoke pending invitations. Owners can download a PDF of up to the 200 most recent audit events.
- **Collaboration and recovery:** Yjs/WebSocket synchronization, browser-local persistence, SQLite-backed state, adaptive presence scheduling, performance telemetry, and recovery diagnostics. Document updates are not intentionally queued behind the low-priority presence scheduler.

The app applies edits locally first for responsive interaction. Network delivery, remote visibility, and durable server persistence still depend on connectivity and the running server. A “local edit” time is not an end-to-end network latency guarantee.

## Requirements

- Node.js 22.13 or newer
- npm
- VS Code or another editor

## Start in development mode

Open the extracted project folder in VS Code. Use one terminal for the backend:

If you are replacing an older SyncSpace folder, extract this complete project to a new folder first. Do not copy only the updated frontend or merge old backend files into it. Keep the older folder as a backup until the new copy runs successfully.

```bash
cd backend
npm ci
npm start
```

Use a second terminal for the frontend:

```bash
cd frontend
npm ci
npm run dev
```

Open <http://localhost:5173>. Vite proxies API and WebSocket traffic to the backend on port 1234. The health check is <http://localhost:1234/api/health>.

On the first visit, create the first account. That account is the initial Owner for workspaces it creates. Keep the display-name field empty until you type a name; **“Eg: Panda” is a gray placeholder, not a default name**. Create a workspace in the dashboard and use its invitation controls to invite teammates.

To join, send a teammate the invitation URL. It expires and can be redeemed once. A room code or workspace ID is not a substitute for an invitation. Existing accounts can sign in from the invitation page to accept an invitation.

## Run on Windows PowerShell

From the extracted folder, start the backend:

```powershell
cd .\backend
npm ci
npm start
```

In a second PowerShell window:

```powershell
cd .\frontend
npm ci
npm run dev
```

Open <http://localhost:5173>.

## Test with several devices on the same Wi-Fi

For a LAN test, build the frontend and let the backend serve it from the same host and port. On the host computer:

```bash
cd frontend
npm ci
npm run build
cd ../backend
npm ci
npm start
```

On Windows, replace the directory changes with quoted PowerShell paths if the extracted folder name contains spaces. The server listens on `0.0.0.0:1234` by default. Find the host computer’s active Wi-Fi IPv4 address with `ipconfig`, then open `http://<HOST-LAN-IP>:1234` on each device. For example, if the host address is `172.16.130.126`, use `http://172.16.130.126:1234`.

All devices must use that same LAN address, not `localhost`. Sign in with a separate account on each device. The Owner creates an invitation from the dashboard and sends the resulting URL. Create the invitation while the dashboard itself is open using the host’s LAN address; otherwise the generated invitation may contain `localhost`, which points each teammate to their own computer. Allow inbound TCP port 1234 through the host firewall on a private network if needed. Guest Wi-Fi, VPNs, or router isolation can block device-to-device connections.

This mode is for local testing. Do not port-forward the server to the public internet.

## Build and test

Build the frontend:

```bash
cd frontend
npm ci
npm run build
```

The build is written to `backend/public`. Start `npm start` from `backend` to serve the built pages and API from one origin. The frontend test suite checks CSV parsing, XLSX package structure, and generated Sheet PDF bytes:

```bash
cd frontend
npm ci
npm test
```

Run the backend tests:

```bash
cd backend
npm ci
npm test
```

The current backend suite contains 24 passing tests. It covers legacy whiteboard and Yjs regressions, collaboration/recovery behavior, authenticated access, invite redemption, Viewer write denial, trusted actor attribution, sheet-cell attribution, file-download audit entries, encrypted file versioning and tamper detection, and authenticated Yjs connections. The frontend suite contains four passing tests. Browser-level interaction coverage for Sheets, Files, the dashboard, and canvas PDF capture remains limited.

## Data and encryption configuration

Local runtime data is written under `backend/data/`. That directory is not part of the source archive. Keep this directory on persistent storage in any deployment that must retain accounts, workspace content, or files. During development, the server creates a private local vault key at `backend/data/.vault-development-key`. Deleting or losing that key makes previously stored vault files unreadable.

For a production-mode startup, set `NODE_ENV=production` and provide `COLLAB_FILE_ENCRYPTION_KEY` as 64 hexadecimal characters representing 32 random bytes. Set `COOKIE_SECURE=true` when serving over HTTPS. Keep the encryption key outside the database and file store. Back up the SQLite database, encrypted `backend/data/vault` directory, and key together. This prototype does not provide key rotation or automatic backups. Losing the production key makes stored files unreadable; losing the SQLite database or vault directory can cause data loss. A free host with ephemeral storage, including a Render deployment without a persistent disk, can lose accounts and files when its instance is restarted or replaced. Configure persistent storage before using it for data that must remain available.

For local development, copy `backend/.env.example` to `backend/.env` if you need to change the port, database path, or cross-origin allowlist. Same-origin LAN access is supported when the app is served directly from the backend.

## What this prototype does not provide

- **Not end-to-end encryption:** uploaded file bytes are encrypted at rest, but the server holds or loads the key and can decrypt them for authorized downloads. File names and metadata are not encrypted. Whiteboard and Sheets state is stored without at-rest encryption in SQLite and browser IndexedDB.
- **Not production identity management:** there is no email verification, password reset, two-factor sign-in, SSO, centralized identity provider, organization policy engine, sign-out-other-devices control, or durable distributed session store.
- **Not a hardened public service:** deployment still needs HTTPS, secure secret management, backups and restore drills, monitoring, rate limiting, abuse controls, dependency review, CSRF/XSS review, malware scanning, and incident response.
- **Not a full spreadsheet:** the grid is fixed at 50 by 20 (A1:T50), formula support is narrow, and there is no XLSX import, multiple tabs, formatting, charts, comments, or per-cell history. CSV import is limited to 1 MB and the same grid size. Attribution shows the latest editor, not a complete revision history.
- **Files remain a basic vault:** uploaded files download in their original format. There are no folders, in-app file previews, per-file permissions, share links, or confidentiality labels. Arbitrary file-to-PDF conversion is not implemented.
- **Audit tools are limited:** the PDF export includes at most 200 recent events. Audit filters, scheduled or automatic backups, and a restore workflow are not implemented.
- **No at-rest encryption for board or Sheets data:** only uploaded file bytes are encrypted at rest by the server-side vault. Board and Sheets data is not encrypted at rest in SQLite or browser IndexedDB. This is not end-to-end encryption.
- **Not guaranteed zero-latency or zero-loss collaboration:** local input is applied before network round trips, but remote synchronization and server persistence can be delayed or interrupted. IndexedDB helps preserve local work; it is not a backup service.
- **SQLite is for the prototype’s single-host use:** horizontal scaling, high availability, object storage, and production-grade retention/restore procedures are not configured.

The server-side encryption and access controls are useful prototype building blocks, not a security certification or a claim that confidential company data is safe on an unreviewed deployment.

## Project layout

```text
collabspace/
├── frontend/   # Vite UI, SyncSpace whiteboard, Sheets, Files, workspace dashboard
├── backend/    # Express API, authentication, WebSockets, SQLite services and tests
├── datasets/   # Supplied source and synthetic project datasets with documentation
├── README.md
└── COLLABSPACE_V2_ROADMAP.md
```

Review the attribution, provenance, and license documents under `datasets/03_documentation/` before reusing or redistributing dataset material.
