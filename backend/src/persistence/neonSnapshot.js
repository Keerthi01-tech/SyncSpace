import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, DATA_DIR } from '../config.js';

const CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_VAULT_FILE_BYTES = 10 * 1024 * 1024;
const AES_ALGORITHM = 'aes-256-gcm';
const SNAPSHOT_ID = 1;

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function safeErrorMessage(error) {
  return String(error?.message || 'Unknown persistence error')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted connection URL]')
    .replace(/\b[a-f0-9]{64}\b/gi, '[redacted key]')
    .slice(0, 300);
}

function encrypt(buffer, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(AES_ALGORITHM, key, nonce);
  const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()]);
  return { nonce, tag: cipher.getAuthTag(), ciphertext };
}

export function sealSnapshotPayload(buffer, key) {
  const sealed = encrypt(buffer, key);
  return {
    ...sealed,
    sha256: sha256(Buffer.concat([sealed.nonce, sealed.tag, sealed.ciphertext]))
  };
}

function decrypt(ciphertext, nonce, tag, key) {
  const decipher = createDecipheriv(AES_ALGORITHM, key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function openSnapshotPayload({ nonce, tag, ciphertext, sha256: expectedHash }, key) {
  const envelope = Buffer.concat([Buffer.from(nonce), Buffer.from(tag), Buffer.from(ciphertext)]);
  if (sha256(envelope) !== expectedHash) throw new Error('Snapshot payload checksum mismatch.');
  return decrypt(Buffer.from(ciphertext), Buffer.from(nonce), Buffer.from(tag), key);
}

function chunksOf(buffer, size = CHUNK_BYTES) {
  const parts = [];
  for (let offset = 0; offset < buffer.length; offset += size) {
    parts.push(buffer.subarray(offset, Math.min(offset + size, buffer.length)));
  }
  return parts.length ? parts : [Buffer.alloc(0)];
}

function walkFiles(root) {
  if (!fs.existsSync(root)) return [];
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    }
  };
  visit(root);
  return files;
}

function safeVaultPath(root, storageKey) {
  const fullPath = path.resolve(root, storageKey);
  if (!fullPath.startsWith(`${path.resolve(root)}${path.sep}`)) {
    throw new Error('Snapshot contains an unsafe vault file path.');
  }
  return fullPath;
}

function writeAtomically(destination, contents) {
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.restore-${process.pid}-${randomBytes(5).toString('hex')}`;
  fs.writeFileSync(temporary, contents, { mode: 0o600 });
  fs.renameSync(temporary, destination);
}

/**
 * Creates an optional Neon-backed snapshot layer for the existing SQLite database.
 * Call restore() before createDatabase(), attachDatabase(db) after opening SQLite,
 * and markDirty() after successful data changes. With no DATABASE_URL this is inert.
 */
export function createNeonSnapshotLayer(options = {}) {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? '';
  const enabled = Boolean(databaseUrl);
  const dbPath = options.dbPath || DB_PATH;
  const dataDir = options.dataDir || DATA_DIR;
  const vaultDir = options.vaultDir || path.join(dataDir, 'vault');
  const keyHex = options.encryptionKeyHex ?? process.env.COLLAB_FILE_ENCRYPTION_KEY ?? '';
  const debounceMs = options.debounceMs ?? 7000;
  const retries = options.retries ?? 4;
  const logger = options.logger || console;
  const poolFactory = options.poolFactory;

  let key = null;
  let pool = null;
  let db = options.db || null;
  let restored = !enabled;
  let restoreAttempted = false;
  let generation = 0;
  let dirty = false;
  let timer = null;
  let running = null;
  let lastRestoreAt = null;
  let lastSnapshotAt = null;
  let snapshotBytes = 0;
  let lastError = null;
  let closed = false;

  if (enabled) {
    if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) {
      throw new Error('COLLAB_FILE_ENCRYPTION_KEY must be set to 64 hexadecimal characters when DATABASE_URL is enabled.');
    }
    key = Buffer.from(keyHex, 'hex');
  }

  async function getPool() {
    if (!enabled) return null;
    if (pool) return pool;
    if (poolFactory) {
      pool = await poolFactory({ connectionString: databaseUrl, ssl: true, max: 2 });
      return pool;
    }
    const { Pool } = await import('pg');
    pool = new Pool({ connectionString: databaseUrl, ssl: true, max: 2 });
    return pool;
  }

  async function ensureSchema(client) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS snapshot_meta (
        id integer PRIMARY KEY CHECK (id = 1),
        generation bigint NOT NULL DEFAULT 0,
        snapshot_at timestamptz,
        db_sha256 text,
        db_nonce bytea,
        db_tag bytea,
        db_bytes bigint NOT NULL DEFAULT 0,
        vault_bytes bigint NOT NULL DEFAULT 0,
        snapshot_bytes bigint NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS snapshot_blobs (
        generation bigint NOT NULL,
        chunk_index integer NOT NULL,
        data bytea NOT NULL,
        PRIMARY KEY (generation, chunk_index)
      );
      CREATE TABLE IF NOT EXISTS snapshot_vault_meta (
        storage_key text PRIMARY KEY,
        ciphertext_sha256 text NOT NULL,
        source_sha256 text NOT NULL,
        nonce bytea NOT NULL,
        auth_tag bytea NOT NULL,
        original_bytes bigint NOT NULL,
        generation bigint NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshot_vault_blobs (
        storage_key text NOT NULL REFERENCES snapshot_vault_meta(storage_key) ON DELETE CASCADE,
        chunk_index integer NOT NULL,
        data bytea NOT NULL,
        PRIMARY KEY (storage_key, chunk_index)
      );
      INSERT INTO snapshot_meta (id, generation) VALUES (1, 0)
      ON CONFLICT (id) DO NOTHING;
    `);
  }

  async function withRetries(operation) {
    let last;
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        last = error;
        if (attempt + 1 < retries) {
          const delay = Math.min(500 * (2 ** attempt), 5000);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }
    throw last;
  }

  async function restoreOnce() {
    const pg = await getPool();
    const client = await pg.connect();
    let inTransaction = false;
    try {
      // Create the tables before starting the read-only snapshot transaction.
      await ensureSchema(client);
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTransaction = true;
      const metaResult = await client.query('SELECT * FROM snapshot_meta WHERE id=$1', [SNAPSHOT_ID]);
      const meta = metaResult.rows[0];
      if (!meta || Number(meta.generation) === 0 || !meta.db_sha256) {
        await client.query('COMMIT');
        inTransaction = false;
        generation = 0;
        restored = true; // Neon has positively confirmed that no snapshot exists.
        lastRestoreAt = new Date().toISOString();
        return { restored: false, generation };
      }

      const dbRows = await client.query(
        'SELECT chunk_index,data FROM snapshot_blobs WHERE generation=$1 ORDER BY chunk_index',
        [meta.generation]
      );
      const encryptedDb = Buffer.concat(dbRows.rows.map((row) => Buffer.from(row.data)));
      const dbContents = openSnapshotPayload({
        nonce: meta.db_nonce,
        tag: meta.db_tag,
        ciphertext: encryptedDb,
        sha256: meta.db_sha256
      }, key);
      if (dbContents.length !== Number(meta.db_bytes)) throw new Error('Database snapshot length mismatch.');

      // Validate in a temporary file before replacing any local database.
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const tempDbPath = `${dbPath}.restore-${process.pid}-${randomBytes(5).toString('hex')}`;
      fs.writeFileSync(tempDbPath, dbContents, { mode: 0o600 });
      try {
        const checkDb = new DatabaseSync(tempDbPath);
        const integrity = checkDb.prepare('PRAGMA integrity_check').get();
        checkDb.close();
        if (!integrity || integrity.integrity_check !== 'ok') throw new Error('Restored SQLite database failed PRAGMA integrity_check.');
      } catch (error) {
        try { fs.unlinkSync(tempDbPath); } catch { /* best-effort cleanup */ }
        throw error;
      }

      const vaultMeta = await client.query('SELECT * FROM snapshot_vault_meta ORDER BY storage_key');
      const vaultFiles = [];
      for (const item of vaultMeta.rows) {
        const blobResult = await client.query(
          'SELECT chunk_index,data FROM snapshot_vault_blobs WHERE storage_key=$1 ORDER BY chunk_index',
          [item.storage_key]
        );
        const encrypted = Buffer.concat(blobResult.rows.map((row) => Buffer.from(row.data)));
        let contents;
        try {
          contents = openSnapshotPayload({
            nonce: item.nonce,
            tag: item.auth_tag,
            ciphertext: encrypted,
            sha256: item.ciphertext_sha256
          }, key);
        } catch {
          throw new Error(`Vault snapshot checksum or decryption failed for ${item.storage_key}.`);
        }
        if (contents.length !== Number(item.original_bytes)) throw new Error(`Vault snapshot length mismatch for ${item.storage_key}.`);
        vaultFiles.push({ storageKey: item.storage_key, contents });
      }

      // Replace the DB atomically, then remove only SQLite's stale WAL sidecars.
      try { fs.unlinkSync(`${dbPath}-wal`); } catch { /* absent is normal */ }
      try { fs.unlinkSync(`${dbPath}-shm`); } catch { /* absent is normal */ }
      fs.renameSync(tempDbPath, dbPath);
      for (const file of vaultFiles) writeAtomically(safeVaultPath(vaultDir, file.storageKey), file.contents);

      await client.query('COMMIT');
      inTransaction = false;
      generation = Number(meta.generation);
      snapshotBytes = Number(meta.snapshot_bytes || 0);
      lastRestoreAt = new Date().toISOString();
      restored = true;
      return { restored: true, generation, vaultFiles: vaultFiles.length };
    } catch (error) {
      if (inTransaction) {
        try { await client.query('ROLLBACK'); } catch { /* preserve original error */ }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function restore() {
    if (!enabled) return { restored: false, disabled: true, generation: 0 };
    restoreAttempted = true;
    try {
      const result = await withRetries(restoreOnce);
      lastError = null;
      return result;
    } catch (error) {
      restored = false;
      lastError = safeErrorMessage(error);
      logger.error?.('[persistence] Neon restore failed; no snapshots will be uploaded until a restore succeeds.');
      if (process.env.NODE_ENV === 'production' || options.failOnRestoreError === true) throw error;
      return { restored: false, error: safeErrorMessage(error) };
    }
  }

  function attachDatabase(database) {
    db = database;
  }

  async function takeSnapshot() {
    if (!enabled || closed) return { skipped: true };
    if (!restored || !restoreAttempted) throw new Error('Refusing to upload before Neon restore has succeeded.');
    if (!db) throw new Error('Attach the open SQLite database before taking a snapshot.');

    const pg = await getPool();
    const tempDbPath = `${dbPath}.snapshot-${process.pid}-${randomBytes(5).toString('hex')}`;
    let client;
    try {
      // VACUUM INTO includes committed WAL contents; copying the live .sqlite file does not.
      const escaped = tempDbPath.replaceAll("'", "''");
      db.exec(`VACUUM INTO '${escaped}'`);
      fs.chmodSync(tempDbPath, 0o600);
      const rawDb = fs.readFileSync(tempDbPath);
      const encryptedDb = sealSnapshotPayload(rawDb, key);
      const encryptedBytes = Buffer.concat([encryptedDb.nonce, encryptedDb.tag, encryptedDb.ciphertext]);
      const dbHash = encryptedDb.sha256;

      const localVault = [];
      for (const fullPath of walkFiles(vaultDir)) {
        const storageKey = path.relative(vaultDir, fullPath).split(path.sep).join('/');
        const contents = fs.readFileSync(fullPath);
        if (contents.length > MAX_VAULT_FILE_BYTES) throw new Error(`Vault file exceeds the 10 MB limit: ${storageKey}`);
        localVault.push({ storageKey, contents, hash: sha256(contents) });
      }

      client = await pg.connect();
      await client.query('BEGIN');
      await ensureSchema(client);
      const currentResult = await client.query('SELECT * FROM snapshot_meta WHERE id=$1 FOR UPDATE', [SNAPSHOT_ID]);
      const current = currentResult.rows[0];
      const currentGeneration = Number(current.generation);
      if (currentGeneration !== generation) throw new Error('Neon snapshot generation changed since restore; refusing to overwrite it from this stale server.');
      const nextGeneration = currentGeneration + 1;

      let newlyStoredVaultBytes = 0;

      for (const file of localVault) {
        // FileVaultService already encrypts these files. This extra envelope protects backups too.
        // Compare against the currently stored envelope checksum to avoid re-uploading unchanged bytes.
        const existing = await client.query('SELECT source_sha256 FROM snapshot_vault_meta WHERE storage_key=$1', [file.storageKey]);
        const sourceMarker = sha256(file.contents);
        if (existing.rows[0]?.source_sha256 === sourceMarker) continue;

        const encrypted = sealSnapshotPayload(file.contents, key);
        const vaultEnvelope = Buffer.concat([encrypted.nonce, encrypted.tag, encrypted.ciphertext]);
        const vaultHash = encrypted.sha256;
        await client.query(
          `INSERT INTO snapshot_vault_meta(storage_key,ciphertext_sha256,nonce,auth_tag,original_bytes,generation,source_sha256)
           VALUES($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT(storage_key) DO UPDATE SET ciphertext_sha256=EXCLUDED.ciphertext_sha256,
             nonce=EXCLUDED.nonce,auth_tag=EXCLUDED.auth_tag,original_bytes=EXCLUDED.original_bytes,
             generation=EXCLUDED.generation,source_sha256=EXCLUDED.source_sha256`,
          [file.storageKey, vaultHash, encrypted.nonce, encrypted.tag, file.contents.length, nextGeneration, sourceMarker]
        );
        await client.query('DELETE FROM snapshot_vault_blobs WHERE storage_key=$1', [file.storageKey]);
        for (const [index, chunk] of chunksOf(encrypted.ciphertext).entries()) {
          await client.query(
            'INSERT INTO snapshot_vault_blobs(storage_key,chunk_index,data) VALUES($1,$2,$3)',
            [file.storageKey, index, chunk]
          );
        }
        newlyStoredVaultBytes += vaultEnvelope.length;
      }

      await client.query('DELETE FROM snapshot_blobs WHERE generation=$1', [currentGeneration]);
      for (const [index, chunk] of chunksOf(encryptedDb.ciphertext).entries()) {
        await client.query(
          'INSERT INTO snapshot_blobs(generation,chunk_index,data) VALUES($1,$2,$3)',
          [nextGeneration, index, chunk]
        );
      }
      const vaultTotalResult = await client.query('SELECT COALESCE(SUM(original_bytes),0) AS bytes,COUNT(*) AS files FROM snapshot_vault_meta');
      const vaultBytes = Number(vaultTotalResult.rows[0].bytes || 0);
      const totalBytes = encryptedBytes.length + vaultBytes + (Number(vaultTotalResult.rows[0].files || 0) * 28);
      await client.query(
        `UPDATE snapshot_meta SET generation=$1,snapshot_at=NOW(),db_sha256=$2,db_nonce=$3,db_tag=$4,
         db_bytes=$5,vault_bytes=$6,snapshot_bytes=$7 WHERE id=$8`,
        [nextGeneration, dbHash, encryptedDb.nonce, encryptedDb.tag, rawDb.length, vaultBytes, totalBytes, SNAPSHOT_ID]
      );
      await client.query('COMMIT');
      generation = nextGeneration;
      snapshotBytes = totalBytes;
      lastSnapshotAt = new Date().toISOString();
      lastError = null;
      return { generation, snapshotBytes, vaultBytes };
    } catch (error) {
      if (client) {
        try { await client.query('ROLLBACK'); } catch { /* preserve original error */ }
      }
      lastError = safeErrorMessage(error);
      throw error;
    } finally {
      client?.release();
      try { fs.unlinkSync(tempDbPath); } catch { /* best-effort cleanup */ }
    }
  }

  const maxWaitMs = options.maxWaitMs ?? 30000;
  let firstDirtyAt = 0;

  function scheduleSnapshot() {
    if (!enabled || closed || !restored) return;
    dirty = true;
    const now = Date.now();
    if (!firstDirtyAt) firstDirtyAt = now;
    if (timer) clearTimeout(timer);
    const wait = Math.max(0, Math.min(debounceMs, maxWaitMs - (now - firstDirtyAt)));
    timer = setTimeout(() => {
      timer = null;
      firstDirtyAt = 0;
      void runQueuedSnapshot().catch((error) => {
        dirty = true; // retry on the next change or at shutdown
        lastError = safeErrorMessage(error);
        logger.error?.('[persistence] Neon snapshot failed:', safeErrorMessage(error));
      });
    }, wait);
    timer.unref?.();
  }

  async function runQueuedSnapshot() {
    if (!enabled || closed || !dirty) return;
    if (running) return running;
    dirty = false;
    running = (async () => {
      try {
        await takeSnapshot();
      } finally {
        running = null;
        if (dirty && !closed) await runQueuedSnapshot();
      }
    })();
    return running;
  }

  function markDirty() {
    scheduleSnapshot();
  }

  async function flush({ timeoutMs = 20000 } = {}) {
    if (!enabled) return { disabled: true };
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    // Force a final snapshot even if the debounce timer had not fired yet.
    dirty = true;
    const work = runQueuedSnapshot();
    let timeout;
    try {
      return await Promise.race([
        work,
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Timed out waiting for the final Neon snapshot.')), timeoutMs);
        })
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async function close() {
    closed = true;
    if (timer) clearTimeout(timer);
    if (pool) await pool.end();
    key?.fill(0);
  }

  function getStatus() {
    return {
      enabled,
      lastRestoreAt,
      lastSnapshotAt,
      generation,
      snapshotBytes,
      lastError
    };
  }

  return {
    enabled,
    restore,
    attachDatabase,
    markDirty,
    flush,
    close,
    getStatus,
    // Exposed for focused unit tests and diagnostics; contains no secrets.
    _takeSnapshot: takeSnapshot
  };
}
