import { openOfflineVault } from "./offline-vault.js";

// Opens the local offline copy without asking the person for a passphrase.
// A random key is made once and kept in this browser, so nothing has to be typed.
const STORAGE_KEY = "syncspace-device-key-v1";
let memoryOnlyKey = null;

function randomHex(bytes = 32) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (value) => value.toString(16).padStart(2, "0")).join("");
}

function deviceKey() {
  try {
    let key = localStorage.getItem(STORAGE_KEY);
    if (!key || key.length < 32) {
      key = randomHex();
      localStorage.setItem(STORAGE_KEY, key);
    }
    return key;
  } catch {
    memoryOnlyKey ||= randomHex();
    return memoryOnlyKey;
  }
}

function deleteVaultDatabase() {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase("collabspace-offline-vault");
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    } catch { resolve(); }
  });
}

export async function openDeviceVault({ workspaceId, userId = "local-device" }) {
  const passphrase = deviceKey();
  try {
    return await openOfflineVault({ workspaceId, userId, passphrase });
  } catch (error) {
    // An older vault was locked with a typed passphrase. It is only a local cache,
    // so start a clean one instead of asking again.
    if (error?.code !== "OFFLINE_VAULT_UNLOCK_FAILED") throw error;
    await deleteVaultDatabase();
    return openOfflineVault({ workspaceId, userId, passphrase });
  }
}
