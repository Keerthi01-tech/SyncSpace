import { createRequire } from 'node:module';
import { WebSocketServer } from 'ws';
import yWebSocketUtils from 'y-websocket/bin/utils';
import { CORS_ORIGINS } from '../config.js';

const require = createRequire(import.meta.url);
const decoding = require('lib0/decoding');
const encoding = require('lib0/encoding');

const { setupWSConnection } = yWebSocketUtils;
const SAFE_ROOM = /^[A-Za-z0-9_-]{3,40}$/;
const boundAwarenessDocs = new WeakSet();

function incomingYjsMessage(data, ws, actor, role) {
  try {
    if (typeof data === 'string') return null;
    const original = Buffer.from(data);
    const decoder = decoding.createDecoder(original);
    const messageType = decoding.readVarUint(decoder);
    if (messageType === 0) {
      const syncSubtype = decoding.readVarUint(decoder);
      if (role === 'viewer' && (syncSubtype === 1 || syncSubtype === 2)) return null;
      ws.__lastSyncSubtype = syncSubtype;
      return original;
    }
    if (messageType !== 1) return null;

    const awarenessUpdate = decoding.readVarUint8Array(decoder);
    const awarenessDecoder = decoding.createDecoder(awarenessUpdate);
    const count = decoding.readVarUint(awarenessDecoder);
    // y-websocket clients publish awareness for their own Y.Doc client ID only.
    // Reject batched/multi-client packets so a member cannot spoof or clear another user's presence.
    if (count !== 1) return null;
    const clientId = decoding.readVarUint(awarenessDecoder);
    const clock = decoding.readVarUint(awarenessDecoder);
    let state;
    try { state = JSON.parse(decoding.readVarString(awarenessDecoder)); } catch { return null; }
    if (ws.__awarenessClientId === undefined) ws.__awarenessClientId = clientId;
    if (ws.__awarenessClientId !== clientId) return null;

    if (state !== null) {
      if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
      const userRow = ws.authUser || {};
      state = {
        ...state,
        user: {
          id: actor.user_id,
          name: actor.display_name,
          color: userRow.color_hex || '#7C5CFF'
        }
      };
    }

    const inner = encoding.createEncoder();
    encoding.writeVarUint(inner, 1);
    encoding.writeVarUint(inner, clientId);
    encoding.writeVarUint(inner, clock);
    encoding.writeVarString(inner, JSON.stringify(state));
    const outer = encoding.createEncoder();
    encoding.writeVarUint(outer, 1);
    encoding.writeVarUint8Array(outer, encoding.toUint8Array(inner));
    return Buffer.from(encoding.toUint8Array(outer));
  } catch {
    return null;
  }
}

function rejectUpgrade(socket, status, message) {
  const body = String(message || 'Forbidden').replace(/[\r\n]/g, ' ');
  socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  socket.destroy();
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const ownOrigin = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
  return origin === ownOrigin || CORS_ORIGINS.includes(origin);
}

function installAuthenticatedInputGate(ws, req, workspaceId, actor, initialRole, services) {
  ws.authenticatedUserId = actor.user_id;
  ws.authenticatedDisplayName = actor.display_name;
  ws.authUser = services.db.prepare('SELECT color_hex FROM users WHERE user_id=?').get(actor.user_id) || {};
  ws.sessionId = actor.session_id;
  ws.role = initialRole;
  const originalEmit = ws.emit;
  ws.emit = function secureEmit(event, ...args) {
    if (event === 'message') {
      const currentSession = services.authService.authenticateWebSocketRequest(req);
      const currentRole = services.authService.memberRole(workspaceId, actor.user_id);
      if (!currentSession || currentSession.user_id !== actor.user_id || !currentRole) {
        queueMicrotask(() => { try { ws.close(1008, 'Workspace access revoked'); } catch { /* ignore */ } });
        return true;
      }
      const sanitized = incomingYjsMessage(args[0], ws, actor, currentRole);
      if (!sanitized) return true;
      args[0] = sanitized;
      args[1] = true;
      ws.role = currentRole;
    }
    return originalEmit.call(this, event, ...args);
  };
}

function extractAwarenessClientIds(data) {
  try {
    if (typeof data === 'string') return null;
    const bytes = Buffer.from(data);
    const decoder = decoding.createDecoder(bytes);
    const messageType = decoding.readVarUint(decoder);
    if (messageType !== 1) return null; // y-websocket messageSync is type 0 and stays immediate.
    const update = decoding.readVarUint8Array(decoder);
    const awarenessDecoder = decoding.createDecoder(update);
    const count = decoding.readVarUint(awarenessDecoder);
    if (!Number.isInteger(count) || count < 0 || count > 1000) return null;
    const ids = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(decoding.readVarUint(awarenessDecoder));
      decoding.readVarUint(awarenessDecoder); // clock
      decoding.readVarString(awarenessDecoder); // state JSON
    }
    return ids;
  } catch {
    return null;
  }
}

function installAdaptiveAwarenessSend(ws, workspaceId, doc, scheduler) {
  if (!scheduler || ws.__adaptiveAwarenessSendInstalled) return;
  const originalSend = ws.send.bind(ws);
  ws.__adaptiveAwarenessSendInstalled = true;
  ws.send = function adaptiveScheduledSend(data, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    const ids = extractAwarenessClientIds(data);
    if (ids && ids.length) {
      scheduler.scheduleAwarenessPacket({
        workspaceId,
        socket: ws,
        doc,
        clientIds: ids,
        sendOriginal: (message, done) => originalSend(message, {}, done),
        callback: cb
      });
      return ws;
    }
    return originalSend(data, options, callback);
  };
}

function roomToWorkspaceId(roomId) {
  return `SYNC_${roomId.toUpperCase()}`;
}

function ensureRoomWorkspace(workspaceId, roomId, workspaceService, yjsManager) {
  if (workspaceService.getWorkspace(workspaceId)) return;
  workspaceService.createWorkspace({
    workspaceId,
    workspaceName: `SyncSpace room ${roomId}`,
    purpose: 'Room created automatically by the SyncSpace y-websocket provider',
    ownerUserId: `SYNC_OWNER_${roomId.toUpperCase()}`,
    ownerDisplayName: 'SyncSpace room owner'
  });
  // Workspace creation also primes the shared WSSharedDoc through the manager.
  yjsManager.getDoc(workspaceId);
}

function bindAwarenessToPresence(doc, workspaceId, services) {
  if (boundAwarenessDocs.has(doc)) return;
  boundAwarenessDocs.add(doc);
  const { workspaceService, presenceService } = services;
  const clientActors = new Map();

  doc.awareness.on('update', ({ added, updated, removed }) => {
    const states = doc.awareness.getStates();
    for (const clientId of [...added, ...updated]) {
      const state = states.get(clientId);
      const profile = state?.user;
      if (!profile || (!profile.name && !profile.id)) continue;
      const userId = String(profile.id || `SYNC_${workspaceId}_${clientId}`);
      const displayName = String(profile.name || userId).slice(0, 40);
      const colorHex = typeof profile.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(profile.color)
        ? profile.color : '#7C5CFF';
      const sessionId = `YWS_${clientId}`;

      try {
        if (services.secureAuth) {
          if (!workspaceService.isMember(workspaceId, userId)) continue;
        } else {
          workspaceService.joinWorkspace({ workspaceId, userId, displayName, role: 'editor' });
          workspaceService.upsertUser({ userId, displayName, role: 'editor', colorHex });
        }
        if (!clientActors.has(clientId)) {
          presenceService.join(workspaceId, { userId, sessionId });
        }
        clientActors.set(clientId, { userId, sessionId });

        if (state.cursor && Number.isFinite(Number(state.cursor.x)) && Number.isFinite(Number(state.cursor.y))) {
          presenceService.updateCursor(workspaceId, userId, {
            cursorX: Number(state.cursor.x),
            cursorY: Number(state.cursor.y),
            sessionId
          });
        }
        if (state.selected !== undefined) {
          presenceService.selectObject(workspaceId, userId, state.selected || null, sessionId);
        }
      } catch (err) {
        console.error('[syncspace-ws] awareness/presence update failed:', err.message);
      }
    }

    for (const clientId of removed) {
      const actor = clientActors.get(clientId);
      if (!actor) continue;
      presenceService.leave(workspaceId, actor.userId, actor.sessionId);
      clientActors.delete(clientId);
    }
  });
}

/**
 * Adds the standard y-websocket room protocol used by SyncSpace's existing
 * WebsocketProvider. The original JSON protocol remains available at `/ws`.
 * Room names are mapped to backend workspaces (SYNC_<ROOM>) and share the
 * same WSSharedDoc instance used by YjsWorkspaceManager and SQLite persistence.
 */
export function attachSyncSpaceWebSocketCompatibility(httpServer, services) {
  const { workspaceService, yjsManager, syncScheduler } = services;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 10 * 1024 * 1024 });

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }

    // `/ws` belongs to the backend's existing JSON WebSocket API.
    if (pathname === '/ws') return;
    const match = pathname.match(/^\/([A-Za-z0-9_-]{3,40})\/?$/);
    if (!match || !SAFE_ROOM.test(match[1])) return;

    const roomId = match[1];
    const workspaceId = roomToWorkspaceId(roomId);

    if (!originAllowed(req)) {
      rejectUpgrade(socket, 403, 'WebSocket origin is not allowed');
      return;
    }

    let authenticatedActor = null;
    let memberRole = null;
    if (services.secureAuth) {
      authenticatedActor = services.authService.authenticateWebSocketRequest(req);
      if (!authenticatedActor) {
        rejectUpgrade(socket, 401, 'Sign in is required');
        return;
      }
      memberRole = services.authService.memberRole(workspaceId, authenticatedActor.user_id);
      if (!memberRole) {
        rejectUpgrade(socket, 403, 'You are not a member of this workspace');
        return;
      }
      if (!workspaceService.getWorkspace(workspaceId)) {
        rejectUpgrade(socket, 403, 'Workspace does not exist');
        return;
      }
    }

    if (!services.secureAuth) {
      try {
        ensureRoomWorkspace(workspaceId, roomId, workspaceService, yjsManager);
      } catch (err) {
        socket.destroy();
        console.error('[syncspace-ws] room bootstrap failed:', err.message);
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      try {
        const doc = yjsManager.getDoc(workspaceId);
        bindAwarenessToPresence(doc, workspaceId, services);
        if (authenticatedActor) {
          installAuthenticatedInputGate(ws, req, workspaceId, authenticatedActor, memberRole, services);
          if (!doc.__collabspaceAuditListener) {
            doc.__collabspaceAuditListener = true;
            doc.on('update', (_update, origin) => {
              if (origin?.authenticatedUserId) {
                try {
                  services.authService.recordAudit({ workspaceId, userId: origin.authenticatedUserId, action: 'document.update_batch', resourceType: 'workspace', resourceId: workspaceId });
                } catch (err) {
                  console.error('[syncspace-ws] audit append failed:', err.message);
                }
              }
            });
          }
        }
        // Cursor/awareness frames are coalesced adaptively; binary Yjs document sync remains immediate.
        installAdaptiveAwarenessSend(ws, workspaceId, doc, syncScheduler);
        // setupWSConnection uses y-websocket's binary sync + awareness protocol.
        // getDoc() above has already registered this exact shared document.
        setupWSConnection(ws, req, { docName: workspaceId, gc: true });
      } catch (err) {
        console.error('[syncspace-ws] connection setup failed:', err.message);
        ws.close(1011, 'Collaboration setup failed');
      }
    });
  });

  return wss;
}
