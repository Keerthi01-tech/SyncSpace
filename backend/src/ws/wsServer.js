import { WebSocketServer } from 'ws';
import { URL } from 'node:url';
import { newId } from '../utils/ids.js';
import { CORS_ORIGINS } from '../config.js';
import {
  requireBase64,
  requireFiniteNumber,
  validateOperationPayload,
  validateTelemetryPayload
} from '../utils/validation.js';

/**
 * Attaches the real-time WebSocket collaboration server at `/ws`.
 * Enforces workspace membership, unique per-socket sessionIds for multi-tab presence,
 * input validation, Yjs binary sync, live canvas operations, and telemetry.
 */
export function attachWebSocketServer(httpServer, services) {
  const { yjsManager, workspaceService, presenceService, conflictDetector, simulatorService, syncScheduler, performanceOptimizer, recoveryEngine } = services;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 10 * 1024 * 1024 });

  function rejectUpgrade(socket, status, message) {
    const body = String(message || 'Forbidden').replace(/[\r\n]/g, ' ');
    const label = status === 401 ? 'Unauthorized' : status === 404 ? 'Not Found' : 'Forbidden';
    socket.write(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    socket.destroy();
  }

  // Only claim the custom JSON endpoint. The sibling y-websocket compatibility
  // server handles room paths such as /abc123.
  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { socket.destroy(); return; }
    if (pathname !== '/ws') return;
    if (services.secureAuth) {
      if (!originIsAllowed(req)) { rejectUpgrade(socket, 403, 'WebSocket origin is not allowed'); return; }
      const actor = services.authService.authenticateWebSocketRequest(req);
      if (!actor) { rejectUpgrade(socket, 401, 'Sign in is required'); return; }
      try {
        const workspaceId = new URL(req.url, 'http://localhost').searchParams.get('workspaceId');
        if (!workspaceId) throw new Error('workspaceId is required');
        services.workspaceService.assertMember(workspaceId, actor.user_id);
      } catch (error) {
        const status = error.status === 404 ? 404 : 403;
        rejectUpgrade(socket, status, error.message);
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  // Map<workspaceId, Set<WebSocket>>
  const rooms = new Map();
  const readOnlyAllowed = new Set(['ping', 'join', 'yjs:sync_step_1', 'presence:cursor', 'presence:select', 'sync:scheduler_status', 'performance:telemetry']);

  function originIsAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    const ownOrigin = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
    return origin === ownOrigin || CORS_ORIGINS.includes(origin);
  }

  function joinRoom(ws, workspaceId, userId, requestedSessionId) {
    if (services.secureAuth) userId = ws.authenticatedUserId;
    workspaceService.assertMember(workspaceId, userId);

    const sessionId = services.secureAuth ? newId('SESS') : (requestedSessionId || newId('SESS'));
    if (ws.workspaceId && rooms.has(ws.workspaceId)) {
      rooms.get(ws.workspaceId).delete(ws);
    }
    ws.workspaceId = workspaceId;
    ws.userId = userId;
    ws.role = services.authService?.memberRole(workspaceId, userId) || 'editor';
    ws.sessionId = sessionId;

    if (!rooms.has(workspaceId)) rooms.set(workspaceId, new Set());
    rooms.get(workspaceId).add(ws);

    presenceService.join(workspaceId, { userId, sessionId });
  }

  function broadcast(workspaceId, payload, excludeWs = null) {
    const peers = rooms.get(workspaceId);
    if (!peers) return;
    const serialized = JSON.stringify(payload);
    for (const client of peers) {
      if (client !== excludeWs && client.readyState === 1) {
        client.send(serialized);
      }
    }
  }

  function sendJson(ws, payload) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(payload));
    }
  }

  // Document/CRDT and canvas-operation events are always immediate. Only cursor,
  // selection and low-priority metrics pass through the adaptive scheduler.
  const unsubYjs = yjsManager.onUpdate((ev) => broadcast(ev.workspaceId, ev));
  const unsubPresence = presenceService.onEvent((ev) => syncScheduler.dispatchOutbound(ev, (payload) => broadcast(payload.workspaceId, payload)));
  const unsubConflict = conflictDetector.onConflict((ev) => broadcast(ev.workspaceId, ev));
  const unsubSim = simulatorService.onMetric((ev) => {
    const workspaceId = ev.workspaceId || ev.metrics?.workspace_id;
    if (workspaceId) syncScheduler.dispatchOutbound({ ...ev, workspaceId }, (payload) => broadcast(payload.workspaceId, payload));
  });
  const unsubOptimizer = performanceOptimizer.onPolicy((ev) => syncScheduler.dispatchOutbound(ev, (payload) => broadcast(payload.workspaceId, payload)));

  wss.on('connection', (ws, req) => {
    let authenticatedActor = null;
    if (services.secureAuth) {
      if (!originIsAllowed(req)) {
        ws.close(1008, 'WebSocket origin is not allowed');
        return;
      }
      authenticatedActor = services.authService.authenticateWebSocketRequest(req);
      if (!authenticatedActor) {
        ws.close(1008, 'Sign in is required');
        return;
      }
      ws.authenticatedUserId = authenticatedActor.user_id;
      ws.authenticatedSessionId = authenticatedActor.session_id;
    }
    try {
      const parsed = new URL(req.url, 'http://localhost');
      const workspaceId = parsed.searchParams.get('workspaceId');
      const userId = services.secureAuth ? authenticatedActor.user_id : parsed.searchParams.get('userId');
      const sessionId = parsed.searchParams.get('sessionId');

      if (!workspaceId && services.secureAuth) throw new Error('workspaceId is required');
      if (workspaceId && userId) {
        joinRoom(ws, workspaceId, userId, sessionId);
        sendJson(ws, {
          type: 'init',
          workspaceId,
          userId: ws.userId,
          sessionId: ws.sessionId,
          stateVectorB64: yjsManager.getStateVectorB64(workspaceId),
          yjsStateB64: yjsManager.getStateUpdateB64(workspaceId),
          objects: yjsManager.listObjects(workspaceId).objects,
          presence: presenceService.getWorkspacePresence(workspaceId),
          openConflicts: conflictDetector.listConflicts(workspaceId, { status: 'OPEN' })
        });
      }
    } catch (err) {
      sendJson(ws, { type: 'error', code: err.code || 'FORBIDDEN', error: err.message });
      ws.close(4003, err.message);
      return;
    }

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        sendJson(ws, { type: 'error', code: 'VALIDATION_ERROR', error: 'Invalid JSON payload' });
        return;
      }

      const wsId = services.secureAuth ? ws.workspaceId : (msg.workspaceId || ws.workspaceId);
      const uId = services.secureAuth ? ws.authenticatedUserId : (msg.userId || ws.userId);

      try {
        if (services.secureAuth) {
          const session = services.authService.authenticateWebSocketRequest(req);
          const currentRole = services.authService.memberRole(wsId, uId);
          if (!session || session.user_id !== uId || !currentRole) {
            ws.close(1008, 'Workspace access revoked');
            return;
          }
          ws.role = currentRole;
          if (currentRole === 'viewer' && !readOnlyAllowed.has(msg.type)) {
            sendJson(ws, { type: 'error', code: 'READ_ONLY', error: 'Viewer access is read-only.' });
            return;
          }
        }
        switch (msg.type) {
          case 'ping':
            sendJson(ws, { type: 'pong', clientTs: msg.clientTs, serverTs: Date.now() });
            break;

          case 'join':
            joinRoom(ws, msg.workspaceId, services.secureAuth ? uId : msg.userId, msg.sessionId);
            sendJson(ws, {
              type: 'init',
              workspaceId: msg.workspaceId,
              userId: ws.userId,
              sessionId: ws.sessionId,
              stateVectorB64: yjsManager.getStateVectorB64(msg.workspaceId),
              yjsStateB64: yjsManager.getStateUpdateB64(msg.workspaceId),
              objects: yjsManager.listObjects(msg.workspaceId).objects,
              presence: presenceService.getWorkspacePresence(msg.workspaceId),
              openConflicts: conflictDetector.listConflicts(msg.workspaceId, { status: 'OPEN' })
            });
            break;

          case 'yjs:sync_step_1':
            workspaceService.assertMember(wsId, uId);
            if (msg.stateVectorB64) requireBase64(msg.stateVectorB64, 'stateVectorB64');
            sendJson(ws, {
              type: 'yjs:sync_step_2',
              workspaceId: wsId,
              updateB64: yjsManager.getStateUpdateB64(wsId, msg.stateVectorB64 || null),
              stateVectorB64: yjsManager.getStateVectorB64(wsId)
            });
            break;

          case 'yjs:update': {
            workspaceService.assertMember(wsId, uId);
            requireBase64(msg.updateB64, 'updateB64');
            const res = yjsManager.applyRawUpdate(wsId, msg.updateB64, uId, {
              canvasEventId: msg.canvasEventId,
              isOffline: msg.isOffline === true,
              knownSequenceNo: Number.isFinite(Number(msg.knownSequenceNo)) ? Number(msg.knownSequenceNo) : null
            });
            sendJson(ws, { type: 'yjs:ack', ...res });
            break;
          }

          case 'canvas:op': {
            workspaceService.assertMember(wsId, uId);
            validateOperationPayload({ ...msg, userId: uId });
            const sessionEntry = presenceService
              .getWorkspaceSessions(wsId)
              .find((s) => s.session_id === ws.sessionId);
            if (sessionEntry?.connection_state === 'OFFLINE' || msg.isOffline) {
              const queued = presenceService.enqueueOfflineEdit(wsId, uId, msg);
              sendJson(ws, { type: 'canvas:queued', ...queued });
            } else {
              const opRes = yjsManager.applyCanvasOperation(wsId, {
                ...msg,
                userId: uId,
                sessionId: ws.sessionId
              });
              sendJson(ws, { type: 'canvas:ack', ...opRes });
            }
            break;
          }

          case 'presence:cursor': {
            workspaceService.assertMember(wsId, uId);
            const cursorX = requireFiniteNumber(msg.cursorX, 'cursorX');
            const cursorY = requireFiniteNumber(msg.cursorY, 'cursorY');
            presenceService.updateCursor(wsId, uId, { cursorX, cursorY, sessionId: ws.sessionId });
            break;
          }

          case 'presence:select':
            workspaceService.assertMember(wsId, uId);
            presenceService.selectObject(wsId, uId, msg.selectedObjectId ?? null, ws.sessionId);
            break;

          case 'connection:state':
            workspaceService.assertMember(wsId, uId);
            if (msg.state === 'RECONNECTING' && msg.autoFlush !== false) {
              const flush = presenceService.flushOfflineQueue(wsId, uId, msg.networkMetrics || {});
              sendJson(ws, { type: 'sync:flushed_ack', ...flush });
            } else {
              presenceService.setConnectionState(wsId, uId, msg.state, msg.reason || 'ws_client_update', ws.sessionId);
            }
            break;

          case 'undo':
            workspaceService.assertMember(wsId, uId);
            sendJson(ws, { type: 'undo:result', ...yjsManager.undoForUser(wsId, uId) });
            break;

          case 'redo':
            workspaceService.assertMember(wsId, uId);
            sendJson(ws, { type: 'redo:result', ...yjsManager.redoForUser(wsId, uId) });
            break;

          case 'performance:telemetry': {
            workspaceService.assertMember(wsId, uId);
            validateTelemetryPayload(msg);
            const telemetry = simulatorService.recordPerformanceTelemetry(wsId, { ...msg, userId: uId, source_origin: 'live_browser' });
            const optimization = performanceOptimizer.evaluate(wsId, { ...msg, user_id: uId, source_origin: 'live_browser' });
            sendJson(ws, { type: 'performance:ack', ...telemetry, optimization });
            break;
          }

          case 'sync:scheduler_status':
            workspaceService.assertMember(wsId, uId);
            sendJson(ws, { type: 'sync:scheduler_status_ack', status: syncScheduler.getStatus(wsId) });
            break;

          case 'sync:recovery_start': {
            workspaceService.assertMember(wsId, uId);
            const recovery = recoveryEngine.startRecovery(wsId, uId, {
              sessionId: ws.sessionId,
              reason: msg.reason || 'RECONNECT',
              lastKnownSequenceNo: Number.isFinite(Number(msg.lastKnownSequenceNo)) ? Number(msg.lastKnownSequenceNo) : null
            });
            sendJson(ws, { type: 'sync:recovery_started', recovery });
            break;
          }

          case 'sync:recovery_updates': {
            workspaceService.assertMember(wsId, uId);
            const recovery = recoveryEngine.replayUpdates(wsId, msg.recoveryId, uId, msg.updates || []);
            sendJson(ws, { type: 'sync:recovery_updates_ack', recovery });
            break;
          }

          case 'sync:recovery_flush_queued': {
            workspaceService.assertMember(wsId, uId);
            const recovery = recoveryEngine.flushQueuedOperations(wsId, msg.recoveryId, uId, msg.networkMetrics || {});
            sendJson(ws, { type: 'sync:recovery_flush_queued_ack', recovery });
            break;
          }

          case 'sync:recovery_verify': {
            workspaceService.assertMember(wsId, uId);
            const result = recoveryEngine.verifyConvergence(wsId, msg.recoveryId, uId, msg.clientStateVectorB64);
            sendJson(ws, { type: 'sync:recovery_verify_ack', result });
            break;
          }

          default:
            sendJson(ws, { type: 'error', code: 'VALIDATION_ERROR', error: `Unknown message type: ${msg.type}` });
        }
      } catch (err) {
        sendJson(ws, { type: 'error', code: err.code || 'BAD_REQUEST', error: err.message });
      }
    });

    ws.on('close', () => {
      if (ws.workspaceId && rooms.has(ws.workspaceId)) {
        rooms.get(ws.workspaceId).delete(ws);
      }
      if (ws.workspaceId && ws.userId) {
        presenceService.leave(ws.workspaceId, ws.userId, ws.sessionId);
      }
    });
  });

  wss.on('close', () => {
    unsubYjs();
    unsubPresence();
    unsubConflict();
    unsubSim();
    unsubOptimizer();
  });

  return wss;
}
