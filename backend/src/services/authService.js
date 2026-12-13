import { promisify } from 'node:util';
import { randomBytes, scrypt as scryptCallback, createHash, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../utils/validation.js';
import { newId } from '../utils/ids.js';
import { nowIso } from '../utils/clock.js';

const scrypt = promisify(scryptCallback);
const SESSION_COOKIE = 'collabspace_session';
const SESSION_DAYS = 7;

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function parseCookies(header = '') {
  const output = {};
  for (const bit of String(header).split(';')) {
    const index = bit.indexOf('=');
    if (index < 0) continue;
    const key = bit.slice(0, index).trim();
    try { output[key] = decodeURIComponent(bit.slice(index + 1).trim()); } catch { /* ignore malformed cookie */ }
  }
  return output;
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$32768$8$1$${salt.toString('base64url')}$${Buffer.from(derived).toString('base64url')}`;
}

async function verifyPassword(password, encoded) {
  const [scheme, n, r, p, saltText, hashText] = String(encoded || '').split('$');
  if (scheme !== 'scrypt' || Number(n) !== 32768 || Number(r) !== 8 || Number(p) !== 1 || !saltText || !hashText) return false;
  const salt = Buffer.from(saltText, 'base64url');
  const expected = Buffer.from(hashText, 'base64url');
  const actual = Buffer.from(await scrypt(password, salt, expected.length, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export class AuthService {
  constructor(db, workspaceService, { secureCookies = process.env.COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production' } = {}) {
    this.db = db;
    this.workspaceService = workspaceService;
    this.secureCookies = secureCookies;
    this.loginAttempts = new Map();
  }

  cookieHeader(token, maxAgeSeconds = SESSION_DAYS * 24 * 60 * 60) {
    const parts = [`${SESSION_COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
    if (this.secureCookies) parts.push('Secure');
    return parts.join('; ');
  }

  clearCookieHeader() {
    return this.cookieHeader('', 0);
  }

  _accountCount() {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM auth_accounts WHERE account_status = ?').get('active').count);
  }

  _validatePassword(password) {
    if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
      throw new HttpError(400, 'Password must be between 12 and 256 characters.', 'VALIDATION_ERROR');
    }
  }

  _validateEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (normalized.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
      throw new HttpError(400, 'Enter a valid email address.', 'VALIDATION_ERROR');
    }
    return normalized;
  }

  _findInvite(inviteToken) {
    if (!inviteToken || typeof inviteToken !== 'string' || inviteToken.length > 256) return null;
    return this.db.prepare(`
      SELECT i.*, w.workspace_name
      FROM secure_workspace_invites i
      JOIN workspaces w ON w.workspace_id = i.workspace_id
      WHERE i.token_hash = ?
    `).get(digest(inviteToken));
  }

  _assertInviteUsable(invite) {
    if (!invite || invite.revoked_at_utc || invite.used_at_utc || new Date(invite.expires_at_utc).getTime() <= Date.now()) {
      throw new HttpError(403, 'This invitation is invalid, expired, revoked, or already used.', 'INVITE_UNAVAILABLE');
    }
  }

  async register({ email, displayName, password, inviteToken = null }) {
    const normalizedEmail = this._validateEmail(email);
    this._validatePassword(password);
    const name = String(displayName || '').trim().slice(0, 40);
    if (!name) throw new HttpError(400, 'Display name is required.', 'VALIDATION_ERROR');
    if (this.db.prepare('SELECT 1 FROM auth_accounts WHERE email_normalized = ?').get(normalizedEmail)) {
      throw new HttpError(409, 'An account with this email already exists.', 'ACCOUNT_EXISTS');
    }

    const isFirstAccount = this._accountCount() === 0;
    let invite = null;
    if (inviteToken) {
      invite = this._findInvite(inviteToken);
      this._assertInviteUsable(invite);
    } else if (!isFirstAccount) {
      throw new HttpError(403, 'New accounts require a valid workspace invitation.', 'INVITE_REQUIRED');
    }

    const passwordHash = await hashPassword(password);
    const userId = newId('USR');
    const createdAt = nowIso();
    const token = randomBytes(32).toString('base64url');
    const sessionId = newId('SES');
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const insertAccount = this.db.prepare(`INSERT INTO auth_accounts (user_id,email_normalized,password_hash,account_status,created_at_utc) VALUES (?,?,?,'active',?)`);
    const insertSession = this.db.prepare(`INSERT INTO auth_sessions (session_id,user_id,token_hash,created_at_utc,expires_at_utc) VALUES (?,?,?,?,?)`);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!invite && this._accountCount() !== 0) {
        throw new HttpError(403, 'New accounts require a valid workspace invitation.', 'INVITE_REQUIRED');
      }
      this.workspaceService.upsertUser({ userId, displayName: name, role: 'editor', colorHex: '#7C5CFF', avatarUrl: '' });
      insertAccount.run(userId, normalizedEmail, passwordHash, createdAt);
      insertSession.run(sessionId, userId, digest(token), createdAt, expiresAt);
      let joinedWorkspaceId = null;
      if (invite) {
        const stillUsable = this._findInvite(inviteToken);
        this._assertInviteUsable(stillUsable);
        const claim = this.db.prepare(`UPDATE secure_workspace_invites SET used_at_utc = ?, used_by_user_id = ? WHERE invite_id = ? AND used_at_utc IS NULL AND revoked_at_utc IS NULL AND expires_at_utc > ?`).run(createdAt, userId, invite.invite_id, createdAt);
        if (claim.changes !== 1) throw new HttpError(409, 'This invitation was just used by someone else.', 'INVITE_ALREADY_USED');
        this.db.prepare(`INSERT INTO workspace_members (workspace_id,user_id,member_role,joined_at_utc,member_status) VALUES (?,?,?,?, 'active')`).run(invite.workspace_id, userId, invite.role, createdAt);
        joinedWorkspaceId = invite.workspace_id;
        this.recordAudit({ workspaceId: invite.workspace_id, userId, action: 'member.invite_accepted', resourceType: 'workspace', resourceId: invite.workspace_id });
      }
      this.db.exec('COMMIT');
      return { token, sessionId, expiresAt, user: this.getUser(userId), joinedWorkspaceId, isBootstrapAccount: isFirstAccount };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  _loginKey(ip, email) { return `${ip || 'unknown'}:${email}`; }

  _assertLoginRateLimit(ip, email) {
    const key = this._loginKey(ip, email);
    const windowMs = 15 * 60 * 1000;
    const now = Date.now();
    const prior = this.loginAttempts.get(key) || { startedAt: now, count: 0 };
    if (now - prior.startedAt > windowMs) {
      prior.startedAt = now;
      prior.count = 0;
    }
    if (prior.count >= 8) throw new HttpError(429, 'Too many sign-in attempts. Please try again later.', 'RATE_LIMITED');
    prior.count += 1;
    this.loginAttempts.set(key, prior);
  }

  async login({ email, password, ip = null }) {
    const normalizedEmail = this._validateEmail(email);
    this._assertLoginRateLimit(ip, normalizedEmail);
    const row = this.db.prepare(`
      SELECT a.user_id,a.password_hash,a.account_status,u.display_name
      FROM auth_accounts a JOIN users u ON u.user_id = a.user_id
      WHERE a.email_normalized = ?
    `).get(normalizedEmail);
    const valid = row && row.account_status === 'active' && await verifyPassword(String(password || ''), row.password_hash);
    if (!valid) throw new HttpError(401, 'Email or password is incorrect.', 'INVALID_CREDENTIALS');
    this.loginAttempts.delete(this._loginKey(ip, normalizedEmail));

    const token = randomBytes(32).toString('base64url');
    const sessionId = newId('SES');
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    this.db.prepare(`INSERT INTO auth_sessions (session_id,user_id,token_hash,created_at_utc,expires_at_utc) VALUES (?,?,?,?,?)`).run(sessionId, row.user_id, digest(token), createdAt, expiresAt);
    return { token, sessionId, expiresAt, user: this.getUser(row.user_id) };
  }

  getUser(userId) {
    return this.db.prepare(`
      SELECT u.user_id,u.display_name,a.email_normalized AS email
      FROM users u JOIN auth_accounts a ON a.user_id = u.user_id
      WHERE u.user_id = ? AND a.account_status = 'active'
    `).get(userId) || null;
  }

  authenticateRequest(req) {
    const token = parseCookies(req.headers.cookie || '')[SESSION_COOKIE];
    if (!token) return null;
    const row = this.db.prepare(`
      SELECT s.session_id,s.user_id,s.expires_at_utc,u.display_name,a.email_normalized AS email,a.account_status
      FROM auth_sessions s
      JOIN users u ON u.user_id = s.user_id
      JOIN auth_accounts a ON a.user_id = s.user_id
      WHERE s.token_hash = ? AND s.revoked_at_utc IS NULL
    `).get(digest(token));
    if (!row || row.account_status !== 'active' || new Date(row.expires_at_utc).getTime() <= Date.now()) return null;
    return { user_id: row.user_id, display_name: row.display_name, email: row.email, session_id: row.session_id, expires_at_utc: row.expires_at_utc };
  }

  authenticateWebSocketRequest(req) {
    return this.authenticateRequest(req);
  }

  logout(req) {
    const token = parseCookies(req.headers.cookie || '')[SESSION_COOKIE];
    if (token) this.db.prepare(`UPDATE auth_sessions SET revoked_at_utc = ? WHERE token_hash = ? AND revoked_at_utc IS NULL`).run(nowIso(), digest(token));
  }

  listWorkspaces(userId) {
    return this.db.prepare(`
      SELECT w.workspace_id,w.workspace_name,w.purpose,w.created_at_utc,m.member_role,m.member_status,
        (SELECT COUNT(*) FROM workspace_members allm WHERE allm.workspace_id=w.workspace_id AND allm.member_status='active') AS member_count
      FROM workspace_members m JOIN workspaces w ON w.workspace_id=m.workspace_id
      WHERE m.user_id=? AND m.member_status='active' ORDER BY w.created_at_utc DESC
    `).all(userId);
  }

  memberRole(workspaceId, userId) {
    return this.db.prepare(`SELECT member_role FROM workspace_members WHERE workspace_id=? AND user_id=? AND member_status='active'`).get(workspaceId, userId)?.member_role || null;
  }

  createInvite(workspaceId, creatorUserId, role = 'editor', expiresInHours = 24) {
    const creatorRole = this.memberRole(workspaceId, creatorUserId);
    if (creatorRole !== 'owner') throw new HttpError(403, 'Only a workspace Owner can create invitations.', 'FORBIDDEN');
    if (!['editor', 'viewer'].includes(role)) throw new HttpError(400, 'Invitations may grant Editor or Viewer access.', 'VALIDATION_ERROR');
    const hours = Number(expiresInHours);
    if (!Number.isFinite(hours) || hours < 1 || hours > 168) throw new HttpError(400, 'Invitation expiry must be between 1 and 168 hours.', 'VALIDATION_ERROR');
    const token = randomBytes(32).toString('base64url');
    const inviteId = newId('INV');
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
    this.db.prepare(`INSERT INTO secure_workspace_invites (invite_id,workspace_id,token_hash,role,created_by_user_id,created_at_utc,expires_at_utc) VALUES (?,?,?,?,?,?,?)`)
      .run(inviteId, workspaceId, digest(token), role, creatorUserId, createdAt, expiresAt);
    this.recordAudit({ workspaceId, userId: creatorUserId, action: 'invite.created', resourceType: 'invite', resourceId: inviteId, detail: { role, expiresAt } });
    return { invite_id: inviteId, token, role, expires_at_utc: expiresAt };
  }

  lookupInvite(token) {
    const invite = this._findInvite(token);
    if (!invite) throw new HttpError(404, 'Invitation not found.', 'NOT_FOUND');
    this._assertInviteUsable(invite);
    return { workspace_id: invite.workspace_id, workspace_name: invite.workspace_name, role: invite.role, expires_at_utc: invite.expires_at_utc };
  }

  acceptInvite(userId, token) {
    const invite = this._findInvite(token);
    this._assertInviteUsable(invite);
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const claim = this.db.prepare(`UPDATE secure_workspace_invites SET used_at_utc=?,used_by_user_id=? WHERE invite_id=? AND used_at_utc IS NULL AND revoked_at_utc IS NULL AND expires_at_utc > ?`).run(now, userId, invite.invite_id, now);
      if (claim.changes !== 1) throw new HttpError(409, 'This invitation has already been used.', 'INVITE_ALREADY_USED');
      this.db.prepare(`INSERT INTO workspace_members(workspace_id,user_id,member_role,joined_at_utc,member_status) VALUES (?,?,?,?, 'active') ON CONFLICT(workspace_id,user_id) DO UPDATE SET member_role=excluded.member_role,member_status='active'`).run(invite.workspace_id,userId,invite.role,now);
      this.recordAudit({ workspaceId: invite.workspace_id, userId, action: 'member.invite_accepted', resourceType: 'workspace', resourceId: invite.workspace_id });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { workspace_id: invite.workspace_id, role: invite.role };
  }

  revokeInvite(workspaceId, inviteId, actorUserId) {
    if (this.memberRole(workspaceId, actorUserId) !== 'owner') throw new HttpError(403, 'Only a workspace Owner can revoke invitations.', 'FORBIDDEN');
    const result = this.db.prepare(`UPDATE secure_workspace_invites SET revoked_at_utc=? WHERE invite_id=? AND workspace_id=? AND used_at_utc IS NULL AND revoked_at_utc IS NULL`).run(nowIso(), inviteId, workspaceId);
    if (!result.changes) throw new HttpError(404, 'Pending invitation not found.', 'NOT_FOUND');
    this.recordAudit({ workspaceId, userId: actorUserId, action: 'invite.revoked', resourceType: 'invite', resourceId: inviteId });
    return { revoked: true };
  }

  setMemberRole(workspaceId, targetUserId, role, actorUserId) {
    if (!['owner', 'editor', 'viewer'].includes(role)) throw new HttpError(400, 'Invalid workspace role.', 'VALIDATION_ERROR');
    if (targetUserId === actorUserId && role !== 'owner') throw new HttpError(400, 'Owners cannot demote themselves.', 'VALIDATION_ERROR');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.memberRole(workspaceId, actorUserId) !== 'owner') throw new HttpError(403, 'Only a workspace Owner can change member roles.', 'FORBIDDEN');
      const current = this.memberRole(workspaceId, targetUserId);
      if (!current) throw new HttpError(404, 'Workspace member not found.', 'NOT_FOUND');
      if (current === 'owner' && role !== 'owner') {
        const owners = this.db.prepare(`SELECT COUNT(*) AS count FROM workspace_members WHERE workspace_id=? AND member_role='owner' AND member_status='active'`).get(workspaceId).count;
        if (owners <= 1) throw new HttpError(400, 'A workspace must retain at least one Owner.', 'LAST_OWNER');
      }
      this.db.prepare(`UPDATE workspace_members SET member_role=? WHERE workspace_id=? AND user_id=? AND member_status='active'`).run(role, workspaceId, targetUserId);
      this.recordAudit({ workspaceId, userId: actorUserId, action: 'member.role_changed', resourceType: 'member', resourceId: targetUserId, detail: { role } });
      this.db.exec('COMMIT');
      return { user_id: targetUserId, role };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  removeMember(workspaceId, targetUserId, actorUserId) {
    if (targetUserId === actorUserId) throw new HttpError(400, 'Owners cannot remove themselves.', 'VALIDATION_ERROR');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.memberRole(workspaceId, actorUserId) !== 'owner') throw new HttpError(403, 'Only a workspace Owner can remove members.', 'FORBIDDEN');
      const role = this.memberRole(workspaceId, targetUserId);
      if (!role) throw new HttpError(404, 'Workspace member not found.', 'NOT_FOUND');
      if (role === 'owner') {
        const owners = this.db.prepare(`SELECT COUNT(*) AS count FROM workspace_members WHERE workspace_id=? AND member_role='owner' AND member_status='active'`).get(workspaceId).count;
        if (owners <= 1) throw new HttpError(400, 'A workspace must retain at least one Owner.', 'LAST_OWNER');
      }
      this.db.prepare(`UPDATE workspace_members SET member_status='removed' WHERE workspace_id=? AND user_id=?`).run(workspaceId, targetUserId);
      this.recordAudit({ workspaceId, userId: actorUserId, action: 'member.removed', resourceType: 'member', resourceId: targetUserId });
      this.db.exec('COMMIT');
      return { removed: true };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recordAudit({ workspaceId, userId = null, action, resourceType = 'workspace', resourceId = null, detail = {} }) {
    this.db.prepare(`INSERT INTO audit_events(event_id,workspace_id,actor_user_id,action,resource_type,resource_id,detail_json,created_at_utc) VALUES (?,?,?,?,?,?,?,?)`)
      .run(newId('AUD'), workspaceId, userId, action, resourceType, resourceId, JSON.stringify(detail || {}), nowIso());
  }

  listAudit(workspaceId, limit = 50, offset = 0) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    return this.db.prepare(`
      SELECT a.event_id,a.workspace_id,a.actor_user_id,u.display_name AS actor_display_name,a.action,a.resource_type,a.resource_id,a.detail_json,a.created_at_utc
      FROM audit_events a LEFT JOIN users u ON u.user_id=a.actor_user_id
      WHERE a.workspace_id=? ORDER BY a.created_at_utc DESC LIMIT ? OFFSET ?
    `).all(workspaceId, safeLimit, safeOffset);
  }
}

export const AUTH_COOKIE_NAME = SESSION_COOKIE;
export const PASSWORD_HASH_SCHEME = 'scrypt';
