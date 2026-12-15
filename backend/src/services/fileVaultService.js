import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { DATA_DIR } from '../config.js';
import { newId } from '../utils/ids.js';
import { nowIso } from '../utils/clock.js';
import { HttpError } from '../utils/validation.js';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALGORITHM = 'aes-256-gcm';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function sanitizeFilename(value) {
  const cleaned = String(value || 'file').normalize('NFC')
    .replace(/[\\/\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file';
  return cleaned;
}

function safeMime(value) {
  const candidate = String(value || 'application/octet-stream').slice(0, 120);
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(candidate) ? candidate : 'application/octet-stream';
}

export class FileVaultService {
  constructor(db, authService, { dataDir = DATA_DIR, masterKeyHex = process.env.COLLAB_FILE_ENCRYPTION_KEY || '' } = {}) {
    this.db = db;
    this.authService = authService;
    this.root = path.join(dataDir, 'vault');
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.masterKey = this._loadMasterKey(masterKeyHex, dataDir);
  }

  _loadMasterKey(envValue, dataDir) {
    if (envValue) {
      const key = Buffer.from(envValue, 'hex');
      if (key.length !== 32 || envValue.length !== 64) throw new Error('COLLAB_FILE_ENCRYPTION_KEY must be 64 hexadecimal characters (32 bytes).');
      return key;
    }
    if (process.env.NODE_ENV === 'production') {
      throw new Error('COLLAB_FILE_ENCRYPTION_KEY is required in production.');
    }
    // Local development convenience only. In production, keep this key in a secret manager,
    // separate from the encrypted file store, and back it up independently.
    const keyPath = path.join(dataDir, '.vault-development-key');
    try {
      const key = fs.readFileSync(keyPath);
      if (key.length === 32) return key;
      throw new Error('The local vault key file is invalid; restore a 32-byte key or set COLLAB_FILE_ENCRYPTION_KEY.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const key = randomBytes(32);
      try {
        fs.writeFileSync(keyPath, key, { mode: 0o600, flag: 'wx' });
        return key;
      } catch (writeError) {
        // Parallel test workers or two local server starts may race to create the
        // development key. The first writer wins; all others use that same key.
        if (writeError.code !== 'EEXIST') throw writeError;
        const existing = fs.readFileSync(keyPath);
        if (existing.length !== 32) throw new Error('The local vault key file is invalid; restore a 32-byte key or set COLLAB_FILE_ENCRYPTION_KEY.');
        return existing;
      }
    }
  }

  _encrypt(plaintext) {
    const dataKey = randomBytes(32);
    const nonce = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, dataKey, nonce);
    const ciphertextBody = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const wrappedNonce = randomBytes(12);
    const wrapper = createCipheriv(ALGORITHM, this.masterKey, wrappedNonce);
    const wrappedBody = Buffer.concat([wrapper.update(dataKey), wrapper.final()]);
    const wrappedTag = wrapper.getAuthTag();
    return {
      encrypted: Buffer.concat([nonce, tag, ciphertextBody]),
      wrappedKey: Buffer.concat([wrappedNonce, wrappedTag, wrappedBody])
    };
  }

  _decrypt(encrypted, wrappedKey) {
    if (encrypted.length < 28 || wrappedKey.length !== 60) throw new HttpError(500, 'Encrypted file data is incomplete.', 'FILE_INTEGRITY_ERROR');
    const wrapNonce = wrappedKey.subarray(0, 12);
    const wrapTag = wrappedKey.subarray(12, 28);
    const wrappedBody = wrappedKey.subarray(28);
    let dataKey;
    try {
      const wrapper = createDecipheriv(ALGORITHM, this.masterKey, wrapNonce);
      wrapper.setAuthTag(wrapTag);
      dataKey = Buffer.concat([wrapper.update(wrappedBody), wrapper.final()]);
      const nonce = encrypted.subarray(0, 12);
      const tag = encrypted.subarray(12, 28);
      const body = encrypted.subarray(28);
      const decipher = createDecipheriv(ALGORITHM, dataKey, nonce);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]);
    } catch {
      throw new HttpError(500, 'File could not be decrypted or failed its integrity check.', 'FILE_INTEGRITY_ERROR');
    } finally {
      if (dataKey) dataKey.fill(0);
    }
  }

  _getStoragePath(storageKey) {
    const resolved = path.resolve(this.root, storageKey);
    if (!resolved.startsWith(`${this.root}${path.sep}`)) throw new HttpError(500, 'Invalid vault storage reference.', 'FILE_INTEGRITY_ERROR');
    return resolved;
  }

  listFiles(workspaceId) {
    return this.db.prepare(`
      SELECT f.file_id,f.workspace_id,f.filename,f.mime_type,f.created_by_user_id,u.display_name AS created_by_name,
        f.created_at_utc,COALESCE(v.size_bytes,0) AS size_bytes,v.version_id AS current_version_id,
        (SELECT COUNT(*) FROM vault_file_versions allv WHERE allv.file_id=f.file_id) AS version_count
      FROM vault_files f
      LEFT JOIN users u ON u.user_id=f.created_by_user_id
      LEFT JOIN vault_file_versions v ON v.version_id=(SELECT version_id FROM vault_file_versions WHERE file_id=f.file_id ORDER BY version_no DESC LIMIT 1)
      WHERE f.workspace_id=? AND f.deleted_at_utc IS NULL
      ORDER BY f.created_at_utc DESC
    `).all(workspaceId);
  }

  listVersions(workspaceId, fileId) {
    const file = this.db.prepare('SELECT file_id FROM vault_files WHERE file_id=? AND workspace_id=? AND deleted_at_utc IS NULL').get(fileId, workspaceId);
    if (!file) throw new HttpError(404, 'File not found.', 'NOT_FOUND');
    return this.db.prepare(`
      SELECT v.version_id,v.version_no,v.size_bytes,v.created_by_user_id,u.display_name AS created_by_name,v.created_at_utc
      FROM vault_file_versions v JOIN users u ON u.user_id=v.created_by_user_id
      WHERE v.file_id=? ORDER BY v.version_no DESC
    `).all(fileId);
  }

  upload(workspaceId, userId, filename, mimeType, input) {
    const data = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
    if (data.length > MAX_FILE_BYTES) throw new HttpError(413, 'Files are limited to 10 MB in this prototype.', 'FILE_TOO_LARGE');
    const safeName = sanitizeFilename(filename);
    const mime = safeMime(mimeType);
    let file = this.db.prepare('SELECT * FROM vault_files WHERE workspace_id=? AND filename=? AND deleted_at_utc IS NULL ORDER BY created_at_utc DESC LIMIT 1').get(workspaceId, safeName);
    const createdAt = nowIso();
    const isNew = !file;
    const fileId = file?.file_id || newId('FIL');
    const versionNo = (this.db.prepare('SELECT COALESCE(MAX(version_no),0) AS max_no FROM vault_file_versions WHERE file_id=?').get(fileId)?.max_no || 0) + 1;
    const versionId = newId('FVER');
    const storageKey = `${fileId}/${versionId}.bin`;
    const encrypted = this._encrypt(data);
    const cipherHash = sha256(encrypted.encrypted);
    const storagePath = this._getStoragePath(storageKey);
    fs.mkdirSync(path.dirname(storagePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(storagePath, encrypted.encrypted, { mode: 0o600, flag: 'wx' });

    try {
      this.db.exec('BEGIN IMMEDIATE');
      if (isNew) {
        this.db.prepare(`INSERT INTO vault_files(file_id,workspace_id,filename,mime_type,created_by_user_id,created_at_utc) VALUES (?,?,?,?,?,?)`)
          .run(fileId, workspaceId, safeName, mime, userId, createdAt);
      } else {
        this.db.prepare('UPDATE vault_files SET mime_type=? WHERE file_id=?').run(mime, fileId);
      }
      this.db.prepare(`INSERT INTO vault_file_versions(version_id,file_id,version_no,storage_key,wrapped_key,ciphertext_sha256,size_bytes,created_by_user_id,created_at_utc) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(versionId, fileId, versionNo, storageKey, encrypted.wrappedKey, cipherHash, data.length, userId, createdAt);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      try { fs.unlinkSync(storagePath); } catch { /* ignore cleanup errors */ }
      throw error;
    }
    this.authService.recordAudit({ workspaceId, userId, action: isNew ? 'file.uploaded' : 'file.version_uploaded', resourceType: 'file', resourceId: fileId, detail: { filename: safeName, versionNo, sizeBytes: data.length } });
    return {
      file: this.db.prepare(`SELECT file_id,workspace_id,filename,mime_type,created_by_user_id,created_at_utc FROM vault_files WHERE file_id=?`).get(fileId),
      version: { version_id: versionId, version_no: versionNo, size_bytes: data.length, created_at_utc: createdAt }
    };
  }

  saveEditedVersion(workspaceId, fileId, userId, input, expectedVersionId = null) {
    const data = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
    if (data.length > MAX_FILE_BYTES) throw new HttpError(413, 'Files are limited to 10 MB in this prototype.', 'FILE_TOO_LARGE');
    const file = this.db.prepare('SELECT filename,mime_type FROM vault_files WHERE file_id=? AND workspace_id=? AND deleted_at_utc IS NULL').get(fileId, workspaceId);
    if (!file) throw new HttpError(404, 'File not found.', 'NOT_FOUND');
    const version = this._createVersion(workspaceId, fileId, userId, data, expectedVersionId);
    this.authService.recordAudit({ workspaceId, userId, action: 'file.edited', resourceType: 'file', resourceId: fileId, detail: { filename: file.filename, versionNo: version.version_no, sizeBytes: data.length } });
    return { file: { file_id: fileId, filename: file.filename, mime_type: file.mime_type }, version };
  }

  download(workspaceId, fileId, versionId) {
    const row = this.db.prepare(`
      SELECT f.filename,f.mime_type,v.storage_key,v.wrapped_key,v.ciphertext_sha256,v.size_bytes
      FROM vault_files f JOIN vault_file_versions v ON v.file_id=f.file_id
      WHERE f.file_id=? AND f.workspace_id=? AND f.deleted_at_utc IS NULL AND v.version_id=?
    `).get(fileId, workspaceId, versionId);
    if (!row) throw new HttpError(404, 'File version not found.', 'NOT_FOUND');
    let encrypted;
    try { encrypted = fs.readFileSync(this._getStoragePath(row.storage_key)); }
    catch { throw new HttpError(500, 'Encrypted file bytes are missing from storage.', 'FILE_INTEGRITY_ERROR'); }
    if (sha256(encrypted) !== row.ciphertext_sha256) throw new HttpError(500, 'File failed its encrypted-at-rest integrity check.', 'FILE_INTEGRITY_ERROR');
    const plaintext = this._decrypt(encrypted, Buffer.from(row.wrapped_key));
    if (plaintext.length !== row.size_bytes) throw new HttpError(500, 'File size does not match its stored metadata.', 'FILE_INTEGRITY_ERROR');
    return { filename: row.filename, mime_type: row.mime_type, data: plaintext };
  }

  delete(workspaceId, fileId, userId) {
    const file = this.db.prepare('SELECT filename FROM vault_files WHERE file_id=? AND workspace_id=? AND deleted_at_utc IS NULL').get(fileId, workspaceId);
    if (!file) throw new HttpError(404, 'File not found.', 'NOT_FOUND');
    this.db.prepare('UPDATE vault_files SET deleted_at_utc=? WHERE file_id=?').run(nowIso(), fileId);
    this.authService.recordAudit({ workspaceId, userId, action: 'file.deleted', resourceType: 'file', resourceId: fileId, detail: { filename: file.filename } });
    return { deleted: true };
  }

  restoreVersion(workspaceId, fileId, versionId, userId) {
    const file = this.db.prepare('SELECT filename,mime_type FROM vault_files WHERE file_id=? AND workspace_id=?').get(fileId, workspaceId);
    const version = this.db.prepare('SELECT storage_key,wrapped_key,ciphertext_sha256,size_bytes FROM vault_file_versions WHERE file_id=? AND version_id=?').get(fileId, versionId);
    if (!file || !version) throw new HttpError(404, 'File version not found.', 'NOT_FOUND');
    let encrypted;
    try { encrypted = fs.readFileSync(this._getStoragePath(version.storage_key)); }
    catch { throw new HttpError(500, 'Encrypted file bytes are missing from storage.', 'FILE_INTEGRITY_ERROR'); }
    if (sha256(encrypted) !== version.ciphertext_sha256) throw new HttpError(500, 'File failed its encrypted-at-rest integrity check.', 'FILE_INTEGRITY_ERROR');
    const plaintext = this._decrypt(encrypted, Buffer.from(version.wrapped_key));
    this.db.prepare('UPDATE vault_files SET deleted_at_utc=NULL WHERE file_id=?').run(fileId);
    const created = this._createVersion(workspaceId, fileId, userId, plaintext);
    this.authService.recordAudit({ workspaceId, userId, action: 'file.version_restored', resourceType: 'file', resourceId: fileId, detail: { restoredVersionId: versionId, newVersionId: created.version_id } });
    plaintext.fill(0);
    return { version: created };
  }

  _createVersion(workspaceId, fileId, userId, data, expectedVersionId = null) {
    let storagePath = null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const latest = this.db.prepare('SELECT version_id,version_no FROM vault_file_versions WHERE file_id=? ORDER BY version_no DESC LIMIT 1').get(fileId);
      if (expectedVersionId && latest?.version_id !== expectedVersionId) {
        throw new HttpError(409, 'A newer file version exists. Keep your local edit and review the latest shared version before saving again.', 'FILE_VERSION_CONFLICT');
      }
      const createdAt = nowIso();
      const versionNo = (latest?.version_no || 0) + 1;
      const versionId = newId('FVER');
      const storageKey = `${fileId}/${versionId}.bin`;
      const encrypted = this._encrypt(data);
      storagePath = this._getStoragePath(storageKey);
      fs.mkdirSync(path.dirname(storagePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(storagePath, encrypted.encrypted, { mode: 0o600, flag: 'wx' });
      this.db.prepare(`INSERT INTO vault_file_versions(version_id,file_id,version_no,storage_key,wrapped_key,ciphertext_sha256,size_bytes,created_by_user_id,created_at_utc) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(versionId, fileId, versionNo, storageKey, encrypted.wrappedKey, sha256(encrypted.encrypted), data.length, userId, createdAt);
      this.db.exec('COMMIT');
      return { version_id: versionId, version_no: versionNo, size_bytes: data.length, created_at_utc: createdAt };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* Preserve the original error if rollback fails. */ }
      if (storagePath) try { fs.unlinkSync(storagePath); } catch { /* ignore cleanup errors */ }
      throw error;
    }
  }
}

export const FILE_VAULT_MAX_BYTES = MAX_FILE_BYTES;
