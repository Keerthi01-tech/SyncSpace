import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { CORS_ORIGINS, DB_PATH, PUBLIC_DIR } from './config.js';
import { createDatabase } from './db/database.js';
import { seedDatabaseFromDataset } from './db/seeder.js';
import { YjsWorkspaceManager } from './services/yjsWorkspaceManager.js';
import { WorkspaceService } from './services/workspaceService.js';
import { AuthService } from './services/authService.js';
import { FileVaultService } from './services/fileVaultService.js';
import { PresenceAndSyncService } from './services/presenceService.js';
import { ConflictDetectorService } from './services/conflictDetectorService.js';
import { TimeTravelHistoryService } from './services/timeTravelHistoryService.js';
import { NetworkSimulatorService } from './services/networkSimulatorService.js';
import { AdaptiveSyncScheduler } from './services/adaptiveSyncScheduler.js';
import { NetworkAwarePerformanceOptimizer } from './services/networkAwarePerformanceOptimizer.js';
import { IntelligentSyncRecoveryEngine } from './services/intelligentSyncRecoveryEngine.js';
import { createApiRouter } from './routes/api.js';
import { attachWebSocketServer } from './ws/wsServer.js';
import { attachSyncSpaceWebSocketCompatibility } from './ws/syncSpaceCompat.js';
import { HttpError } from './utils/validation.js';

/**
 * Builds and wires the complete application container (DB, services, Express app, HTTP + WS server).
 */
export function createStudioApp(options = {}) {
  const dbPath = options.dbPath || DB_PATH;
  const db = createDatabase(dbPath);

  if (options.seed !== false) {
    seedDatabaseFromDataset(db, {
      maxTraceEvents: options.maxTraceEvents ?? null
    });
  }

  const conflictDetector = new ConflictDetectorService(db);
  const yjsManager = new YjsWorkspaceManager(db, {
    conflictDetector,
    autosaveDebounceMs: options.autosaveDebounceMs ?? 400
  });
  conflictDetector.setYjsManager(yjsManager);

  const workspaceService = new WorkspaceService(db, yjsManager);
  const authService = new AuthService(db, workspaceService, options.auth || {});
  const fileVaultService = new FileVaultService(db, authService, options.fileVault || {});
  const presenceService = new PresenceAndSyncService(db, yjsManager);
  const historyService = new TimeTravelHistoryService(db, yjsManager);
  const simulatorService = new NetworkSimulatorService(db, yjsManager, presenceService);
  const syncScheduler = new AdaptiveSyncScheduler(db, options.syncScheduler || {});
  const performanceOptimizer = new NetworkAwarePerformanceOptimizer(db, syncScheduler, options.performanceOptimizer || {});
  const recoveryEngine = new IntelligentSyncRecoveryEngine(db, yjsManager, presenceService, syncScheduler);

  const services = {
    db,
    yjsManager,
    workspaceService,
    authService,
    fileVaultService,
    secureAuth: options.secureAuth !== false,
    presenceService,
    conflictDetector,
    historyService,
    simulatorService,
    syncScheduler,
    performanceOptimizer,
    recoveryEngine
  };

  const allowedOrigins = options.corsOrigins || CORS_ORIGINS;
  const app = express();
  app.use((req, res, next) => {
    const origin = req.get('origin');
    const sameOrigin = origin && origin === `${req.protocol}://${req.get('host')}`;
    if (sameOrigin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', req.get('access-control-request-headers') || 'Content-Type');
        return res.status(204).end();
      }
      return next();
    }
    return cors({
      origin(requestOrigin, cb) {
        if (!requestOrigin || allowedOrigins.includes('*') || allowedOrigins.includes(requestOrigin)) return cb(null, true);
        return cb(new HttpError(403, `CORS origin ${requestOrigin} is not allowed`, 'CORS_FORBIDDEN'));
      }
    })(req, res, next);
  });
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', createApiRouter(services));

  // Serve the Vite production build from the same origin in production.
  if (fs.existsSync(PUBLIC_DIR)) {
    app.use(express.static(PUBLIC_DIR));
    app.get('/', (_req, res, next) => {
      const indexFile = path.join(PUBLIC_DIR, 'index.html');
      if (fs.existsSync(indexFile)) return res.sendFile(indexFile);
      next();
    });
  }

  // Error handler preserving explicit HTTP status codes (400 / 403 / 404)
  app.use((err, _req, res, _next) => {
    const status = err.status || (err.message?.includes('not found') ? 404 : 400);
    res.status(status).json({
      error: err.message || 'Internal server error',
      code: err.code || (status === 404 ? 'NOT_FOUND' : status === 403 ? 'FORBIDDEN' : 'BAD_REQUEST')
    });
  });

  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, services);
  const syncSpaceWss = attachSyncSpaceWebSocketCompatibility(server, services);

  function close() {
    for (const client of [...wss.clients, ...syncSpaceWss.clients]) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    yjsManager.flushAllPendingAutosaves();
    syncScheduler.close();
    wss.close();
    syncSpaceWss.close();
    yjsManager.destroyDocuments?.();
    server.close();
    if (db.isOpen) db.close();
  }

  return { app, server, wss, syncSpaceWss, services, close };
}
