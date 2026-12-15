import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { UndoManager } from "yjs";
import { importFileBytes, exportFileBytes } from "./file-format-bridge.js";
import { openDeviceVault } from "./device-vault.js";
import { hashNumber, shiftIndex, seedText } from "./coedit-utils.js";

const params = new URLSearchParams(location.search);
const workspaceId = params.get("workspaceId") || "";
const room = params.get("room") || workspaceId.replace(/^SYNC_/, "");
const fileId = params.get("fileId") || "";
const apiBase = `/api/workspaces/${encodeURIComponent(workspaceId)}`;
const el = (id) => document.getElementById(id);
const ui = {
  title: el("file-title"), description: el("file-description"), role: el("role-badge"), local: el("local-badge"), sync: el("sync-badge"),
  message: el("editor-message"), editor: el("content-editor"), contentLabel: el("content-label"), wordCount: el("word-count"),
  undo: el("undo-button"), redo: el("redo-button"), remove: el("delete-button"), format: el("export-format"), export: el("export-button"), save: el("save-button"),
  presence: el("presence"), typing: el("typing-note"), backFiles: el("back-files"), backTools: el("back-tools"), pdfView: el("pdf-view"), pdfFrame: el("pdf-preview"),
};
let user = null;
let workspace = null;
let role = "viewer";
let canEdit = false;
let fileRecord = null;
let imported = null;
let vault = null;
let doc = null;
let textModel = null;
let undoManager = null;
let provider = null;
let detachEncryptedPersistence = null;
let originalVersionId = null;
let originalObjectUrl = null;
let destroyed = false;
let skipTextInput = false;
let typingTimer = null;
const LOCAL = {};
const SEED = { seed: true };
const COLORS = ["#7c5cff", "#22c55e", "#ff4d6d", "#3b82f6", "#f59e0b", "#14b8a6", "#e11d48", "#8b5cf6"];

function message(text, isError = false) {
  ui.message.textContent = text;
  ui.message.classList.toggle("visible", Boolean(text));
  ui.message.classList.toggle("error", Boolean(isError));
}
function updateSync() {
  if (!navigator.onLine || !provider?.wsconnected) {
    ui.sync.textContent = "Offline · saved locally";
    ui.sync.className = "badge offline";
  } else if (provider.synced) {
    ui.sync.textContent = "Online · synced";
    ui.sync.className = "badge online";
  } else {
    ui.sync.textContent = "Online · syncing";
    ui.sync.className = "badge";
  }
}
function updateUndo() {
  ui.undo.disabled = !canEdit || !undoManager?.undoStack.length;
  ui.redo.disabled = !canEdit || !undoManager?.redoStack.length;
}
function normalizeRole(value) {
  const candidate = String(value || "").toLowerCase();
  return ["owner", "editor", "viewer"].includes(candidate) ? candidate : "viewer";
}
function workspaceRole(ws, currentUser) {
  const members = Array.isArray(ws?.members) ? ws.members : [];
  const member = members.find((entry) => String(entry.user_id ?? entry.userId ?? "") === String(currentUser?.user_id ?? ""));
  return normalizeRole(member?.member_role || member?.role || ws?.member_role || ws?.memberRole || ws?.current_user_role);
}
async function apiJson(path) {
  const response = await fetch(path, { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`Request failed (${response.status}).`);
  return response.json();
}
async function fetchCurrentFile() {
  const list = await apiJson(`${apiBase}/files`);
  const found = (list.files || []).find((item) => String(item.file_id) === fileId);
  if (!found) throw new Error("This file is unavailable in the selected workspace.");
  if (!found.current_version_id) throw new Error("This file has no saved version to open.");
  const response = await fetch(`${apiBase}/files/${encodeURIComponent(fileId)}/versions/${encodeURIComponent(found.current_version_id)}`, { credentials: "same-origin", cache: "no-store" });
  if (!response.ok) throw new Error(`File download failed (${response.status}).`);
  return { metadata: found, bytes: new Uint8Array(await response.arrayBuffer()) };
}
function savedRoleFromSnapshot(snapshot) {
  if (!snapshot || String(snapshot.workspaceId || "") !== workspaceId) return null;
  const savedUser = snapshot.user || null;
  const savedWorkspace = snapshot.workspace || null;
  if (!savedUser?.user_id || !savedWorkspace) return null;
  return { user: savedUser, workspace: savedWorkspace, role: normalizeRole(snapshot.role) };
}
async function loadOnlineSession() {
  const [authData, workspaceData] = await Promise.all([
    apiJson("/api/auth/me"),
    apiJson(apiBase),
  ]);
  user = authData.user || null;
  workspace = workspaceData.workspace || workspaceData;
  if (!user?.user_id || !workspace) throw new Error("The account or workspace could not be verified.");
  role = workspaceRole(workspace, user);
  canEdit = role === "owner" || role === "editor";
  const previousSnapshot = await vault.getWorkspace();
  const snapshot = { ...(previousSnapshot || {}), workspaceId, user, workspace, role, cachedAt: new Date().toISOString() };
  await vault.putWorkspace(snapshot);
  return snapshot;
}
function updatePermissions() {
  canEdit = role === "owner" || role === "editor";
  ui.role.textContent = `${role}${canEdit ? " · edit access" : " · read-only"}`;
  ui.editor.readOnly = !canEdit;
  ui.undo.disabled = !canEdit;
  ui.redo.disabled = !canEdit;
  ui.remove.disabled = !canEdit;
  ui.export.disabled = false;
  ui.save.disabled = !canEdit;
}
function saveSourcePreview(bytes) {
  if (originalObjectUrl) URL.revokeObjectURL(originalObjectUrl);
  originalObjectUrl = null;
  if (imported?.kind !== "pdf") {
    ui.pdfView.hidden = true;
    ui.pdfFrame.removeAttribute("src");
    return;
  }
  originalObjectUrl = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  ui.pdfFrame.src = originalObjectUrl;
  ui.pdfView.hidden = false;
}
function updateCounts() {
  const value = textModel?.toString() || "";
  const words = value.trim() ? value.trim().split(/\s+/u).length : 0;
  ui.wordCount.textContent = `${words} ${words === 1 ? "word" : "words"}`;
}
function replaceFromModel(force = false) {
  if (!force && document.activeElement === ui.editor) return;
  ui.editor.value = textModel?.toString() || "";
  updateCounts();
}
function replaceModelFromInput() {
  if (!canEdit || !textModel || skipTextInput) return;
  const next = ui.editor.value;
  const previous = textModel.toString();
  let prefix = 0;
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) prefix += 1;
  let oldTail = previous.length;
  let newTail = next.length;
  while (oldTail > prefix && newTail > prefix && previous[oldTail - 1] === next[newTail - 1]) { oldTail -= 1; newTail -= 1; }
  if (oldTail === prefix && newTail === prefix) return;
  doc.transact(() => {
    if (oldTail > prefix) textModel.delete(prefix, oldTail - prefix);
    if (newTail > prefix) textModel.insert(prefix, next.slice(prefix, newTail));
  }, LOCAL);
  updateCounts();
}
function myName() { return user?.display_name || user?.email || "Someone"; }
function myColor() { return COLORS[hashNumber(String(user?.user_id || myName())) % COLORS.length]; }
function applyRemoteChange(event) {
  const focused = document.activeElement === ui.editor;
  const start = ui.editor.selectionStart;
  const end = ui.editor.selectionEnd;
  const scroll = ui.editor.scrollTop;
  skipTextInput = true;
  ui.editor.value = textModel.toString();
  skipTextInput = false;
  if (focused) ui.editor.setSelectionRange(shiftIndex(event.delta, start), shiftIndex(event.delta, end));
  ui.editor.scrollTop = scroll;
  updateCounts();
}
function renderPresence() {
  if (!provider) return;
  const states = [...provider.awareness.getStates().entries()];
  ui.presence.replaceChildren();
  let typing = [];
  for (const [clientId, state] of states) {
    const person = state?.user;
    if (!person) continue;
    const isMe = clientId === provider.awareness.clientID;
    const chip = document.createElement("span");
    chip.className = "who";
    chip.style.setProperty("--c", person.color || "#7c5cff");
    chip.textContent = isMe ? `${person.name} (you)` : person.name;
    ui.presence.append(chip);
    if (!isMe && state.typingAt && Date.now() - state.typingAt < 2500) typing.push(person.name);
  }
  ui.typing.textContent = typing.length ? `${typing.join(", ")} ${typing.length === 1 ? "is" : "are"} editing right now…` : "";
  ui.typing.classList.toggle("visible", typing.length > 0);
  window.clearTimeout(typingTimer);
  if (typing.length) typingTimer = window.setTimeout(renderPresence, 2600);
}
function announceTyping() {
  provider?.awareness.setLocalStateField("typingAt", Date.now());
}
function wait(ms) { return new Promise((resolve) => window.setTimeout(resolve, ms)); }
function waitForSync(ms) {
  return new Promise((resolve) => {
    if (provider.synced) { resolve(); return; }
    const timer = window.setTimeout(done, ms);
    function handler(isSynced) { if (isSynced) done(); }
    function done() { window.clearTimeout(timer); provider.off("sync", handler); resolve(); }
    provider.on("sync", handler);
  });
}
function seedIfEmpty() { seedText(doc, fileId, imported?.text || "", SEED); }
function bindEditor() {
  ui.editor.addEventListener("input", () => { replaceModelFromInput(); announceTyping(); });
  ui.editor.addEventListener("focus", () => undoManager?.stopCapturing());
  ui.editor.addEventListener("blur", () => undoManager?.stopCapturing());
  textModel.observe((event, transaction) => {
    if (transaction.origin !== LOCAL) applyRemoteChange(event);
    else updateCounts();
    updateUndo();
  });
  ui.undo.addEventListener("click", () => { undoManager?.stopCapturing(); undoManager?.undo(); });
  ui.redo.addEventListener("click", () => { undoManager?.stopCapturing(); undoManager?.redo(); });
  ui.remove.addEventListener("click", () => {
    if (!canEdit) return;
    const start = ui.editor.selectionStart;
    const end = ui.editor.selectionEnd;
    if (start === end) { message("Select text in the editor before deleting."); return; }
    ui.editor.setRangeText("", start, end, "start");
    replaceModelFromInput();
    ui.editor.focus();
  });
  ui.export.addEventListener("click", () => void exportCopy());
  ui.save.addEventListener("click", () => void saveToFiles());
  ui.format.addEventListener("change", () => {
    ui.export.textContent = ui.format.value === "source" ? "Download copy" : `Download .${ui.format.value}`;
    ui.save.disabled = !canEdit || ui.format.value !== "source";
    ui.save.title = ui.format.value === "source" ? "Save a new version in the original format" : "Other formats can be downloaded as a copy; save-back uses the original file format";
  });
}
function extension(filename) { return String(filename || "").split(".").pop().toLowerCase(); }
async function createExport() {
  const selected = ui.format.value;
  const format = selected === "source" ? extension(fileRecord.filename) : selected;
  return exportFileBytes(fileRecord.filename, imported.kind, textModel.toString(), format);
}
function downloadBytes(result) {
  const blob = new Blob([result.bytes], { type: result.mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = result.filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}
async function exportCopy() {
  try {
    const result = await createExport();
    downloadBytes(result);
    message(`Downloaded ${result.filename}.`);
  } catch (error) { message(error.message || "The file could not be exported.", true); }
}
async function currentVersion() {
  const list = await apiJson(`${apiBase}/files`);
  return (list.files || []).find((item) => String(item.file_id) === fileId) || null;
}
async function flushPendingSave() {
  if (!navigator.onLine || !vault || destroyed) return;
  const cached = await vault.getFile(fileId);
  if (!cached?.metadata?.pendingBytes) return;
  const latest = await currentVersion();
  if (!latest || latest.current_version_id !== cached.metadata.baselineVersionId) {
    message("This file changed on the server while this device was offline. Your offline version is kept locally. Review and export it; SyncSpace did not overwrite the newer server version.", true);
    return;
  }
  const authData = await apiJson("/api/auth/me");
  const wsData = await apiJson(apiBase);
  const freshRole = workspaceRole(wsData.workspace || wsData, authData.user);
  if (!["owner", "editor"].includes(freshRole)) {
    role = "viewer";
    updatePermissions();
    message("Your edit permission changed while this device was offline. The local copy is retained, but it cannot be uploaded.", true);
    return;
  }
  const response = await fetch(`${apiBase}/files/${encodeURIComponent(fileId)}`, { method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/octet-stream", "If-Match": cached.metadata.baselineVersionId }, body: cached.bytes });
  if (!response.ok) {
    let detail = "";
    try { detail = (await response.json()).error || ""; } catch { /* Use the HTTP status below. */ }
    throw new Error(detail || `Could not upload the offline edit (${response.status}).`);
  }
  const updated = await fetchCurrentFile();
  fileRecord = updated.metadata;
  originalVersionId = updated.metadata.current_version_id;
  await vault.putFile(fileId, { ...updated.metadata, pendingBytes: false, baselineVersionId: originalVersionId }, updated.bytes);
  message("Offline edits were saved to the shared Files vault.");
}
async function saveToFiles() {
  if (!canEdit || !vault) return;
  if (ui.format.value !== "source") {
    message("Choose Original format to save back into this file. Other formats download as a separate copy so the vault keeps a correct filename and file type.", true);
    return;
  }
  ui.save.disabled = true;
  ui.save.textContent = "Saving…";
  try {
    const result = await createExport();
    if (!navigator.onLine || !provider?.wsconnected) {
      await vault.putFile(fileId, { ...fileRecord, pendingBytes: true, baselineVersionId: originalVersionId, filename: result.filename, mime_type: result.mimeType }, result.bytes);
      message("Saved to the encrypted offline vault. It will upload after reconnecting if the server version has not changed.");
    } else {
      const latest = await currentVersion();
      if (!latest) throw new Error("The original file is no longer available in the workspace.");
      // The live text already contains everyone's edits, so saving on top of the newest version is safe.
      const response = await fetch(`${apiBase}/files/${encodeURIComponent(fileId)}`, { method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/octet-stream", "If-Match": latest.current_version_id }, body: result.bytes });
      if (!response.ok) {
        let detail = "";
        try { detail = (await response.json()).error || ""; } catch { /* Use the HTTP status below. */ }
        throw new Error(detail || `The server did not save the file (${response.status}).`);
      }
      const updated = await fetchCurrentFile();
      fileRecord = updated.metadata;
      originalVersionId = updated.metadata.current_version_id;
      await vault.putFile(fileId, { ...updated.metadata, pendingBytes: false, baselineVersionId: originalVersionId }, updated.bytes);
      message("A new encrypted file version was saved in the workspace.");
    }
  } catch (error) { message(error.message || "The file could not be saved.", true); }
  finally { ui.save.disabled = !canEdit || ui.format.value !== "source"; ui.save.textContent = "Save to Files"; }
}
async function initialize() {
  if (!workspaceId || !fileId) {
    ui.title.textContent = "File link is incomplete";
    message("Open the file editor from a file row in the workspace vault.", true);
    return;
  }
  ui.backFiles.href = `/files.html?workspaceId=${encodeURIComponent(workspaceId)}`;
  ui.backTools.href = `/tools.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}`;
  if (!/^[\w-]{1,80}$/.test(room)) { message("This file has an invalid workspace room link.", true); return; }
  try {
    vault = await openDeviceVault({ workspaceId });
    ui.local.textContent = "Local copy: saved on this device";

    let snapshot = null;
    let onlineError = null;
    if (navigator.onLine) {
      try { snapshot = await loadOnlineSession(); }
      catch (error) { onlineError = error; }
    }
    if (!snapshot) {
      const saved = savedRoleFromSnapshot(await vault.getWorkspace());
      if (!saved) throw onlineError || new Error("No cached workspace access is available. Open this file while connected once before editing it offline.");
      ({ user, workspace, role } = saved);
      canEdit = ["owner", "editor"].includes(role);
      ui.local.textContent = "Local copy: encrypted · offline";
    }
    updatePermissions();

    const cached = await vault.getFile(fileId);
    let source;
    if (navigator.onLine) {
      try { source = await fetchCurrentFile(); }
      catch (error) { if (!cached) throw error; source = cached; }
    } else {
      if (!cached) throw new Error("This file has not been saved for offline use on this device. Open it while connected and cache it first.");
      source = cached;
    }
    fileRecord = source.metadata;
    originalVersionId = source.metadata.baselineVersionId || source.metadata.current_version_id || null;
    imported = await importFileBytes(fileRecord.filename, source.bytes);
    ui.title.textContent = fileRecord.filename || imported.title || "Untitled file";
    ui.description.textContent = `${String(imported.kind).toUpperCase()} imported into SyncSpace · ${fileRecord.mime_type || "file"}`;
    ui.contentLabel.textContent = imported.kind === "spreadsheet" ? "First worksheet · tab-separated cells" : imported.kind === "presentation" ? "Slide text · separated by slide markers" : imported.kind === "pdf" ? "Extracted PDF text · edits rebuild a new PDF" : "Editable imported content";
    if (Array.isArray(imported.warnings) && imported.warnings.length) message(imported.warnings.join(" "));
    saveSourcePreview(source.bytes);
    if (!cached || (navigator.onLine && !cached.metadata?.pendingBytes && cached.metadata?.current_version_id !== fileRecord.current_version_id)) {
      await vault.putFile(fileId, { ...fileRecord, pendingBytes: false, baselineVersionId: fileRecord.current_version_id }, source.bytes);
    }

    doc = new Y.Doc();
    textModel = doc.getText(`file:${fileId}:content`);
    undoManager = new UndoManager([textModel], { trackedOrigins: new Set([LOCAL]), captureTimeout: 650 });
    undoManager.on("stack-item-added", updateUndo);
    undoManager.on("stack-item-popped", updateUndo);
    undoManager.on("stack-cleared", updateUndo);
    detachEncryptedPersistence = await vault.attachYjs(doc, `file-${fileId}`);
    bindEditor();
    ui.editor.value = textModel.toString();
    ui.editor.readOnly = !canEdit;
    updateCounts();
    ui.undo.disabled = !canEdit;
    ui.redo.disabled = !canEdit;
    ui.remove.disabled = !canEdit;
    ui.export.disabled = false;
    ui.save.disabled = !canEdit || ui.format.value !== "source";
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    provider = new WebsocketProvider(`${scheme}//${location.host}`, room, doc, { disableBc: true });
    provider.on("status", updateSync);
    provider.on("sync", updateSync);
    provider.on("connection-close", updateSync);
    provider.on("connection-error", updateSync);
    window.addEventListener("online", () => { updateSync(); void flushPendingSave().catch((error) => message(error.message, true)); });
    window.addEventListener("offline", updateSync);
    provider.awareness.setLocalStateField("user", { name: myName(), color: myColor() });
    provider.awareness.on("change", renderPresence);
    renderPresence();
    updateSync();
    if (navigator.onLine) await waitForSync(3000);
    seedIfEmpty();
    ui.editor.value = textModel.toString();
    updateCounts();
    if (navigator.onLine) void flushPendingSave().catch((error) => message(error.message, true));
  } catch (error) {
    ui.title.textContent = "Could not open this file";
    ui.local.textContent = "Local copy: unavailable";
    ui.local.className = "badge error";
    message(error.message || "The file editor could not start.", true);
  }
}
function cleanup() {
  if (destroyed) return;
  destroyed = true;
  if (originalObjectUrl) URL.revokeObjectURL(originalObjectUrl);
  if (undoManager) undoManager.destroy();
  provider?.destroy();
  if (typeof detachEncryptedPersistence === "function") void detachEncryptedPersistence();
  doc?.destroy();
  void vault?.close?.();
}
window.addEventListener("pagehide", cleanup, { once: true });
initialize();
