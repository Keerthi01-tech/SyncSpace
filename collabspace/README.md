# COLLABSPACE — Zero-Lag Multiplayer Creative Studio (PS-WEB-03)

This project combines the SyncSpace frontend, the COLLABSPACE backend and the PS-WEB-03 dataset. The original canvas UI and Yjs room protocol are preserved. The backend now includes three performance-focused differentiators designed to protect real-time editing responsiveness.

## Project structure

```text
COLLABSPACE/
├── frontend/                  # Vite + PixiJS + Yjs + y-indexeddb canvas UI
├── backend/                   # Express + SQLite + Yjs + WebSocket services
└── datasets/
    ├── 01_real_source_data/   # Source-derived editing/network measurements
    ├── 02_synthetic_project_data/ # Derived/synthetic project fixtures
    └── 03_documentation/      # Data dictionary, provenance, licences, QA
```

## The three unique features

### 1. Adaptive Sync Scheduler

- Yjs document updates are kept on the immediate path; the scheduler never intentionally delays document/CRDT updates.
- Standard `y-websocket` awareness frames are coalesced per receiving socket, so rapid cursor/presence updates are sent as the latest state at an adaptive interval.
- JSON WebSocket cursor/selection events are coalesced by user/session.
- Low-priority telemetry/diagnostic events are batched.
- The scheduler records batch/coalescing metrics in SQLite.

### 2. Network-Aware Performance Optimiser

- Consumes real browser telemetry: FPS/frame time, RTT, jitter, packet loss, sync delay, pending updates and canvas size.
- Classifies the workspace into balanced, network-degraded, sync-backlog, render-pressure or responsiveness-protection modes.
- Produces a policy for presence coalescing and background batching.
- Produces client directives such as viewport culling, reduced non-essential animation/effects and deferred offscreen rendering.
- Persists policy decisions and publishes policy changes through the JSON WebSocket channel.

**Boundary:** The backend can publish and enforce server-side scheduling policy. The frontend must consume `client_directives` to actually adapt PixiJS rendering. The backend does not claim to control browser FPS itself.

### 3. Intelligent Sync Recovery Engine

- Starts and tracks a recovery session after reconnection.
- Replays batches of offline Yjs updates with client update IDs and content digests for idempotency.
- Skips already-applied duplicate updates and records replay attempts.
- Can flush the existing structured offline operation queue.
- Compares client/server Yjs state vectors and reports whether replicas have converged or need another sync exchange.
- Temporarily raises scheduler protection while recovery is active and returns to balanced settings after convergence.

Legacy conflict analysis, network scenario simulation and time-travel history services are retained as supporting diagnostic/test capabilities. They are not the three headline differentiators in this version.

## Requirements

- Node.js **22.13 or newer** (uses `node:sqlite`).
- npm.

## Start in development

Install dependencies in each application folder:

```bash
cd backend
npm install
cp .env.example .env   # Windows PowerShell: Copy-Item .env.example .env
npm start
```

Open a second terminal at the project root:

```bash
cd frontend
npm install
npm run dev
```

Open **http://localhost:5173**. Backend health is available at **http://localhost:1234/api/health**.

## Production build

```bash
cd frontend
npm install
npm run build

cd ../backend
npm install
npm start
```

The Vite build is written to `backend/public`, and Express serves it from **http://localhost:1234**.

## WebSocket endpoints

- `ws://localhost:1234/<roomId>` — standard `y-websocket` protocol used by SyncSpace. Awareness frames are adaptively coalesced; document sync frames stay immediate.
- `ws://localhost:1234/ws` — original JSON WebSocket API, including scheduler and recovery messages.

Do not run `frontend/src/server.cjs` alongside the integrated backend; the integrated backend owns the WebSocket port.

## Important API endpoints

### Adaptive Sync Scheduler

- `GET /api/workspaces/:workspaceId/sync-scheduler/status`
- `POST /api/workspaces/:workspaceId/sync-scheduler/flush`

### Network-Aware Performance Optimiser

- `GET /api/workspaces/:workspaceId/performance-optimizer`
- `POST /api/workspaces/:workspaceId/performance-optimizer/evaluate`
- `POST /api/workspaces/:workspaceId/performance/telemetry` (records telemetry and evaluates a policy)

### Intelligent Sync Recovery Engine

- `GET /api/workspaces/:workspaceId/sync-recovery/inspect`
- `POST /api/workspaces/:workspaceId/sync-recovery/start`
- `GET /api/workspaces/:workspaceId/sync-recovery/:recoveryId`
- `POST /api/workspaces/:workspaceId/sync-recovery/:recoveryId/updates`
- `POST /api/workspaces/:workspaceId/sync-recovery/:recoveryId/flush-queued`
- `POST /api/workspaces/:workspaceId/sync-recovery/:recoveryId/verify`

All write routes require a workspace member. Pass the member identity as `userId` in the JSON body or the `x-user-id` header. This remains a hackathon demo identity mechanism, not production authentication.

See `backend/PERFORMANCE_FEATURES.md` for request/response examples and integration guidance.

## Dataset and storage

The supplied dataset remains in `datasets/`:

- `01_real_source_data/` contains source-derived editing/network measurements.
- `02_synthetic_project_data/` contains labelled synthetic/derived application fixtures.
- `03_documentation/` contains licences, attribution, data dictionary and validation notes.

SQLite is created at `backend/data/studio.sqlite` by default. Override with `COLLAB_DB_PATH`.

## Tests

```bash
cd backend
npm test
```

Tests cover existing canvas/Yjs functionality plus scheduler priority/coalescing, actual y-websocket awareness batching, optimiser policies and idempotent sync recovery.

## Frontend integration

The updated studio keeps the existing Yjs maps, IndexedDB offline persistence and standard `y-websocket` room protocol. It now also:

- registers a stable demo identity for the room and connects it to the backend workspace (`SYNC_<ROOM>`);
- measures browser FPS/frame time, visible canvas objects, collaborators, and peer RTT/jitter, then posts live telemetry to the backend;
- displays the optimizer mode, scheduler status, browser measurements, and reconnect verification in the **Performance** panel;
- applies backend client directives through viewport culling, lower-cost canvas effects, optional reaction-animation reduction, and adaptive presence frequency;
- starts a recovery session after Yjs sync, flushes any structured server-side offline queue, and verifies state-vector convergence without clearing the local IndexedDB copy.

The nickname prompt starts empty. “Eg: Panda” is only a gray placeholder; type any nickname (up to 20 characters) before joining. The user ID is a local demo identity, not production authentication.

The latest frontend archive's standalone `health.js`, `history.js` and `inspector.js` helpers are retained under `frontend/src` as source files, but are not imported by the active studio; their legacy route assumptions are not part of this backend's supported API contract.

For local development, use two terminals: start `backend` first, then `frontend`. In production, run `npm run build` in `frontend` and start the backend; Express serves the generated `backend/public` files. Do not start the legacy `frontend/src/server.cjs` alongside the integrated backend.
