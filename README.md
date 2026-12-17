<h1 align="center">SyncSpace</h1>

<p align="center">
  <b>A private, invite-only team workspace: whiteboard, spreadsheet, documents, presentations and an encrypted file vault.<br>
  Edits feel instant, work offline and merge cleanly.</b>
</p>

<p align="center">
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-22.13+-339933?logo=nodedotjs&logoColor=white">
  <img alt="Express" src="https://img.shields.io/badge/Express-API-000000?logo=express&logoColor=white">
  <img alt="Yjs" src="https://img.shields.io/badge/Yjs-CRDT-7c5cff">
  <img alt="PixiJS" src="https://img.shields.io/badge/PixiJS-Canvas-e72264">
  <img alt="SQLite" src="https://img.shields.io/badge/SQLite-Database-003B57?logo=sqlite&logoColor=white">
  <img alt="Vite" src="https://img.shields.io/badge/Vite-Frontend-646CFF?logo=vite&logoColor=white">
  <img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg">
</p>

<p align="center">
  Collaborate live &nbsp;·&nbsp; Keep working offline &nbsp;·&nbsp; Control who gets in &nbsp;·&nbsp; Know who changed what
</p>

<p align="center">
  <img src="docs/images/landing.png" alt="SyncSpace landing page" width="900">
</p>

---

## Table of contents

1. [About the project](#about-the-project)
2. [Key features](#key-features)
3. [Screenshots](#screenshots)
4. [How it works](#how-it-works)
5. [Using SyncSpace](#using-syncspace)
6. [Tech stack](#tech-stack)
7. [Project structure](#project-structure)
8. [Getting started](#getting-started)
9. [Deployment](#deployment)
10. [Configuration](#configuration)
11. [Testing](#testing)
12. [Security notes](#security-notes)
13. [Limitations and future work](#limitations-and-future-work)
14. [Author](#author)
15. [License and acknowledgements](#license-and-acknowledgements)

---

## About the project

Small teams often keep plans, budgets and files in public tools, then run into the same three problems. Boards slow down when many people edit at once, work done offline gets lost, and nobody can tell who changed what. SyncSpace is a single private application built around those three problems.

| The problem | The SyncSpace approach |
|---|---|
| Busy boards become slow | Every edit is applied on your own screen first and shared in the background, so it feels immediate. |
| Offline work gets lost | Each browser keeps a full local copy. When you reconnect, everyone's changes are merged and nothing is overwritten. |
| Nobody knows who changed what | Accounts, invite-only access, roles and an activity log that names the person behind every action. |

A team signs up, creates a workspace, invites coworkers and works together across five tools. The whole system runs on one Node.js server with open-source components.

---

## Key features

| Whiteboard | Spreadsheet | Documents and slides |
|---|---|---|
| Sticky notes, shapes, text and connectors | Shared 50 × 20 grid (A1:T50) | Rich-text documents with headings, lists and images |
| Freehand pen, zoom and selection | `SUM`, `AVERAGE`, `COUNT`, `MIN`, `MAX` over ranges | Live word count |
| Live cursors and presence | Copy / paste, undo / redo | Presentations with layouts and themes |
| Per-user undo / redo | CSV import (up to 1 MB) | Duplicate and reorder slides |
| Export to PNG and PDF | Export to CSV, XLSX and PDF | Export to PDF |
| Every edit attributed to a signed-in user | Last editor shown on each cell | Shared live and available offline |

| Files vault | Dashboard | Accounts and access |
|---|---|---|
| Uploads up to 10 MB | Who is online right now | Password-protected accounts |
| Full version history per file | Edits-per-day chart | Invite-only: single-use, expiring links |
| Download or restore any version | Complete activity log | Owner, Editor and Viewer roles |
| AES-256-GCM encryption at rest | Manage roles, members and invitations | Roles enforced on the server, not just in the interface |
| Every download recorded in the log | Audit log export to PDF (latest 200 events) | First account becomes the Owner |

**Engineering highlights**

The backend is organised into focused services, each with its own tests where applicable:

| Module | Responsibility |
|---|---|
| `yjsWorkspaceManager` | Holds shared CRDT documents and persists their state |
| `adaptiveSyncScheduler` | Adjusts how updates are sent to suit the connection |
| `conflictDetectorService` | Detects and reports overlapping edits |
| `intelligentSyncRecoveryEngine` | Helps clients recover after dropped connections |
| `timeTravelHistoryService` | Keeps history so earlier states can be inspected |
| `networkAwarePerformanceOptimizer` | Tunes behaviour for slow or unstable networks |
| `fileVaultService` | Encrypted, versioned file storage |
| `presenceService` | Who is online and where |
| `authService` | Accounts, sessions and password hashing |

---

## Screenshots

| Workspace dashboard | Whiteboard |
|---|---|
| ![Workspace dashboard](docs/images/dashboard.png) | ![Whiteboard](docs/images/whiteboard.png) |
| *Members, invitations and the activity log* | *Notes, connectors and live cursors* |

| Spreadsheet | Document |
|---|---|
| ![Spreadsheet](docs/images/sheet.png) | ![Document](docs/images/document.png) |
| *Shared grid with formulas and last-editor labels* | *Rich-text document edited together* |

| Presentation | Files vault |
|---|---|
| ![Presentation](docs/images/slides.png) | ![Files vault](docs/images/files.png) |
| *Slide editor with themes* | *Encrypted files with version history* |

---

## How it works

### Architecture

<p align="center">
  <img src="docs/images/architecture.png" alt="SyncSpace architecture: inputs, frontend, backend, storage and outputs" width="100%">
</p>

### What happens when the connection drops

```mermaid
sequenceDiagram
    participant A as Asha
    participant S as Server
    participant R as Ravi
    A->>S: Edit the same note (live)
    R->>S: Edit the same note (live)
    Note over R: Ravi goes offline
    R->>R: Keeps typing, saved in his browser
    A->>S: Keeps editing
    Note over R: Ravi reconnects
    R->>S: Sends offline changes
    S-->>A: Merged result
    S-->>R: Merged result
    Note over A,R: Both edits are kept, nothing is overwritten
```

### Step by step

1. The user types or draws. The page **applies the edit locally first**, so it feels immediate.
2. The change is stored in a **CRDT (Yjs)**, a data structure designed so that edits made in any order always combine into the same result.
3. Updates travel to the server and other collaborators over **WebSockets**.
4. The browser saves a copy in **IndexedDB**, so work survives a dropped connection or a closed tab.
5. On reconnect, everyone's changes are **merged**. Undo reverses only the current user's own changes.
6. The server persists shared state in **SQLite**, checks the user's **role on every request and live connection**, and writes each action to the **audit log**.
7. Uploaded files are **encrypted with AES-256-GCM** before they are written to disk.

---

## Using SyncSpace

1. **Create the first account.** The first account registered becomes the **Owner**.
2. **Create a workspace.** A workspace is the private home of one team or project.
3. **Invite people.** In the dashboard, create an invitation, choose **Editor** or **Viewer**, and share the link. Each link works once and expires.
4. **Collaborate.** Invited people open the link, create an account or sign in, and join the workspace.

| Capability | Owner | Editor | Viewer |
|---|:-:|:-:|:-:|
| View and download | ✓ | ✓ | ✓ |
| Edit boards, sheets, documents and slides | ✓ | ✓ | |
| Upload and restore files | ✓ | ✓ | |
| Invite and remove members | ✓ | | |
| Change roles | ✓ | | |

A workspace link alone never grants access. A person needs an account and an active invitation or membership.

---

## Tech stack

| Layer | Tools |
|---|---|
| Frontend | HTML, CSS, JavaScript, Vite, PixiJS |
| Exports and file handling | jsPDF, pdf-lib, pdf.js, fflate, mammoth |
| Real-time sync | Yjs (CRDT), y-websocket, WebSockets |
| Offline support | IndexedDB (y-indexeddb), service worker |
| Backend | Node.js 22.13+, Express, ws |
| Database | SQLite |
| Security | scrypt password hashing, session cookies, AES-256-GCM file encryption |
| Tooling | npm, Git, GitHub |

---

## Project structure

```
SyncSpace/
├── backend/                                 Node.js + Express server
│   ├── src/
│   │   ├── server.js                        entry point
│   │   ├── app.js                           wires services, API and WebSockets together
│   │   ├── config.js                        environment configuration
│   │   ├── routes/
│   │   │   └── api.js                       REST API
│   │   ├── ws/                              WebSocket servers (Yjs sync, compatibility layer)
│   │   ├── db/                              SQLite setup and demo-data seeder
│   │   ├── services/
│   │   │   ├── authService.js               accounts, sessions, passwords
│   │   │   ├── workspaceService.js          workspaces, members, invitations
│   │   │   ├── yjsWorkspaceManager.js       shared CRDT documents
│   │   │   ├── fileVaultService.js          encrypted, versioned files
│   │   │   ├── presenceService.js           who is online
│   │   │   ├── adaptiveSyncScheduler.js     update scheduling
│   │   │   ├── conflictDetectorService.js   overlapping edits
│   │   │   ├── intelligentSyncRecoveryEngine.js   reconnect recovery
│   │   │   ├── timeTravelHistoryService.js  history and restore
│   │   │   ├── networkAwarePerformanceOptimizer.js   slow-network tuning
│   │   │   └── networkSimulatorService.js   connection-drop simulator
│   │   ├── scripts/                         dataset seeding script
│   │   └── utils/                           ids, clock, validation
│   ├── test/                                automated tests (node --test)
│   └── .env.example                         configuration template
│
├── frontend/                                Vite web interface
│   ├── *.html                               pages: landing, auth, workspace, whiteboard,
│   │                                        sheets, documents, slides, files, offline
│   ├── src/                                 page scripts and shared modules
│   ├── public/                              favicon, icons, service worker (sw.js)
│   ├── test/                                automated tests
│   └── vite.config.js                       builds into backend/public
│
├── datasets/                                sample data used to seed demo workspaces
├── docs/
│   ├── images/                              README images
│   └── PERFORMANCE_FEATURES.md              performance notes
├── LICENSE
└── README.md
```

---

## Getting started

**Requirements:** Node.js 22.13 or newer, npm and Git.

```powershell
git clone https://github.com/Keerthi01-tech/SyncSpace.git
cd SyncSpace
```

**Terminal 1: backend**

```powershell
cd backend
npm ci
npm start
```

**Terminal 2: frontend**

```powershell
cd frontend
npm ci
npm run dev
```

Open <http://localhost:5173>. The backend listens on port 1234, and its health check is at <http://localhost:1234/api/health>.

### Local network (LAN) mode

Build the frontend so the backend serves the whole application from one address:

```powershell
cd frontend
npm ci
npm run build
cd ..\backend
npm ci
npm start
```

Other devices on the same network open `http://<HOST-IP>:1234` (find the address with `ipconfig`). Create invitations while the dashboard is open on that same address, not on `localhost`, otherwise the links will not work on other devices. Allow inbound TCP port 1234 on a private network if required. This mode is meant for local testing and should not be exposed directly to the public internet.

### Troubleshooting

| Problem | Resolution |
|---|---|
| Install or startup fails | Check `node --version`. It must be 22.13 or newer. |
| An invitation link does not open for others | The link contains `localhost`. Create it from the dashboard opened on the host's real address. |
| Port already in use | Stop the conflicting program or change the port in `backend/.env`. |
| Stored files cannot be opened | The vault key was lost or changed. Keep `backend/data/` and the key together. |

---

## Deployment

SyncSpace is a stateful server application. It keeps a SQLite database and an encrypted file vault on disk, and it holds long-lived WebSocket connections. A host therefore needs to run one continuous Node.js process, provide **persistent storage** for `backend/data/`, and serve the app over **HTTPS**. Serverless platforms such as Vercel and Netlify do not meet these requirements.

**Build command**

```bash
cd frontend && npm ci && npm run build && cd ../backend && npm ci
```

**Start command**

```bash
cd backend && npm start
```

**Generate the file-encryption key** and store it securely. Without it, uploaded files cannot be recovered.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

| Hosting option | Notes |
|---|---|
| Self-hosted server or VM | Full control and a persistent disk. Put a reverse proxy or tunnel with HTTPS in front. |
| Platform with persistent disks | Mount the volume at `backend/data`. |
| Free tiers with ephemeral filesystems | Data is lost on restart, redeploy or idle spin-down. Suitable only for short evaluations with sample data. |

The first account created becomes the Owner, so register it immediately after the service starts and before the address is shared.

---

## Configuration

| Variable | Purpose |
|---|---|
| `NODE_ENV` | Set to `production` for deployments. |
| `COOKIE_SECURE` | Set to `true` when served over HTTPS. |
| `COLLAB_FILE_ENCRYPTION_KEY` | 64 hexadecimal characters (32 random bytes) used to encrypt uploaded files. |

Further options, such as the port, database path and cross-origin allowlist, are documented in `backend/.env.example`. Copy it to `backend/.env` for local changes.

**Backups.** Automatic backups are not provided. Back up the SQLite database, the encrypted `backend/data/vault` directory and the encryption key together.

---

## Testing

```powershell
cd backend
npm test

cd ..\frontend
npm test
```

The backend suites cover authentication and access control, invitations, Viewer write denial, edit attribution, encrypted file versioning with tamper detection, the Yjs synchronisation path, performance features and authenticated live connections. The frontend suites cover co-editing utilities and file-format conversion. Browser-level interface testing is limited.

---

## Security notes

- **Server-side access control.** Roles are checked on every request and live connection. A link alone never grants access.
- **Credentials.** Passwords are hashed with scrypt, and sign-in attempts are rate-limited.
- **Accountability.** Invitations, role changes, edits, uploads and downloads are logged with the user's name.
- **File encryption.** Uploaded files are encrypted at rest. This is not end-to-end encryption: the server holds the key and decrypts files for authorized downloads.
- **Other data.** Boards, sheets and documents are not encrypted at rest in SQLite or in the browser's IndexedDB.
- **Maturity.** The project has not been independently security reviewed. Use sample data until the deployment, keys and backups have been assessed.

---

## Limitations and future work

**Limitations**

- No email verification, password reset, two-factor authentication or single sign-on.
- Not a hardened public service: it still needs HTTPS hardening, monitoring, tested backup and restore procedures, abuse controls and a dependency review.
- SQLite targets a single host, with no horizontal scaling or high availability.
- The spreadsheet is fixed at 50 × 20 with a small formula set, and has no charts, multiple tabs or per-cell history.
- The file vault is basic: no folders, previews, per-file permissions or share links.
- The audit export is limited to the 200 most recent events and has no filters.
- Edits appear instantly on the local screen, but delivery to collaborators depends on connectivity and the server. Zero latency and zero data loss are not guaranteed.

**Future work:** two-factor authentication, email invitations and password reset, automatic backups with a restore workflow, a managed database and object storage for files, audit-log filters, file folders and previews, and an independent security review.

---

## Author

**Keerthi Shri G**, second-year Computer Science and Engineering student.
GitHub: [@Keerthi01-tech](https://github.com/Keerthi01-tech)

---

## License and acknowledgements

Released under the [MIT License](LICENSE).

Built with [Yjs](https://yjs.dev), [PixiJS](https://pixijs.com), [Express](https://expressjs.com), [Vite](https://vitejs.dev) and SQLite.