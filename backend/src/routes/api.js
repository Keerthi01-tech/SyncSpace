import express from 'express';
import { CONNECTION_STATES } from '../config.js';
import { newId } from '../utils/ids.js';
import {
  HttpError,
  optionalFiniteNumber,
  requireBase64,
  requireEnum,
  requireFiniteNumber,
  requireNonEmptyString,
  validateNetworkControlPayload,
  validateOperationPayload,
  validateResolutionPayload,
  validateTelemetryPayload
} from '../utils/validation.js';

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function resolveActorUserId(req) {
  if (req.auth?.user_id) return req.auth.user_id;
  return req.body?.userId || req.body?.resolvedByUserId || req.headers['x-user-id'] || req.query?.userId || null;
}

/**
 * Express REST API router with strict input validation and workspace membership checks.
 */
export function createApiRouter(services) {
  const {
    db,
    yjsManager,
    workspaceService,
    presenceService,
    conflictDetector,
    historyService,
    simulatorService,
    syncScheduler,
    performanceOptimizer,
    recoveryEngine,
    authService,
    fileVaultService,
    secureAuth = true
  } = services;

  const router = express.Router();

  const requireAuth = (req, res, next) => {
    req.auth = authService?.authenticateRequest(req) || null;
    if (!req.auth) return res.status(401).json({ error: 'Sign in to access this workspace.', code: 'AUTH_REQUIRED' });
    next();
  };

  // Public endpoints are deliberately declared before the authentication gate.
  router.get('/health', (_req, res) => {
    const wsCount = db.prepare('SELECT COUNT(*) AS cnt FROM workspaces').get().cnt;
    res.json({ status: 'ok', service: 'collabspace', workspaces: wsCount, timestamp_utc: new Date().toISOString() });
  });

  router.post('/auth/register', asyncHandler(async (req, res) => {
    if (!secureAuth) throw new HttpError(404, 'Authentication is disabled in legacy test mode.', 'NOT_FOUND');
    const result = await authService.register({ ...(req.body || {}), inviteToken: req.body?.inviteToken || null });
    res.setHeader('Set-Cookie', authService.cookieHeader(result.token));
    res.status(201).json({ user: result.user, joinedWorkspaceId: result.joinedWorkspaceId, bootstrapAccount: result.isBootstrapAccount });
  }));

  router.post('/auth/login', asyncHandler(async (req, res) => {
    if (!secureAuth) throw new HttpError(404, 'Authentication is disabled in legacy test mode.', 'NOT_FOUND');
    const result = await authService.login({ ...(req.body || {}), ip: req.ip });
    res.setHeader('Set-Cookie', authService.cookieHeader(result.token));
    res.json({ user: result.user });
  }));

  router.post('/auth/logout', (req, res) => {
    if (secureAuth) authService.logout(req);
    res.setHeader('Set-Cookie', authService.clearCookieHeader());
    res.json({ loggedOut: true });
  });

  router.get('/auth/me', (req, res) => {
    if (!secureAuth) return res.status(401).json({ error: 'Authentication is disabled in legacy test mode.', code: 'AUTH_REQUIRED' });
    const user = authService.authenticateRequest(req);
    if (!user) return res.status(401).json({ error: 'Sign in to access this workspace.', code: 'AUTH_REQUIRED' });
    res.json({ user: { user_id: user.user_id, display_name: user.display_name, email: user.email } });
  });

  router.get('/auth/invites/:token', (req, res, next) => {
    if (!secureAuth) return next(new HttpError(404, 'Invitation not found.', 'NOT_FOUND'));
    try { res.json({ invite: authService.lookupInvite(req.params.token) }); } catch (error) { next(error); }
  });

  router.post('/auth/invites/accept', requireAuth, (req, res) => {
    const accepted = authService.acceptInvite(req.auth.user_id, req.body?.inviteToken);
    res.json({ accepted });
  });

  if (secureAuth) {
    router.use((req, res, next) => {
      req.auth = authService.authenticateRequest(req);
      if (!req.auth) return res.status(401).json({ error: 'Sign in to access this workspace.', code: 'AUTH_REQUIRED' });
      // Legacy service methods still accept a userId argument. Pin it to the server-validated
      // actor so a request body or x-user-id header cannot impersonate another member.
      if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
        req.body = { ...req.body, userId: req.auth.user_id, resolvedByUserId: req.auth.user_id };
      }
      next();
    });
  }

  const requireWorkspaceMember = (req, _res, next) => {
    const wsId = req.params.workspaceId;
    const actor = resolveActorUserId(req);
    workspaceService.assertMember(wsId, actor);
    if (secureAuth && authService.memberRole(wsId, actor) === 'viewer') {
      return next(new HttpError(403, 'Viewer access is read-only.', 'READ_ONLY'));
    }
    next();
  };

  const optionalMemberCheckOnRead = (req, _res, next) => {
    const wsId = req.params.workspaceId;
    const ws = db.prepare('SELECT workspace_id FROM workspaces WHERE workspace_id = ?').get(wsId);
    if (!ws) return next(new HttpError(404, `Workspace ${wsId} not found`, 'NOT_FOUND'));
    const actor = secureAuth ? req.auth?.user_id : (req.headers['x-user-id'] || req.query?.userId);
    if (secureAuth || actor) workspaceService.assertMember(wsId, actor);
    next();
  };

  // ---- Users ----
  router.get('/users', (req, res) => {
    res.json({ users: secureAuth ? [workspaceService.db?.prepare?.('SELECT * FROM users WHERE user_id = ?').get(req.auth.user_id) || authService.getUser(req.auth.user_id)] : workspaceService.listUsers() });
  });

  router.post('/users', (req, res) => {
    if (secureAuth) throw new HttpError(403, 'Authenticated identity profiles cannot be created or impersonated through this endpoint.', 'FORBIDDEN');
    const user = workspaceService.upsertUser(req.body || {});
    res.status(201).json({ user });
  });

  // ---- Workspaces & Workspace Sharing ----
  router.get('/workspaces', (req, res) => {
    res.json({ workspaces: secureAuth ? authService.listWorkspaces(req.auth.user_id) : workspaceService.listWorkspaces() });
  });

  router.post('/workspaces', (req, res) => {
    const workspaceId = secureAuth ? `SYNC_${newId('WS')}` : req.body?.workspaceId;
    const ws = workspaceService.createWorkspace(secureAuth
      ? { workspaceId, workspaceName: req.body?.workspaceName, purpose: req.body?.purpose || '', ownerUserId: req.auth.user_id, ownerDisplayName: req.auth.display_name }
      : (req.body || {}));
    if (secureAuth) authService.recordAudit({ workspaceId: ws.workspace_id, userId: req.auth.user_id, action: 'workspace.created', resourceType: 'workspace', resourceId: ws.workspace_id });
    res.status(201).json({ workspace: ws });
  });

  router.post('/workspaces/join', (req, res) => {
    if (secureAuth) throw new HttpError(403, 'Joining by workspace ID is disabled. Use a single-use workspace invitation.', 'INVITE_REQUIRED');
    const joined = workspaceService.joinWorkspace(req.body || {});
    res.json(joined);
  });

  router.get('/workspaces/:workspaceId', optionalMemberCheckOnRead, (req, res) => {
    const ws = workspaceService.getWorkspace(req.params.workspaceId);
    if (!ws) return res.status(404).json({ error: 'Workspace not found', code: 'NOT_FOUND' });
    if (secureAuth) {
      ws.invites = undefined;
      ws.member_role = authService.memberRole(req.params.workspaceId, req.auth.user_id);
    }
    res.json({ workspace: ws });
  });

  router.get('/workspaces/:workspaceId/members', optionalMemberCheckOnRead, (req, res) => {
    res.json({ members: workspaceService.listMembers(req.params.workspaceId) });
  });

  router.post('/workspaces/:workspaceId/invites', (req, res) => {
    if (secureAuth) {
      const invite = authService.createInvite(req.params.workspaceId, req.auth.user_id, req.body?.role || 'editor', req.body?.expiresInHours ?? 24);
      const baseUrl = process.env.PUBLIC_APP_URL || `${req.protocol}://${req.get('host')}`;
      invite.share_url = `${baseUrl.replace(/\/$/, '')}/auth.html?invite=${encodeURIComponent(invite.token)}`;
      delete invite.token;
      return res.status(201).json({ invite });
    }
    const baseUrl = req.body?.baseUrl || `${req.protocol}://${req.get('host')}`;
    const invite = workspaceService.createInvite(req.params.workspaceId, { ...(req.body || {}), baseUrl });
    res.status(201).json({ invite });
  });

  // ---- Canvas Objects & Viewport Culling ----
  router.get('/workspaces/:workspaceId/objects', optionalMemberCheckOnRead, (req, res) => {
    const { includeDeleted, minX, minY, maxX, maxY, objectType } = req.query;
    const result = yjsManager.listObjects(req.params.workspaceId, {
      includeDeleted: includeDeleted === 'true' || includeDeleted === '1',
      minX: optionalFiniteNumber(minX, 'minX') ?? null,
      minY: optionalFiniteNumber(minY, 'minY') ?? null,
      maxX: optionalFiniteNumber(maxX, 'maxX') ?? null,
      maxY: optionalFiniteNumber(maxY, 'maxY') ?? null,
      objectType: objectType || null
    });
    res.json(result);
  });

  router.post('/workspaces/:workspaceId/operations', requireWorkspaceMember, (req, res) => {
    validateOperationPayload(req.body);
    const result = yjsManager.applyCanvasOperation(req.params.workspaceId, req.body);
    if (secureAuth) authService.recordAudit({ workspaceId: req.params.workspaceId, userId: req.auth.user_id, action: `canvas.${String(req.body.operation || 'edit').toLowerCase()}`, resourceType: 'canvas_object', resourceId: req.body.objectId || null });
    res.status(201).json(result);
  });

  // ---- Yjs CRDT Binary Sync ----
  router.get('/workspaces/:workspaceId/yjs/state', optionalMemberCheckOnRead, (req, res) => {
    const { stateVectorB64 } = req.query;
    if (stateVectorB64) requireBase64(stateVectorB64, 'stateVectorB64');
    res.json({
      workspace_id: req.params.workspaceId,
      stateVectorB64: yjsManager.getStateVectorB64(req.params.workspaceId),
      updateB64: yjsManager.getStateUpdateB64(req.params.workspaceId, stateVectorB64 || null)
    });
  });

  router.get('/workspaces/:workspaceId/sheets/cells/:cellKey/attribution', requireAuth, (req, res) => {
    if (!/^[A-T](?:[1-9]|[1-4][0-9]|50)$/.test(req.params.cellKey)) {
      throw new HttpError(400, 'cellKey must be a cell reference from A1 through T50.', 'VALIDATION_ERROR');
    }
    workspaceService.assertMember(req.params.workspaceId, req.auth.user_id);
    const row = db.prepare(`
      SELECT a.cell_key,a.actor_user_id,u.display_name AS actor_display_name,a.edited_at_utc
      FROM sheet_cell_attributions a
      JOIN users u ON u.user_id=a.actor_user_id
      WHERE a.workspace_id=? AND a.cell_key=?
    `).get(req.params.workspaceId, req.params.cellKey);
    res.json({ attribution: row || null });
  });

  router.get('/workspaces/:workspaceId/sheets/attributions', requireAuth, (req, res) => {
    workspaceService.assertMember(req.params.workspaceId, req.auth.user_id);
    const attributions = db.prepare(`
      SELECT a.cell_key,a.actor_user_id,u.display_name AS actor_display_name,a.edited_at_utc
      FROM sheet_cell_attributions a
      JOIN users u ON u.user_id=a.actor_user_id
      WHERE a.workspace_id=?
      ORDER BY a.cell_key
    `).all(req.params.workspaceId);
    res.json({ attributions });
  });

  router.post('/workspaces/:workspaceId/yjs/sync', requireWorkspaceMember, (req, res) => {
    const { updateB64, userId, meta } = req.body || {};
    requireBase64(updateB64, 'updateB64');
    requireNonEmptyString(userId, 'userId');
    const actorUserId = secureAuth ? req.auth.user_id : userId;
    const result = yjsManager.applyRawUpdate(req.params.workspaceId, updateB64, actorUserId, meta, secureAuth ? req.auth.user_id : null);
    if (secureAuth) authService.recordAudit({ workspaceId: req.params.workspaceId, userId: req.auth.user_id, action: 'document.update_batch', resourceType: 'workspace', resourceId: req.params.workspaceId });
    res.json(result);
  });

  // ---- Personal Undo / Redo ----
  router.post('/workspaces/:workspaceId/undo', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = yjsManager.undoForUser(req.params.workspaceId, userId);
    if (secureAuth) authService.recordAudit({ workspaceId: req.params.workspaceId, userId: req.auth.user_id, action: 'canvas.undo', resourceType: 'workspace', resourceId: req.params.workspaceId });
    res.json(result);
  });

  router.post('/workspaces/:workspaceId/redo', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = yjsManager.redoForUser(req.params.workspaceId, userId);
    if (secureAuth) authService.recordAudit({ workspaceId: req.params.workspaceId, userId: req.auth.user_id, action: 'canvas.redo', resourceType: 'workspace', resourceId: req.params.workspaceId });
    res.json(result);
  });

  // ---- Presence & Connection Status ----
  router.get('/workspaces/:workspaceId/presence', optionalMemberCheckOnRead, (req, res) => {
    res.json({
      presence: presenceService.getWorkspacePresence(req.params.workspaceId),
      sessions: presenceService.getWorkspaceSessions(req.params.workspaceId)
    });
  });

  router.post('/workspaces/:workspaceId/presence/join', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const state = presenceService.join(req.params.workspaceId, { ...(req.body || {}), userId });
    res.json({ state });
  });

  router.post('/workspaces/:workspaceId/presence/leave', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const out = presenceService.leave(req.params.workspaceId, userId, req.body?.sessionId || null);
    res.json(out);
  });

  router.post('/workspaces/:workspaceId/presence/cursor', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const cursorX = requireFiniteNumber(req.body?.cursorX, 'cursorX');
    const cursorY = requireFiniteNumber(req.body?.cursorY, 'cursorY');
    const state = presenceService.updateCursor(req.params.workspaceId, userId, {
      cursorX,
      cursorY,
      sessionId: req.body?.sessionId || null
    });
    res.json({ state });
  });

  router.post('/workspaces/:workspaceId/presence/select', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const state = presenceService.selectObject(
      req.params.workspaceId,
      userId,
      req.body?.selectedObjectId ?? null,
      req.body?.sessionId || null
    );
    res.json({ state });
  });

  router.post('/workspaces/:workspaceId/connection-state', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const state = requireEnum(req.body?.state, CONNECTION_STATES, 'state');
    const updated = presenceService.setConnectionState(
      req.params.workspaceId,
      userId,
      state,
      req.body?.reason || 'status_update',
      req.body?.sessionId || null
    );
    res.json({ state: updated });
  });

  // ---- Offline Editing & Auto Sync ----
  router.get('/workspaces/:workspaceId/offline/queue', optionalMemberCheckOnRead, (req, res) => {
    const { userId } = req.query;
    res.json({ queue: presenceService.listOfflineQueue(req.params.workspaceId, userId || null) });
  });

  router.post('/workspaces/:workspaceId/offline/queue', requireWorkspaceMember, (req, res) => {
    validateOperationPayload(req.body);
    const { userId, ...payload } = req.body;
    const queued = presenceService.enqueueOfflineEdit(req.params.workspaceId, userId, payload);
    res.status(201).json(queued);
  });

  router.post('/workspaces/:workspaceId/offline/flush', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = presenceService.flushOfflineQueue(req.params.workspaceId, userId, req.body?.networkMetrics || {});
    res.json(result);
  });

  // ---- Persistence & Recovery ----
  router.post('/workspaces/:workspaceId/persistence/checkpoint', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const triggerType = req.body?.triggerType || 'MANUAL_SAVE';
    const checkpoint = yjsManager.saveCheckpoint(req.params.workspaceId, triggerType, userId);
    res.json({ checkpoint });
  });

  router.get('/workspaces/:workspaceId/persistence/recover', optionalMemberCheckOnRead, (req, res) => {
    const objects = yjsManager.listObjects(req.params.workspaceId);
    const checkpoints = db
      .prepare('SELECT * FROM persistence_events WHERE workspace_id = ? ORDER BY event_timestamp_utc DESC LIMIT 10')
      .all(req.params.workspaceId);
    res.json({
      workspace_id: req.params.workspaceId,
      stateVectorB64: yjsManager.getStateVectorB64(req.params.workspaceId),
      ...objects,
      recent_checkpoints: checkpoints
    });
  });

  // ---- Supporting capability: Semantic Conflict Detector API (kept for diagnostics) ----
  router.get('/workspaces/:workspaceId/conflicts', optionalMemberCheckOnRead, (req, res) => {
    const { status, detectorResult } = req.query;
    const conflicts = conflictDetector.listConflicts(req.params.workspaceId, {
      status: status || null,
      detectorResult: detectorResult || null
    });
    res.json({ count: conflicts.length, conflicts });
  });

  router.get('/conflicts/:conflictId', (req, res) => {
    const conflict = conflictDetector.getConflict(req.params.conflictId);
    if (!conflict) return res.status(404).json({ error: 'Conflict not found', code: 'NOT_FOUND' });
    if (secureAuth) workspaceService.assertMember(conflict.workspace_id, req.auth.user_id);
    res.json({ conflict });
  });

  router.post('/conflicts/:conflictId/resolve', (req, res) => {
    validateResolutionPayload(req.body);
    const conflict = conflictDetector.getConflict(req.params.conflictId);
    if (!conflict) return res.status(404).json({ error: 'Conflict not found', code: 'NOT_FOUND' });
    const resolvedByUserId = requireNonEmptyString(req.body.resolvedByUserId, 'resolvedByUserId');
    workspaceService.assertMember(conflict.workspace_id, resolvedByUserId);
    if (secureAuth && authService.memberRole(conflict.workspace_id, resolvedByUserId) === 'viewer') throw new HttpError(403, 'Viewer access is read-only.', 'READ_ONLY');
    const resolved = conflictDetector.resolveConflict(req.params.conflictId, req.body);
    res.json(resolved);
  });

  router.post('/conflicts/analyze', (req, res) => {
    const { eventA, eventB, isCausallyOrdered = false } = req.body || {};
    if (!eventA || !eventB || typeof eventA !== 'object' || typeof eventB !== 'object') {
      throw new HttpError(400, 'eventA and eventB objects are required', 'VALIDATION_ERROR');
    }
    res.json({ analysis: conflictDetector.classifyPair(eventA, eventB, Boolean(isCausallyOrdered)) });
  });

  // ---- Supporting capability: Network scenario simulator and live browser telemetry ----
  router.get('/simulator/scenarios', (_req, res) => {
    res.json({ scenarios: simulatorService.listScenarios() });
  });

  router.get('/simulator/scenarios/:scenarioId/samples', (req, res) => {
    const limit = optionalFiniteNumber(req.query.limit, 'limit', { min: 1, max: 1000 }) ?? 120;
    res.json({ samples: simulatorService.getScenarioSamples(req.params.scenarioId, limit) });
  });

  router.post('/simulator/sessions', (req, res) => {
    const wsId = req.body?.workspaceId || 'WS_NETWORK_001';
    const userAId = secureAuth ? req.auth.user_id : (req.body?.userAId || 'USR_NET_A');
    // In authenticated mode both simulated peers are the signed-in owner; the
    // diagnostic tool must not manufacture edits attributed to another member.
    const userBId = secureAuth ? req.auth.user_id : (req.body?.userBId || 'USR_NET_B');
    workspaceService.assertMember(wsId, userAId);
    workspaceService.assertMember(wsId, userBId);
    if (secureAuth && authService.memberRole(wsId, userAId) !== 'owner') throw new HttpError(403, 'Only a workspace Owner can run the network simulator.', 'FORBIDDEN');
    const session = simulatorService.createSession(req.body || {});
    res.status(201).json({ session });
  });

  router.get('/simulator/sessions/:simId/metrics', (req, res) => {
    const metrics = simulatorService.getMetrics(req.params.simId);
    if (!metrics) return res.status(404).json({ error: 'Simulator session not found', code: 'NOT_FOUND' });
    if (secureAuth && metrics.workspace_id) workspaceService.assertMember(metrics.workspace_id, req.auth.user_id);
    res.json({ metrics });
  });

  router.post('/simulator/sessions/:simId/control', asyncHandler(async (req, res) => {
    const session = simulatorService.getSession(req.params.simId);
    if (!session) throw new HttpError(404, 'Simulator session not found.', 'NOT_FOUND');
    if (secureAuth) {
      workspaceService.assertMember(session.workspace_id, req.auth.user_id);
      if (authService.memberRole(session.workspace_id, req.auth.user_id) !== 'owner') throw new HttpError(403, 'Only a workspace Owner can control the network simulator.', 'FORBIDDEN');
    }
    validateNetworkControlPayload(req.body);
    const { side = 'A', ...control } = req.body || {};
    const out = await simulatorService.controlPeer(req.params.simId, side, control);
    res.json(out);
  }));

  router.post('/simulator/sessions/:simId/edit', asyncHandler(async (req, res) => {
    const session = simulatorService.getSession(req.params.simId);
    if (!session) throw new HttpError(404, 'Simulator session not found.', 'NOT_FOUND');
    if (secureAuth) {
      workspaceService.assertMember(session.workspace_id, req.auth.user_id);
      if (authService.memberRole(session.workspace_id, req.auth.user_id) !== 'owner') throw new HttpError(403, 'Only a workspace Owner can run simulated edits.', 'FORBIDDEN');
    }
    validateNetworkControlPayload(req.body);
    const { side = 'A', ...edit } = req.body || {};
    requireNonEmptyString(edit.operation, 'operation');
    const out = await simulatorService.simulateEdit(req.params.simId, side, edit);
    res.json(out);
  }));

  router.get('/workspaces/:workspaceId/performance', optionalMemberCheckOnRead, (req, res) => {
    res.json(simulatorService.getPerformanceSummary(req.params.workspaceId));
  });

  router.post('/workspaces/:workspaceId/performance/telemetry', requireWorkspaceMember, (req, res) => {
    validateTelemetryPayload(req.body);
    const actorUserId = resolveActorUserId(req);
    const telemetry = simulatorService.recordPerformanceTelemetry(req.params.workspaceId, {
      ...req.body,
      userId: actorUserId || req.body.userId || null,
      source_origin: req.body.source_origin || 'live_browser'
    });
    const optimization = performanceOptimizer.evaluate(req.params.workspaceId, {
      ...req.body,
      user_id: actorUserId || req.body.userId || null,
      source_origin: req.body.source_origin || 'live_browser'
    });
    res.status(201).json({ ...telemetry, optimization });
  });

  // ---- Unique Feature 1: Adaptive Sync Scheduler ----
  router.get('/workspaces/:workspaceId/sync-scheduler/status', optionalMemberCheckOnRead, (req, res) => {
    res.json(syncScheduler.getStatus(req.params.workspaceId));
  });

  router.post('/workspaces/:workspaceId/sync-scheduler/flush', requireWorkspaceMember, (req, res) => {
    syncScheduler.flushWorkspace(req.params.workspaceId, 'api_manual_flush');
    res.json({ flushed: true, status: syncScheduler.getStatus(req.params.workspaceId) });
  });

  // ---- Unique Feature 2: Network-Aware Performance Optimiser ----
  router.get('/workspaces/:workspaceId/performance-optimizer', optionalMemberCheckOnRead, (req, res) => {
    res.json({
      latest: performanceOptimizer.getLatest(req.params.workspaceId),
      decisions: performanceOptimizer.listDecisions(req.params.workspaceId, 20)
    });
  });

  router.post('/workspaces/:workspaceId/performance-optimizer/evaluate', requireWorkspaceMember, (req, res) => {
    validateTelemetryPayload(req.body);
    const actorUserId = resolveActorUserId(req);
    const decision = performanceOptimizer.evaluate(req.params.workspaceId, {
      ...req.body,
      user_id: actorUserId || req.body.userId || null,
      source_origin: req.body.source_origin || 'live_browser'
    });
    res.status(201).json({ decision });
  });

  // ---- Unique Feature 3: Intelligent Sync Recovery Engine ----
  router.get('/workspaces/:workspaceId/sync-recovery/inspect', optionalMemberCheckOnRead, (req, res) => {
    res.json(recoveryEngine.inspectWorkspace(req.params.workspaceId));
  });

  router.post('/workspaces/:workspaceId/sync-recovery/start', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const recovery = recoveryEngine.startRecovery(req.params.workspaceId, userId, {
      sessionId: req.body?.sessionId || null,
      reason: req.body?.reason || 'RECONNECT',
      lastKnownSequenceNo: optionalFiniteNumber(req.body?.lastKnownSequenceNo, 'lastKnownSequenceNo', { min: 0 }) ?? null
    });
    res.status(201).json({ recovery });
  });

  router.get('/workspaces/:workspaceId/sync-recovery/:recoveryId', optionalMemberCheckOnRead, (req, res) => {
    const recovery = recoveryEngine.getRecovery(req.params.recoveryId);
    if (!recovery || recovery.workspace_id !== req.params.workspaceId) {
      return res.status(404).json({ error: 'Recovery session not found', code: 'NOT_FOUND' });
    }
    res.json({ recovery });
  });

  router.post('/workspaces/:workspaceId/sync-recovery/:recoveryId/updates', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const recovery = recoveryEngine.replayUpdates(
      req.params.workspaceId,
      req.params.recoveryId,
      userId,
      req.body?.updates || []
    );
    res.json({ recovery });
  });

  router.post('/workspaces/:workspaceId/sync-recovery/:recoveryId/flush-queued', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = recoveryEngine.flushQueuedOperations(
      req.params.workspaceId,
      req.params.recoveryId,
      userId,
      req.body?.networkMetrics || {}
    );
    res.json({ recovery: result });
  });

  router.post('/workspaces/:workspaceId/sync-recovery/:recoveryId/verify', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = recoveryEngine.verifyConvergence(
      req.params.workspaceId,
      req.params.recoveryId,
      userId,
      req.body?.clientStateVectorB64
    );
    res.json({ result });
  });

  // Legacy diagnostic APIs retained for compatibility; the three headline differentiators above
  // are Adaptive Sync Scheduler, Network-Aware Performance Optimiser and Intelligent Sync Recovery.
  // ---- Historical Board History Diagnostics ----
  router.get('/workspaces/:workspaceId/history/timeline', optionalMemberCheckOnRead, (req, res) => {
    const { limit, offset, userId, fromSeq, toSeq } = req.query;
    res.json(historyService.getTimeline(req.params.workspaceId, {
      limit: optionalFiniteNumber(limit, 'limit', { min: 1, max: 1000 }) ?? 100,
      offset: optionalFiniteNumber(offset, 'offset', { min: 0 }) ?? 0,
      userId: userId || null,
      fromSeq: optionalFiniteNumber(fromSeq, 'fromSeq', { min: 0 }) ?? null,
      toSeq: optionalFiniteNumber(toSeq, 'toSeq', { min: 0 }) ?? null
    }));
  });

  router.get('/workspaces/:workspaceId/history/versions', optionalMemberCheckOnRead, (req, res) => {
    res.json({ versions: historyService.listVersions(req.params.workspaceId) });
  });

  router.get('/workspaces/:workspaceId/history/preview', optionalMemberCheckOnRead, (req, res) => {
    const { versionId, sequenceNo, timestampUtc } = req.query;
    const state = historyService.reconstructStateAt(req.params.workspaceId, {
      versionId: versionId || null,
      sequenceNo: optionalFiniteNumber(sequenceNo, 'sequenceNo', { min: 0 }) ?? null,
      timestampUtc: timestampUtc || null
    });
    res.json(state);
  });

  router.get('/workspaces/:workspaceId/history/diff', optionalMemberCheckOnRead, (req, res) => {
    const { fromSeq, toSeq, fromVersionId, toVersionId } = req.query;
    const diff = historyService.compareStates(req.params.workspaceId, {
      fromSeq: optionalFiniteNumber(fromSeq, 'fromSeq', { min: 0 }) ?? null,
      toSeq: optionalFiniteNumber(toSeq, 'toSeq', { min: 0 }) ?? null,
      fromVersionId: fromVersionId || null,
      toVersionId: toVersionId || null
    });
    res.json(diff);
  });

  router.post('/workspaces/:workspaceId/history/restore', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = historyService.restoreVersion(req.params.workspaceId, {
      targetVersionId: req.body?.targetVersionId || null,
      targetSequenceNo: optionalFiniteNumber(req.body?.targetSequenceNo, 'targetSequenceNo', { min: 0 }) ?? null,
      userId
    });
    res.json(result);
  });

  // ---- Workspace dashboard, audit trail, and member administration ----
  router.get('/workspaces/:workspaceId/audit', optionalMemberCheckOnRead, (req, res) => {
    const events = secureAuth
      ? authService.listAudit(req.params.workspaceId, req.query.limit, req.query.offset)
      : [];
    res.json({ events });
  });

  router.get('/workspaces/:workspaceId/summary', optionalMemberCheckOnRead, (req, res) => {
    if (!secureAuth) return res.json({ online_members: 0, edits_today: 0, pending_recoveries: 0, activity_by_day: [] });
    const workspaceId = req.params.workspaceId;
    const today = new Date().toISOString().slice(0, 10);
    const editsToday = db.prepare(`SELECT COUNT(*) AS count FROM audit_events WHERE workspace_id=? AND substr(created_at_utc,1,10)=? AND action NOT IN ('member.invite_accepted','invite.created','invite.revoked')`).get(workspaceId, today).count;
    const pendingRecoveries = db.prepare(`SELECT COUNT(*) AS count FROM sync_recovery_sessions WHERE workspace_id=? AND status='IN_PROGRESS'`).get(workspaceId).count;
    const activity = db.prepare(`SELECT substr(created_at_utc,1,10) AS day,COUNT(*) AS count FROM audit_events WHERE workspace_id=? AND created_at_utc>=datetime('now','-6 days') GROUP BY substr(created_at_utc,1,10) ORDER BY day`).all(workspaceId);
    res.json({ online_members: presenceService.getWorkspacePresence(workspaceId).length, edits_today: editsToday, pending_recoveries: pendingRecoveries, activity_by_day: activity });
  });

  router.patch('/workspaces/:workspaceId/members/:userId', (req, res) => {
    const result = authService.setMemberRole(req.params.workspaceId, req.params.userId, req.body?.role, req.auth.user_id);
    res.json({ member: result });
  });

  router.delete('/workspaces/:workspaceId/members/:userId', (req, res) => {
    res.json(authService.removeMember(req.params.workspaceId, req.params.userId, req.auth.user_id));
  });

  router.post('/workspaces/:workspaceId/invites/:inviteId/revoke', (req, res) => {
    res.json(authService.revokeInvite(req.params.workspaceId, req.params.inviteId, req.auth.user_id));
  });

  // ---- Encrypted, versioned Files Vault ----
  router.get('/workspaces/:workspaceId/files', optionalMemberCheckOnRead, (req, res) => {
    res.json({ files: fileVaultService.listFiles(req.params.workspaceId) });
  });

  router.post('/workspaces/:workspaceId/files', requireWorkspaceMember, express.raw({ type: 'application/octet-stream', limit: '10mb' }), (req, res) => {
    const fileName = decodeURIComponent(String(req.get('x-file-name') || 'file').slice(0, 600));
    const result = fileVaultService.upload(req.params.workspaceId, req.auth.user_id, fileName, req.get('x-file-type'), req.body || Buffer.alloc(0));
    res.status(201).json(result);
  });

  router.put('/workspaces/:workspaceId/files/:fileId', requireWorkspaceMember, express.raw({ type: 'application/octet-stream', limit: '10mb' }), (req, res) => {
    const expectedVersionId = String(req.get('if-match') || '').replace(/^"|"$/g, '') || null;
    const result = fileVaultService.saveEditedVersion(req.params.workspaceId, req.params.fileId, req.auth.user_id, req.body || Buffer.alloc(0), expectedVersionId);
    res.status(201).json(result);
  });

  router.get('/workspaces/:workspaceId/files/:fileId/versions', optionalMemberCheckOnRead, (req, res) => {
    res.json({ versions: fileVaultService.listVersions(req.params.workspaceId, req.params.fileId) });
  });

  router.get('/workspaces/:workspaceId/files/:fileId/versions/:versionId', optionalMemberCheckOnRead, (req, res) => {
    const file = fileVaultService.download(req.params.workspaceId, req.params.fileId, req.params.versionId);
    if (req.auth?.user_id) {
      authService.recordAudit({
        workspaceId: req.params.workspaceId,
        userId: req.auth.user_id,
        action: 'file.downloaded',
        resourceType: 'file',
        resourceId: req.params.fileId,
        detail: { version_id: req.params.versionId }
      });
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', file.mime_type);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
    res.send(file.data);
  });

  router.delete('/workspaces/:workspaceId/files/:fileId', requireWorkspaceMember, (req, res) => {
    res.json(fileVaultService.delete(req.params.workspaceId, req.params.fileId, req.auth.user_id));
  });

  router.post('/workspaces/:workspaceId/files/:fileId/restore', requireWorkspaceMember, (req, res) => {
    res.json(fileVaultService.restoreVersion(req.params.workspaceId, req.params.fileId, req.body?.versionId, req.auth.user_id));
  });

  return router;
}
