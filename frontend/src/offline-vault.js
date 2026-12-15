import * as Y from "yjs";

const DB_NAME = "collabspace-offline-vault";
const DB_VERSION = 1;
const PBKDF2_ITERATIONS = 310_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const STORE_NAMES = ["salts", "verifiers", "blobs", "updates"];
const VERIFIER_TEXT = "collabspace-offline-vault-unlock-v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function webCrypto() {
  if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues) {
    throw new Error("This browser does not provide the Web Crypto API required by Offline Vault.");
  }
  return globalThis.crypto;
}

function requireString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value;
}

function scopeKeyFor(workspaceId, userId) {
  return JSON.stringify([workspaceId, userId]);
}

function aadFor(workspaceId, userId, kind, itemId) {
  return encoder.encode(JSON.stringify(["collabspace-offline-vault", 1, workspaceId, userId, kind, itemId]));
}

function updateAadFor(workspaceId, userId, documentId, recordId) {
  return encoder.encode(JSON.stringify(["collabspace-offline-vault", 1, workspaceId, userId, "yjs-update", documentId, recordId]));
}

function normalizeSalt(salt) {
  if (salt === undefined || salt === null) {
    const generated = new Uint8Array(SALT_BYTES);
    webCrypto().getRandomValues(generated);
    return generated;
  }
  const bytes = salt instanceof Uint8Array
    ? salt
    : salt instanceof ArrayBuffer
      ? new Uint8Array(salt)
      : ArrayBuffer.isView(salt)
        ? new Uint8Array(salt.buffer, salt.byteOffset, salt.byteLength)
        : null;
  if (!bytes || bytes.byteLength < SALT_BYTES) {
    throw new TypeError(`salt must contain at least ${SALT_BYTES} bytes.`);
  }
  return new Uint8Array(bytes);
}

/** Derive a non-extractable AES-GCM key from a passphrase and PBKDF2 salt. */
export async function deriveOfflineKey(passphrase, salt) {
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new TypeError("passphrase must be a non-empty string.");
  }
  const crypto = webCrypto();
  const saltBytes = normalizeSalt(salt);
  const material = await crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations: PBKDF2_ITERATIONS },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Pure binary framing helper: JSON metadata followed by opaque file bytes. */
export function encodeOfflineFilePayload(metadata, bytes) {
  const serializedMetadata = JSON.stringify(metadata ?? {});
  if (serializedMetadata === undefined) throw new TypeError("File metadata must be JSON-serializable.");
  const metadataBytes = encoder.encode(serializedMetadata);
  const fileBytes = toBytes(bytes);
  if (metadataBytes.byteLength > 0xffffffff) throw new RangeError("File metadata is too large.");
  const payload = new Uint8Array(4 + metadataBytes.byteLength + fileBytes.byteLength);
  new DataView(payload.buffer).setUint32(0, metadataBytes.byteLength, false);
  payload.set(metadataBytes, 4);
  payload.set(fileBytes, 4 + metadataBytes.byteLength);
  return payload;
}

/** Pure binary framing helper: inverse of encodeOfflineFilePayload. */
export function decodeOfflineFilePayload(payload) {
  const bytes = toBytes(payload);
  if (bytes.byteLength < 4) throw new Error("Encrypted file payload is truncated.");
  const metadataLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
  if (metadataLength > bytes.byteLength - 4) throw new Error("Encrypted file metadata is truncated.");
  const metadata = JSON.parse(decoder.decode(bytes.subarray(4, 4 + metadataLength)));
  return { metadata, bytes: bytes.slice(4 + metadataLength) };
}

function toBytes(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  throw new TypeError("bytes must be a Uint8Array, ArrayBuffer, or another ArrayBuffer view.");
}

function quotaAware(error, operation) {
  if (error?.name === "QuotaExceededError" || error?.code === 22) {
    const wrapped = new Error(`Offline Vault storage quota was exceeded while trying to ${operation}. Free browser storage and retry.`);
    wrapped.name = "QuotaExceededError";
    wrapped.code = "OFFLINE_VAULT_QUOTA";
    wrapped.cause = error;
    return wrapped;
  }
  return error;
}

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
  });
}

function transactionDone(transaction, operation) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(quotaAware(transaction.error || new Error(`IndexedDB transaction failed while trying to ${operation}.`), operation));
    transaction.onerror = () => reject(quotaAware(transaction.error || new Error(`IndexedDB transaction failed while trying to ${operation}.`), operation));
  });
}

function openDatabase() {
  if (!globalThis.indexedDB) {
    return Promise.reject(new Error("This browser does not support IndexedDB, which Offline Vault requires."));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let blockedTimer;
    let request;
    try {
      request = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of STORE_NAMES) {
        if (!db.objectStoreNames.contains(name)) {
          const options = name === "updates" ? { keyPath: "recordId" } : { keyPath: name === "salts" || name === "verifiers" ? "scopeKey" : "recordId" };
          db.createObjectStore(name, options);
        }
      }
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      clearTimeout(blockedTimer);
      reject(Object.assign(new Error("Opening Offline Vault was blocked by another tab. Close stale CollabSpace tabs and try again."), { code: "OFFLINE_VAULT_BLOCKED" }));
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(blockedTimer);
      reject(Object.assign(new Error(`Could not open Offline Vault storage: ${request.error?.message || "IndexedDB open failed."}`), { code: "OFFLINE_VAULT_OPEN", cause: request.error }));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      clearTimeout(blockedTimer);
      db.onversionchange = () => db.close();
      resolve(db);
    };
    // A browser may fire `blocked` without ever resolving the open request.
    blockedTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error("Opening Offline Vault timed out while waiting for another tab to release IndexedDB."), { code: "OFFLINE_VAULT_BLOCKED" }));
    }, 15_000);
  });
}

async function readUnlockRecords(db, scopeKey) {
  const tx = db.transaction(["salts", "verifiers"], "readonly");
  const done = transactionDone(tx, "read unlock information");
  const [saltRecord, verifierRecord] = await Promise.all([
    idbRequest(tx.objectStore("salts").get(scopeKey)),
    idbRequest(tx.objectStore("verifiers").get(scopeKey)),
  ]);
  await done;
  return { saltRecord, verifierRecord };
}

async function encrypt(key, plaintext, additionalData) {
  const crypto = webCrypto();
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData, tagLength: 128 }, key, plaintext);
  return { iv, ciphertext };
}

async function decrypt(key, iv, ciphertext, additionalData) {
  return new Uint8Array(await webCrypto().subtle.decrypt({ name: "AES-GCM", iv, additionalData, tagLength: 128 }, key, ciphertext));
}

async function newUnlock(db, workspaceId, userId, scopeKey, passphrase) {
  if (Array.from(passphrase).length < 12) {
    throw new RangeError("Choose a passphrase at least 12 characters long to set up Offline Vault.");
  }
  const salt = new Uint8Array(SALT_BYTES);
  webCrypto().getRandomValues(salt);
  const key = await deriveOfflineKey(passphrase, salt);
  const encryptedVerifier = await encrypt(key, encoder.encode(VERIFIER_TEXT), aadFor(workspaceId, userId, "verifier", "unlock"));
  try {
    const tx = db.transaction(["salts", "verifiers"], "readwrite");
    const done = transactionDone(tx, "save vault unlock information");
    tx.objectStore("salts").add({ scopeKey, workspaceId, userId, salt });
    tx.objectStore("verifiers").add({ scopeKey, workspaceId, userId, iv: encryptedVerifier.iv, ciphertext: encryptedVerifier.ciphertext });
    await done;
    return key;
  } catch (error) {
    // Another tab may have initialized this same identity between our read and write.
    const records = await readUnlockRecords(db, scopeKey).catch(() => null);
    if (records?.saltRecord && records?.verifierRecord) {
      const racedKey = await deriveOfflineKey(passphrase, records.saltRecord.salt);
      return verifyUnlock(racedKey, records, workspaceId, userId);
    }
    throw quotaAware(error, "save vault unlock information");
  }
}

async function verifyUnlock(key, records, workspaceId, userId) {
  const { saltRecord, verifierRecord } = records;
  if (!saltRecord || !verifierRecord || saltRecord.workspaceId !== workspaceId || saltRecord.userId !== userId || verifierRecord.workspaceId !== workspaceId || verifierRecord.userId !== userId) {
    throw new Error("Offline Vault unlock records are incomplete or belong to a different account.");
  }
  try {
    const clear = await decrypt(key, verifierRecord.iv, verifierRecord.ciphertext, aadFor(workspaceId, userId, "verifier", "unlock"));
    if (decoder.decode(clear) !== VERIFIER_TEXT) throw new Error("Passphrase check failed.");
  } catch (error) {
    throw Object.assign(new Error("Could not unlock Offline Vault. Check the passphrase and account, then try again."), { code: "OFFLINE_VAULT_UNLOCK_FAILED", cause: error });
  }
  return key;
}

async function openOrInitializeVault(db, workspaceId, userId, scopeKey, passphrase) {
  let records = await readUnlockRecords(db, scopeKey);
  if (records.saltRecord && records.verifierRecord) {
    if (records.saltRecord.workspaceId !== workspaceId || records.saltRecord.userId !== userId) {
      throw new Error("Offline Vault scope mismatch.");
    }
    const key = await deriveOfflineKey(passphrase, records.saltRecord.salt);
    await verifyUnlock(key, records, workspaceId, userId);
    return key;
  }
  if (records.saltRecord || records.verifierRecord) {
    throw new Error("Offline Vault unlock information is incomplete. The local vault may be damaged.");
  }
  return newUnlock(db, workspaceId, userId, scopeKey, passphrase);
}

function storageRead(db, storeName, recordId, operation) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(storeName, "readonly"); } catch (error) { reject(error); return; }
    const done = transactionDone(tx, operation);
    idbRequest(tx.objectStore(storeName).get(recordId)).then((result) => done.then(() => resolve(result)), reject);
    done.catch(reject);
  });
}

function storageWrite(db, storeName, record, operation) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(storeName, "readwrite"); } catch (error) { reject(quotaAware(error, operation)); return; }
    const done = transactionDone(tx, operation);
    try { tx.objectStore(storeName).put(record); } catch (error) { reject(quotaAware(error, operation)); return; }
    done.then(resolve, reject);
  });
}

function storageListUpdates(db, scopeKey, workspaceId, userId, documentId) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction("updates", "readonly"); } catch (error) { reject(error); return; }
    const done = transactionDone(tx, "read saved Yjs updates");
    const request = tx.objectStore("updates").getAll();
    request.onsuccess = () => {
      const records = request.result.filter((record) => record.scopeKey === scopeKey && record.workspaceId === workspaceId && record.userId === userId && record.documentId === documentId);
      records.sort((a, b) => a.createdAt - b.createdAt || a.recordId.localeCompare(b.recordId));
      done.then(() => resolve(records), reject);
    };
    request.onerror = () => reject(request.error || new Error("Could not read saved Yjs updates."));
    done.catch(reject);
  });
}

/**
 * Open this browser's encrypted offline cache for one workspace/user identity.
 * The passphrase must be entered again after a browser/device restart; it is never saved.
 * Device revocations cannot be enforced while the device is completely disconnected,
 * and can take effect only after that device reconnects.
 */
export async function openOfflineVault({ workspaceId, userId, passphrase } = {}) {
  workspaceId = requireString(workspaceId, "workspaceId");
  userId = requireString(userId, "userId");
  if (typeof passphrase !== "string" || passphrase.length === 0) throw new TypeError("passphrase must be a non-empty string.");

  const db = await openDatabase();
  let key;
  try {
    key = await openOrInitializeVault(db, workspaceId, userId, scopeKeyFor(workspaceId, userId), passphrase);
  } catch (error) {
    db.close();
    throw error;
  }

  const scopeKey = scopeKeyFor(workspaceId, userId);
  const attachments = new Set();
  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new Error("Offline Vault is closed.");
  };

  const vault = {
    async putFile(fileId, metadata, bytes) {
      ensureOpen();
      fileId = requireString(fileId, "fileId");
      const aad = aadFor(workspaceId, userId, "file", fileId);
      const encrypted = await encrypt(key, encodeOfflineFilePayload(metadata, bytes), aad);
      const recordId = `${scopeKey}|file|${fileId}`;
      await storageWrite(db, "blobs", { recordId, scopeKey, workspaceId, userId, kind: "file", itemId: fileId, iv: encrypted.iv, ciphertext: encrypted.ciphertext, updatedAt: Date.now() }, "save an offline file");
    },

    async getFile(fileId) {
      ensureOpen();
      fileId = requireString(fileId, "fileId");
      const recordId = `${scopeKey}|file|${fileId}`;
      const record = await storageRead(db, "blobs", recordId, "read an offline file");
      if (!record) return null;
      if (record.scopeKey !== scopeKey || record.workspaceId !== workspaceId || record.userId !== userId || record.kind !== "file" || record.itemId !== fileId) {
        throw new Error("Offline file scope validation failed.");
      }
      try {
        const payload = await decrypt(key, record.iv, record.ciphertext, aadFor(workspaceId, userId, "file", fileId));
        return decodeOfflineFilePayload(payload);
      } catch (error) {
        throw Object.assign(new Error("Could not decrypt the offline file; its data may be damaged or belong to another vault."), { code: "OFFLINE_VAULT_DECRYPT_FAILED", cause: error });
      }
    },

    async putWorkspace(snapshot) {
      ensureOpen();
      let clear;
      try {
        const serialized = JSON.stringify(snapshot);
        if (serialized === undefined) throw new TypeError("JSON.stringify returned no value.");
        clear = encoder.encode(serialized);
      }
      catch (error) { throw new TypeError(`Workspace snapshot must be JSON-serializable: ${error.message}`); }
      if (clear.byteLength === 0) throw new TypeError("Workspace snapshot must be JSON-serializable.");
      const itemId = "snapshot";
      const encrypted = await encrypt(key, clear, aadFor(workspaceId, userId, "workspace", itemId));
      const recordId = `${scopeKey}|workspace|${itemId}`;
      await storageWrite(db, "blobs", { recordId, scopeKey, workspaceId, userId, kind: "workspace", itemId, iv: encrypted.iv, ciphertext: encrypted.ciphertext, updatedAt: Date.now() }, "save the workspace snapshot");
    },

    async getWorkspace() {
      ensureOpen();
      const recordId = `${scopeKey}|workspace|snapshot`;
      const record = await storageRead(db, "blobs", recordId, "read the workspace snapshot");
      if (!record) return null;
      if (record.scopeKey !== scopeKey || record.workspaceId !== workspaceId || record.userId !== userId || record.kind !== "workspace" || record.itemId !== "snapshot") {
        throw new Error("Workspace snapshot scope validation failed.");
      }
      try {
        const clear = await decrypt(key, record.iv, record.ciphertext, aadFor(workspaceId, userId, "workspace", "snapshot"));
        return JSON.parse(decoder.decode(clear));
      } catch (error) {
        throw Object.assign(new Error("Could not decrypt the workspace snapshot; its data may be damaged or belong to another vault."), { code: "OFFLINE_VAULT_DECRYPT_FAILED", cause: error });
      }
    },

    /**
     * Replay local updates before returning, then persist every later Yjs update.
     * Await this method before enabling network sync or the editor.
     */
    async attachYjs(doc, documentId) {
      ensureOpen();
      documentId = requireString(documentId, "documentId");
      if (!doc || typeof doc.on !== "function" || typeof doc.off !== "function") {
        throw new TypeError("attachYjs expects a Y.Doc-like object with on() and off().");
      }
      const replayOrigin = Symbol("offline-vault-replay");
      const attachment = { documentId, doc, queue: Promise.resolve(), failures: [], closed: false, listener: null, detach: null };
      const persistUpdate = (update, origin) => {
        if (origin === replayOrigin || attachment.closed || closed) return;
        let updateBytes;
        try { updateBytes = toBytes(update); }
        catch (error) { attachment.failures.push(error); return; }
        const recordId = `${scopeKey}|${documentId}|${Date.now().toString(36)}|${randomId()}`;
        attachment.queue = attachment.queue.then(async () => {
          const encrypted = await encrypt(key, updateBytes, updateAadFor(workspaceId, userId, documentId, recordId));
          await storageWrite(db, "updates", { recordId, scopeKey, workspaceId, userId, documentId, iv: encrypted.iv, ciphertext: encrypted.ciphertext, createdAt: Date.now() }, "save a Yjs update");
        }).catch((error) => { attachment.failures.push(error); });
      };
      attachment.listener = persistUpdate;
      doc.on("update", persistUpdate);
      attachments.add(attachment);
      try {
        const records = await storageListUpdates(db, scopeKey, workspaceId, userId, documentId);
        for (const record of records) {
          if (record.scopeKey !== scopeKey || record.workspaceId !== workspaceId || record.userId !== userId || record.documentId !== documentId) {
            throw new Error("Saved Yjs update scope validation failed.");
          }
          try {
            const update = await decrypt(key, record.iv, record.ciphertext, updateAadFor(workspaceId, userId, documentId, record.recordId));
            Y.applyUpdate(doc, update, replayOrigin);
          } catch (error) {
            throw Object.assign(new Error("Could not decrypt or replay a saved Yjs update."), { code: "OFFLINE_VAULT_DECRYPT_FAILED", cause: error });
          }
        }
      } catch (error) {
        doc.off("update", persistUpdate);
        attachments.delete(attachment);
        throw error;
      }

      const flush = async () => {
        await attachment.queue;
        if (attachment.failures.length) {
          const errors = attachment.failures.splice(0);
          throw new AggregateError(errors, "One or more Yjs updates could not be persisted offline.");
        }
      };
      attachment.detach = async () => {
        if (!attachment.closed) {
          attachment.closed = true;
          doc.off("update", persistUpdate);
          attachments.delete(attachment);
        }
        await flush();
      };
      attachment.detach.documentId = documentId;
      attachment.detach.flush = flush;
      return attachment.detach;
    },

    async close() {
      if (closed) return;
      closed = true;
      const pending = [];
      for (const attachment of attachments) {
        attachment.closed = true;
        attachment.doc.off("update", attachment.listener);
        pending.push(attachment.queue);
      }
      await Promise.all(pending);
      attachments.clear();
      db.close();
      // CryptoKey is non-extractable and only held in this vault's closure; dropping the vault releases it.
    },
  };
  return vault;
}

function randomId() {
  const bytes = new Uint8Array(16);
  webCrypto().getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
