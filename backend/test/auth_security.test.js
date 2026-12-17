import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { createStudioApp } from '../src/app.js';
import os from 'node:os';
import path from 'node:path';

async function startSecureApp() {
  const studio = createStudioApp({ dbPath: ':memory:', seed: false, fileVault: { dataDir: path.join(os.tmpdir(), `collabspace-test-${Date.now()}-${Math.random().toString(16).slice(2)}`) } });
  await new Promise((resolve) => studio.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${studio.server.address().port}`;
  return { ...studio, baseUrl };
}

async function request(baseUrl, path, { method = 'GET', body, cookie, headers = {} } = {}) {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { response, data };
}

async function register(baseUrl, email, displayName, inviteToken = undefined) {
  const { response, data } = await request(baseUrl, '/auth/register', {
    method: 'POST',
    body: { email, displayName, password: 'Test-Passphrase-9472!', inviteToken }
  });
  return { response, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

function openSocket(baseUrl, room, cookie, origin = undefined) {
  return new Promise((resolve, reject) => {
    const wsUrl = baseUrl.replace(/^http/, 'ws') + `/${encodeURIComponent(room)}`;
    const headers = { ...(cookie ? { Cookie: cookie } : {}), ...(origin ? { Origin: origin } : {}) };
    const ws = new WebSocket(wsUrl, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, response) => reject(new Error(`Unexpected WebSocket response ${response.statusCode}`)));
    ws.once('error', reject);
  });
}

function openJsonSocket(baseUrl, workspaceId, cookie, origin = undefined) {
  return new Promise((resolve, reject) => {
    const wsUrl = baseUrl.replace(/^http/, 'ws') + `/ws?workspaceId=${encodeURIComponent(workspaceId)}`;
    const headers = { ...(cookie ? { Cookie: cookie } : {}), ...(origin ? { Origin: origin } : {}) };
    const ws = new WebSocket(wsUrl, { headers });
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString('utf8'))));
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('unexpected-response', (_req, response) => reject(new Error(`Unexpected WebSocket response ${response.statusCode}`)));
    ws.once('error', reject);
  });
}

async function waitForMessage(messages, predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const match = messages.find(predicate);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for the expected WebSocket message.');
}

test('secure auth, role enforcement, trusted actor attribution, file encryption, and Yjs room access', async (t) => {
  const app = await startSecureApp();
  t.after(() => app.close());

  const unauthenticated = await request(app.baseUrl, '/workspaces');
  assert.equal(unauthenticated.response.status, 401);

  const owner = await register(app.baseUrl, 'owner@example.test', 'Keerthi Shri');
  assert.equal(owner.response.status, 201);
  assert.equal(owner.data.bootstrapAccount, true);
  assert.ok(owner.cookie);

  const noInviteRegistration = await request(app.baseUrl, '/auth/register', {
    method: 'POST', body: { email: 'no-invite@example.test', displayName: 'No Invite', password: 'Test-Passphrase-9472!' }
  });
  assert.equal(noInviteRegistration.response.status, 403);
  const login = await request(app.baseUrl, '/auth/login', {
    method: 'POST', body: { email: 'owner@example.test', password: 'Test-Passphrase-9472!' }
  });
  assert.equal(login.response.status, 200);
  const loginCookie = login.response.headers.get('set-cookie')?.split(';')[0];
  assert.equal((await request(app.baseUrl, '/auth/me', { cookie: loginCookie })).response.status, 200);
  await request(app.baseUrl, '/auth/logout', { method: 'POST', cookie: loginCookie });
  assert.equal((await request(app.baseUrl, '/auth/me', { cookie: loginCookie })).response.status, 401);

  const created = await request(app.baseUrl, '/workspaces', {
    method: 'POST', cookie: owner.cookie,
    body: { workspaceName: 'Private Team', ownerUserId: 'SPOOFED', purpose: 'Confidential planning' }
  });
  assert.equal(created.response.status, 201);
  const workspaceId = created.data.workspace.workspace_id;
  assert.notEqual(workspaceId, 'SPOOFED');
  const room = workspaceId.replace(/^SYNC_/, '');
  const ownerWorkspaceDetails = await request(app.baseUrl, `/workspaces/${workspaceId}`, { cookie: owner.cookie });
  assert.equal(ownerWorkspaceDetails.data.workspace.member_role, 'owner');

  const secondWorkspaceResponse = await request(app.baseUrl, '/workspaces', {
    method: 'POST', cookie: owner.cookie, body: { workspaceName: 'Separate Workspace' }
  });
  const secondWorkspaceId = secondWorkspaceResponse.data.workspace.workspace_id;
  const secondInviteResponse = await request(app.baseUrl, `/workspaces/${secondWorkspaceId}/invites`, {
    method: 'POST', cookie: owner.cookie, body: { role: 'editor', expiresInHours: 24 }
  });
  const secondInviteToken = new URL(secondInviteResponse.data.invite.share_url).searchParams.get('invite');
  const outsider = await register(app.baseUrl, 'outsider@example.test', 'Outsider', secondInviteToken);
  assert.equal(outsider.response.status, 201);

  const revokedInviteResponse = await request(app.baseUrl, `/workspaces/${workspaceId}/invites`, {
    method: 'POST', cookie: owner.cookie, body: { role: 'viewer', expiresInHours: 24 }
  });
  const revokedInvite = revokedInviteResponse.data.invite;
  const revokedToken = new URL(revokedInvite.share_url).searchParams.get('invite');
  const revokeResult = await request(app.baseUrl, `/workspaces/${workspaceId}/invites/${revokedInvite.invite_id}/revoke`, { method: 'POST', cookie: owner.cookie });
  assert.equal(revokeResult.response.status, 200);
  assert.equal((await request(app.baseUrl, `/auth/invites/${revokedToken}`)).response.status, 403);

  const expiredInviteResponse = await request(app.baseUrl, `/workspaces/${workspaceId}/invites`, {
    method: 'POST', cookie: owner.cookie, body: { role: 'viewer', expiresInHours: 24 }
  });
  const expiredToken = new URL(expiredInviteResponse.data.invite.share_url).searchParams.get('invite');
  app.services.db.prepare('UPDATE secure_workspace_invites SET expires_at_utc=? WHERE invite_id=?')
    .run(new Date(Date.now() - 1000).toISOString(), expiredInviteResponse.data.invite.invite_id);
  assert.equal((await request(app.baseUrl, `/auth/invites/${expiredToken}`)).response.status, 403);

  const createdInvite = await request(app.baseUrl, `/workspaces/${workspaceId}/invites`, {
    method: 'POST', cookie: owner.cookie, body: { role: 'viewer', expiresInHours: 24 }
  });
  assert.equal(createdInvite.response.status, 201);
  const shareUrl = new URL(createdInvite.data.invite.share_url);
  const inviteToken = shareUrl.searchParams.get('invite');
  assert.ok(inviteToken);
  const viewer = await register(app.baseUrl, 'viewer@example.test', 'Viewer Person', inviteToken);
  assert.equal(viewer.response.status, 201);
  assert.equal(viewer.data.joinedWorkspaceId, workspaceId);
  const viewerWorkspaceDetails = await request(app.baseUrl, `/workspaces/${workspaceId}`, { cookie: viewer.cookie });
  assert.equal(viewerWorkspaceDetails.data.workspace.member_role, 'viewer');

  const editorInviteResponse = await request(app.baseUrl, `/workspaces/${workspaceId}/invites`, {
    method: 'POST', cookie: owner.cookie, body: { role: 'editor', expiresInHours: 24 }
  });
  const editorInviteToken = new URL(editorInviteResponse.data.invite.share_url).searchParams.get('invite');
  const editor = await register(app.baseUrl, 'editor@example.test', 'Editor Person', editorInviteToken);
  assert.equal(editor.response.status, 201);
  const nonOwnerInvite = await request(app.baseUrl, `/workspaces/${workspaceId}/invites`, {
    method: 'POST', cookie: editor.cookie, body: { role: 'viewer', expiresInHours: 24 }
  });
  assert.equal(nonOwnerInvite.response.status, 403);
  const promote = await request(app.baseUrl, `/workspaces/${workspaceId}/members/${editor.data.user.user_id}`, {
    method: 'PATCH', cookie: owner.cookie, body: { role: 'owner' }
  });
  assert.equal(promote.response.status, 200);
  const demote = await request(app.baseUrl, `/workspaces/${workspaceId}/members/${editor.data.user.user_id}`, {
    method: 'PATCH', cookie: owner.cookie, body: { role: 'editor' }
  });
  assert.equal(demote.response.status, 200);

  const replay = await request(app.baseUrl, '/auth/invites/accept', {
    method: 'POST', cookie: owner.cookie, body: { inviteToken }
  });
  assert.equal(replay.response.status, 403);

  const deniedWorkspace = await request(app.baseUrl, `/workspaces/${workspaceId}`, { cookie: outsider.cookie });
  assert.equal(deniedWorkspace.response.status, 403);

  const attemptedWrite = await request(app.baseUrl, `/workspaces/${workspaceId}/operations`, {
    method: 'POST', cookie: viewer.cookie,
    body: { userId: owner.data.user?.user_id || 'spoofed-owner', operation: 'CREATE_OBJECT', objectId: 'OBJ-1', objectType: 'sticky_note', patch: { x: 1, y: 2, text: 'viewer write' } }
  });
  assert.equal(attemptedWrite.response.status, 403);

  const ownerUserId = owner.data.user.user_id;
  const write = await request(app.baseUrl, `/workspaces/${workspaceId}/operations`, {
    method: 'POST', cookie: owner.cookie,
    body: { userId: viewer.data.user.user_id, operation: 'CREATE_OBJECT', objectId: 'OBJ-1', objectType: 'sticky_note', patch: { x: 1, y: 2, text: 'trusted actor' } }
  });
  assert.equal(write.response.status, 201);
  const timeline = await request(app.baseUrl, `/workspaces/${workspaceId}/history/timeline`, { cookie: owner.cookie });
  assert.ok(timeline.data.events.some((event) => event.user_id === ownerUserId));
  assert.ok(!timeline.data.events.some((event) => event.user_id === viewer.data.user.user_id));

  const editorSocket = await openJsonSocket(app.baseUrl, workspaceId, editor.cookie);
  await waitForMessage(editorSocket.messages, (message) => message.type === 'init');
  editorSocket.ws.send(JSON.stringify({
    type: 'canvas:op', userId: ownerUserId, operation: 'CREATE_OBJECT', objectId: 'OBJ-WS',
    objectType: 'sticky_note', patch: { x: 4, y: 5, text: 'websocket actor' }
  }));
  await waitForMessage(editorSocket.messages, (message) => message.type === 'canvas:ack');
  editorSocket.ws.close();
  const trustedWsEvent = app.services.db.prepare('SELECT user_id FROM canvas_events WHERE workspace_id=? AND object_id=? ORDER BY sequence_no DESC LIMIT 1').get(workspaceId, 'OBJ-WS');
  assert.equal(trustedWsEvent.user_id, editor.data.user.user_id);

  const cookieSocket = (cookie) => class CookieWebSocket extends WebSocket {
    constructor(address, protocols) { super(address, protocols, { headers: { Cookie: cookie } }); }
  };
  const yDoc = new Y.Doc();
  const provider = new WebsocketProvider(app.baseUrl.replace(/^http/, 'ws'), room, yDoc, {
    WebSocketPolyfill: cookieSocket(editor.cookie), disableBc: true
  });
  const ownerYDoc = new Y.Doc();
  const ownerProvider = new WebsocketProvider(app.baseUrl.replace(/^http/, 'ws'), room, ownerYDoc, {
    WebSocketPolyfill: cookieSocket(owner.cookie), disableBc: true
  });
  try {
    const waitForSync = (target) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Authenticated Yjs provider did not sync')), 4000);
      target.on('sync', (synced) => { if (synced) { clearTimeout(timer); resolve(); } });
    });
    await Promise.all([waitForSync(provider), waitForSync(ownerProvider)]);
    yDoc.transact(() => {
      const item = new Y.Map();
      item.set('type', 'note'); item.set('x', 80); item.set('y', 90); item.set('w', 170); item.set('h', 100);
      item.set('text', 'Yjs authenticated edit'); item.set('color', '#FDE68A');
      yDoc.getMap('items').set('SECURE-YJS-ITEM', item);
    });
    const deadline = Date.now() + 3000;
    let persistedActor = null;
    while (Date.now() < deadline) {
      persistedActor = app.services.db.prepare('SELECT created_by_user_id,last_edited_by_user_id FROM canvas_objects WHERE workspace_id=? AND object_id=?').get(workspaceId, 'SECURE-YJS-ITEM');
      if (persistedActor) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(persistedActor);
    assert.equal(persistedActor.created_by_user_id, editor.data.user.user_id);
    assert.equal(persistedActor.last_edited_by_user_id, editor.data.user.user_id);

    provider.awareness.setLocalStateField('user', { id: ownerUserId, name: 'Forged Owner', color: '#FF0000' });
    yDoc.getMap('sheetCells').set('A1', '=SUM(B1:B2)');
    yDoc.getMap('sheetCells').set('B1', '18');
    yDoc.getMap('sheetCells').set('B2', '24');
    const sheetDeadline = Date.now() + 3000;
    while (Date.now() < sheetDeadline && ownerYDoc.getMap('sheetCells').get('A1') !== '=SUM(B1:B2)') {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(ownerYDoc.getMap('sheetCells').get('A1'), '=SUM(B1:B2)');
    assert.equal(ownerYDoc.getMap('sheetCells').get('B1'), '18');

    const attributionDeadline = Date.now() + 3000;
    let cellAttribution = null;
    while (Date.now() < attributionDeadline) {
      cellAttribution = app.services.db.prepare('SELECT actor_user_id,edited_at_utc FROM sheet_cell_attributions WHERE workspace_id=? AND cell_key=?').get(workspaceId, 'A1');
      if (cellAttribution) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(cellAttribution?.actor_user_id, editor.data.user.user_id);
    const attributionResponse = await request(app.baseUrl, `/workspaces/${workspaceId}/sheets/cells/A1/attribution`, { cookie: owner.cookie });
    assert.equal(attributionResponse.response.status, 200);
    assert.deepEqual(attributionResponse.data.attribution, {
      cell_key: 'A1', actor_user_id: editor.data.user.user_id,
      actor_display_name: editor.data.user.display_name, edited_at_utc: cellAttribution.edited_at_utc
    });
    const allAttributions = await request(app.baseUrl, `/workspaces/${workspaceId}/sheets/attributions`, { cookie: owner.cookie });
    assert.equal(allAttributions.response.status, 200);
    assert.ok(allAttributions.data.attributions.some((entry) => entry.cell_key === 'A1' && entry.actor_user_id === editor.data.user.user_id));
    assert.equal(Object.hasOwn(allAttributions.data.attributions[0] || {}, 'cell_value'), false);
    const outsiderAttributions = await request(app.baseUrl, `/workspaces/${workspaceId}/sheets/attributions`, { cookie: outsider.cookie });
    assert.equal(outsiderAttributions.response.status, 403);
    const sheetAudit = app.services.db.prepare("SELECT actor_user_id,detail_json FROM audit_events WHERE workspace_id=? AND action='sheet.cells_edited'").all(workspaceId);
    const editorSheetAudit = sheetAudit.find((event) => event.actor_user_id === editor.data.user.user_id && JSON.parse(event.detail_json).cell_keys.includes('A1'));
    assert.ok(editorSheetAudit);
    assert.deepEqual(JSON.parse(editorSheetAudit.detail_json).cell_keys.sort(), ['A1', 'B1', 'B2']);

    yDoc.getMap('sheetCells').delete('A1');
    const clearedCellDeadline = Date.now() + 3000;
    while (Date.now() < clearedCellDeadline) {
      const remaining = app.services.db.prepare('SELECT 1 FROM sheet_cell_attributions WHERE workspace_id=? AND cell_key=?').get(workspaceId, 'A1');
      if (!remaining) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(app.services.db.prepare('SELECT 1 FROM sheet_cell_attributions WHERE workspace_id=? AND cell_key=?').get(workspaceId, 'A1'), undefined);

    const awarenessDeadline = Date.now() + 3000;
    let sanitizedProfile = null;
    while (Date.now() < awarenessDeadline) {
      const remoteProfiles = [...ownerProvider.awareness.getStates().entries()]
        .filter(([clientId]) => clientId !== ownerYDoc.clientID)
        .map(([, state]) => state?.user)
        .filter(Boolean);
      sanitizedProfile = remoteProfiles.find((profile) => profile.name === editor.data.user.display_name) || remoteProfiles[0] || null;
      if (sanitizedProfile) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(sanitizedProfile?.id, editor.data.user.user_id);
    assert.equal(sanitizedProfile?.name, editor.data.user.display_name);
  } finally {
    provider.destroy();
    yDoc.destroy();
    ownerProvider.destroy();
    ownerYDoc.destroy();
  }

  const restSheetDoc = new Y.Doc();
  restSheetDoc.getMap('sheetCells').set('D4', 'REST cell value');
  const restSheetUpdate = Buffer.from(Y.encodeStateAsUpdate(restSheetDoc)).toString('base64');
  restSheetDoc.destroy();
  const restSheetApply = await request(app.baseUrl, `/workspaces/${workspaceId}/yjs/sync`, {
    method: 'POST', cookie: editor.cookie,
    body: { userId: ownerUserId, updateB64: restSheetUpdate }
  });
  assert.equal(restSheetApply.response.status, 200);
  const restAttributionDeadline = Date.now() + 3000;
  let restAttribution = null;
  while (Date.now() < restAttributionDeadline) {
    restAttribution = app.services.db.prepare('SELECT actor_user_id FROM sheet_cell_attributions WHERE workspace_id=? AND cell_key=?').get(workspaceId, 'D4');
    if (restAttribution) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(restAttribution?.actor_user_id, editor.data.user.user_id);

  const viewerSocket = await openJsonSocket(app.baseUrl, workspaceId, viewer.cookie);
  await waitForMessage(viewerSocket.messages, (message) => message.type === 'init');
  viewerSocket.ws.send(JSON.stringify({ type: 'canvas:op', operation: 'DELETE', objectId: 'OBJ-1', userId: ownerUserId }));
  const viewerDenial = await waitForMessage(viewerSocket.messages, (message) => message.code === 'READ_ONLY');
  assert.equal(viewerDenial.code, 'READ_ONLY');
  const viewerYDoc = new Y.Doc();
  const viewerProvider = new WebsocketProvider(app.baseUrl.replace(/^http/, 'ws'), room, viewerYDoc, {
    WebSocketPolyfill: cookieSocket(viewer.cookie), disableBc: true
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Viewer Yjs provider did not sync')), 4000);
      viewerProvider.on('sync', (synced) => { if (synced) { clearTimeout(timer); resolve(); } });
    });
    viewerYDoc.getMap('sheetCells').set('C1', 'unauthorized');
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(app.services.yjsManager.getDoc(workspaceId).getMap('sheetCells').has('C1'), false);
    assert.equal(app.services.db.prepare('SELECT 1 FROM sheet_cell_attributions WHERE workspace_id=? AND cell_key=?').get(workspaceId, 'C1'), undefined);
  } finally {
    viewerProvider.destroy();
    viewerYDoc.destroy();
  }
  const rawUpload = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files`, {
    method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent('confidential.txt'), 'x-file-type': 'text/plain' }, body: Buffer.from('secret payload')
  });
  assert.equal(rawUpload.status, 201);
  const uploaded = await rawUpload.json();
  const fileId = uploaded.file.file_id;
  const versionId = uploaded.version.version_id;
  const fileList = await request(app.baseUrl, `/workspaces/${workspaceId}/files`, { cookie: editor.cookie });
  assert.equal(fileList.response.status, 200);
  const download = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files/${fileId}/versions/${versionId}`, { headers: { cookie: editor.cookie } });
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'secret payload');
  const downloadAudit = app.services.db.prepare("SELECT actor_user_id,resource_type,resource_id,detail_json FROM audit_events WHERE workspace_id=? AND action='file.downloaded' ORDER BY created_at_utc DESC LIMIT 1").get(workspaceId);
  assert.equal(downloadAudit.actor_user_id, editor.data.user.user_id);
  assert.equal(downloadAudit.resource_type, 'file');
  assert.equal(downloadAudit.resource_id, fileId);
  assert.equal(JSON.parse(downloadAudit.detail_json).version_id, versionId);
  const viewerDownload = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files/${fileId}/versions/${versionId}`, { headers: { cookie: viewer.cookie } });
  assert.equal(viewerDownload.status, 200);
  assert.equal(await viewerDownload.text(), 'secret payload');
  const viewerDownloadAudit = app.services.db.prepare("SELECT actor_user_id FROM audit_events WHERE workspace_id=? AND action='file.downloaded' ORDER BY created_at_utc DESC LIMIT 1").get(workspaceId);
  assert.equal(viewerDownloadAudit.actor_user_id, viewer.data.user.user_id);
  const editedFile = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files/${fileId}`, {
    method: 'PUT', headers: { cookie: editor.cookie, 'content-type': 'application/octet-stream' }, body: Buffer.from('edited in text editor')
  });
  assert.equal(editedFile.status, 201);
  const editedVersion = await editedFile.json();
  const editedDownload = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files/${fileId}/versions/${editedVersion.version.version_id}`, { headers: { cookie: owner.cookie } });
  assert.equal(await editedDownload.text(), 'edited in text editor');
  const staleEdit = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files/${fileId}`, {
    method: 'PUT', headers: { cookie: editor.cookie, 'content-type': 'application/octet-stream', 'if-match': versionId }, body: Buffer.from('stale offline edit')
  });
  assert.equal(staleEdit.status, 409);
  assert.equal((await staleEdit.json()).code, 'FILE_VERSION_CONFLICT');
  const viewerEdit = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files/${fileId}`, {
    method: 'PUT', headers: { cookie: viewer.cookie, 'content-type': 'application/octet-stream' }, body: Buffer.from('unauthorized edit')
  });
  assert.equal(viewerEdit.status, 403);
  const viewerUpload = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files`, {
    method: 'POST', headers: { cookie: viewer.cookie, 'content-type': 'application/octet-stream', 'x-file-name': 'viewer.txt' }, body: Buffer.from('viewer upload')
  });
  assert.equal(viewerUpload.status, 403);
  const viewerDelete = await request(app.baseUrl, `/workspaces/${workspaceId}/files/${fileId}`, { method: 'DELETE', cookie: viewer.cookie });
  assert.equal(viewerDelete.response.status, 403);
  const viewerRestore = await request(app.baseUrl, `/workspaces/${workspaceId}/files/${fileId}/restore`, {
    method: 'POST', cookie: viewer.cookie, body: { versionId }
  });
  assert.equal(viewerRestore.response.status, 403);
  const unauthorizedDownload = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files/${fileId}/versions/${versionId}`);
  assert.equal(unauthorizedDownload.status, 401);

  const versionTwo = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files`, {
    method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent('confidential.txt'), 'x-file-type': 'text/plain' }, body: Buffer.from('revised payload')
  });
  assert.equal(versionTwo.status, 201);
  const versionsResponse = await request(app.baseUrl, `/workspaces/${workspaceId}/files/${fileId}/versions`, { cookie: owner.cookie });
  assert.equal(versionsResponse.data.versions.length, 3);

  const restore = await request(app.baseUrl, `/workspaces/${workspaceId}/files/${fileId}/restore`, {
    method: 'POST', cookie: owner.cookie, body: { versionId }
  });
  assert.equal(restore.response.status, 200);
  const restoredDownload = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files/${fileId}/versions/${restore.data.version.version_id}`, { headers: { cookie: owner.cookie } });
  assert.equal(await restoredDownload.text(), 'secret payload');

  const tooLarge = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files`, {
    method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/octet-stream', 'x-file-name': 'too-large.bin' }, body: Buffer.alloc(10 * 1024 * 1024 + 1)
  });
  assert.equal(tooLarge.status, 413);

  const stored = app.services.db.prepare('SELECT storage_key FROM vault_file_versions WHERE version_id=?').get(versionId);
  const fs = await import('node:fs');
  const storagePath = app.services.fileVaultService._getStoragePath(stored.storage_key);
  const ciphertext = fs.readFileSync(storagePath);
  assert.equal(ciphertext.includes(Buffer.from('secret payload')), false);
  ciphertext[ciphertext.length - 1] ^= 1;
  fs.writeFileSync(storagePath, ciphertext);
  const downloadsBeforeIntegrityFailure = app.services.db.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE workspace_id=? AND action='file.downloaded'").get(workspaceId).count;
  const tampered = await fetch(`${app.baseUrl}/api/workspaces/${workspaceId}/files/${fileId}/versions/${versionId}`, { headers: { cookie: owner.cookie } });
  assert.equal(tampered.status, 500);
  assert.equal(app.services.db.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE workspace_id=? AND action='file.downloaded'").get(workspaceId).count, downloadsBeforeIntegrityFailure);

  const removedViewer = await request(app.baseUrl, `/workspaces/${workspaceId}/members/${viewer.data.user.user_id}`, { method: 'DELETE', cookie: owner.cookie });
  assert.equal(removedViewer.response.status, 200);
  viewerSocket.ws.send(JSON.stringify({ type: 'ping', clientTs: Date.now() }));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Revoked WebSocket session was not closed')), 2000);
    viewerSocket.ws.once('close', () => { clearTimeout(timer); resolve(); });
  });

  await assert.rejects(openSocket(app.baseUrl, room), /Unexpected WebSocket response 401/);
  await assert.rejects(openSocket(app.baseUrl, room, outsider.cookie), /Unexpected WebSocket response 403/);
  await assert.rejects(openSocket(app.baseUrl, room, owner.cookie, 'http://attacker.example'), /Unexpected WebSocket response 403/);
  await assert.rejects(openJsonSocket(app.baseUrl, workspaceId, owner.cookie, 'http://attacker.example'), /Unexpected WebSocket response 403/);
  const ownerSocket = await openSocket(app.baseUrl, room, owner.cookie);
  ownerSocket.close();
});
