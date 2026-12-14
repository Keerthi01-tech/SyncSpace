const MAX_FILE_BYTES = 10 * 1024 * 1024;
const OFFLINE_QUEUE_DB = "syncspace-offline-file-uploads-v1";
const OFFLINE_QUEUE_STORE = "pending";
const query = new URLSearchParams(window.location.search);
const workspaceId = query.get("workspaceId");
const apiBase = `/api/workspaces/${encodeURIComponent(workspaceId || "")}`;
const state = {
  user: null,
  workspace: null,
  role: "viewer",
  files: [],
  activeFile: null,
  busy: false,
  flushingQueue: false,
};
let offlineQueueDbPromise = null;

const elements = {
  backLink: document.getElementById("back-link"),
  workspaceBackLink: document.getElementById("workspace-back-link"),
  userName: document.getElementById("user-name"),
  workspaceName: document.getElementById("workspace-name"),
  roleChip: document.getElementById("role-chip"),
  notice: document.getElementById("notice"),
  dropzone: document.getElementById("dropzone"),
  chooseFiles: document.getElementById("choose-files"),
  fileInput: document.getElementById("file-input"),
  searchInput: document.getElementById("search-input"),
  fileCount: document.getElementById("file-count"),
  fileContent: document.getElementById("file-content"),
  previewDialog: document.getElementById("preview-dialog"),
  closePreview: document.getElementById("close-preview"),
  previewTitle: document.getElementById("preview-title"),
  previewSubtitle: document.getElementById("preview-subtitle"),
  previewBody: document.getElementById("preview-body"),
  editDialog: document.getElementById("edit-dialog"),
  editTitle: document.getElementById("edit-title"),
  editText: document.getElementById("edit-text"),
  saveEdit: document.getElementById("save-edit"),
  closeEdit: document.getElementById("close-edit"),
  cancelEdit: document.getElementById("cancel-edit"),
};

function showNotice(message, kind = "info") {
  elements.notice.textContent = message;
  elements.notice.className = `notice show${kind === "error" ? " error" : kind === "success" ? " success" : ""}`;
}

function hideNotice() {
  elements.notice.textContent = "";
  elements.notice.className = "notice";
}

function redirectToAuth() {
  window.location.assign("/auth.html");
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    credentials: "same-origin",
    ...options,
  });
  if (response.status === 401) {
    redirectToAuth();
    throw new Error("Your session has expired. Redirecting to sign in…");
  }
  if (!response.ok) {
    let detail = "";
    try {
      const payload = await response.json();
      detail = payload?.error || payload?.message || "";
    } catch {
      // A non-JSON response has no safe, useful error detail.
    }
    throw new Error(detail || `Request failed (${response.status}).`);
  }
  return response;
}

async function requestJson(url, options) {
  const response = await request(url, options);
  return response.json();
}

function openOfflineQueueDb() {
  if (offlineQueueDbPromise) return offlineQueueDbPromise;
  offlineQueueDbPromise = new Promise((resolve, reject) => {
    const open = indexedDB.open(OFFLINE_QUEUE_DB, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(OFFLINE_QUEUE_STORE)) {
        const store = db.createObjectStore(OFFLINE_QUEUE_STORE, { keyPath: "id" });
        store.createIndex("workspaceId", "workspaceId", { unique: false });
      }
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error || new Error("Offline upload storage could not be opened."));
    open.onblocked = () => reject(new Error("Offline upload storage is blocked by another tab."));
  });
  return offlineQueueDbPromise;
}

function offlineUploadId() {
  return globalThis.crypto?.randomUUID?.() || `upload-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function queueOfflineFile(file) {
  if (!("indexedDB" in window)) throw new Error("This browser does not support saving uploads for offline retry.");
  try { await navigator.storage?.persist?.(); } catch { /* Best-effort request for persistent browser storage. */ }
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  if (estimate?.quota && estimate.quota - (estimate.usage || 0) < file.size + 1024 * 1024) {
    throw new Error("There is not enough browser storage space to queue this file offline.");
  }
  const db = await openOfflineQueueDb();
  const item = {
    id: offlineUploadId(),
    workspaceId: String(workspaceId),
    ownerUserId: String(state.user?.user_id || ""),
    filename: String(file.name || "file"),
    mimeType: file.type || "application/octet-stream",
    blob: file,
    queuedAt: new Date().toISOString(),
  };
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(OFFLINE_QUEUE_STORE, "readwrite");
    transaction.objectStore(OFFLINE_QUEUE_STORE).put(item);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error("The file could not be saved for offline upload."));
    transaction.onabort = () => reject(transaction.error || new Error("The offline upload save was cancelled."));
  });
}

async function getQueuedUploads() {
  const db = await openOfflineQueueDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(OFFLINE_QUEUE_STORE, "readonly");
    const get = transaction.objectStore(OFFLINE_QUEUE_STORE).index("workspaceId").getAll(String(workspaceId));
    get.onsuccess = () => {
      const activeUserId = String(state.user?.user_id || "");
      resolve((get.result || []).filter((item) => activeUserId && String(item.ownerUserId || "") === activeUserId));
    };
    get.onerror = () => reject(get.error || new Error("Queued uploads could not be listed."));
  });
}

async function removeQueuedUpload(id) {
  const db = await openOfflineQueueDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(OFFLINE_QUEUE_STORE, "readwrite");
    transaction.objectStore(OFFLINE_QUEUE_STORE).delete(id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error("The uploaded file could not be removed from the local queue."));
  });
}

function uploadRequest(filename, mimeType, blob) {
  return request(`${apiBase}/files`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent(filename),
      "X-File-Type": mimeType || "application/octet-stream",
    },
    body: blob,
  });
}

function setRole(role) {
  state.role = String(role || "viewer").toLowerCase();
  const readableRole = state.role.replaceAll("_", " ");
  elements.roleChip.textContent = `${readableRole} access`;
  elements.roleChip.hidden = false;
  const canManage = state.role !== "viewer";
  elements.chooseFiles.disabled = !canManage;
  elements.fileInput.disabled = !canManage;
  elements.dropzone.setAttribute("aria-disabled", String(!canManage));
  if (!canManage) {
    elements.dropzone.title = "Viewers can browse files but cannot upload or manage them.";
    showNotice("Viewer access is read-only. Ask the workspace Owner to change your role to Editor before uploading files.", "error");
  } else {
    elements.dropzone.removeAttribute("title");
  }
}

function text(parent, tagName, className, value) {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  node.textContent = value;
  parent.append(node);
  return node;
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "Size unavailable";
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size < 10 ? size.toFixed(1) : Math.round(size)} ${units[unit]}`;
}

function formatDate(value) {
  if (!value) return "Date unavailable";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Date unavailable";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function fileKind(file) {
  const mime = String(file.mime_type || "").toLowerCase();
  const extension = String(file.filename || "").split(".").pop().toLowerCase();
  if (mime.startsWith("image/")) return { label: extension.slice(0, 4) || "IMG", className: "image" };
  if (mime === "application/pdf" || extension === "pdf") return { label: "PDF", className: "pdf" };
  if (["zip", "gz", "rar", "7z", "tar"].includes(extension)) return { label: "ZIP", className: "archive" };
  if (["doc", "docx", "odt", "txt", "md", "rtf"].includes(extension)) return { label: extension.slice(0, 4).toUpperCase(), className: "" };
  if (["xls", "xlsx", "csv"].includes(extension)) return { label: extension.slice(0, 4).toUpperCase(), className: "image" };
  return { label: extension && extension !== String(file.filename || "").toLowerCase() ? extension.slice(0, 4).toUpperCase() : "FILE", className: "" };
}

function isEditableTextFile(file) {
  const extension = String(file.filename || "").split(".").pop().toLowerCase();
  return ["txt", "md", "csv", "log", "json"].includes(extension);
}

function actionButton(label, className, onClick, title) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `icon-btn ${className || ""}`.trim();
  button.textContent = label;
  if (title) button.title = title;
  button.addEventListener("click", onClick);
  return button;
}

function renderFiles() {
  const needle = elements.searchInput.value.trim().toLocaleLowerCase();
  const filtered = state.files.filter((file) => String(file.filename || "").toLocaleLowerCase().includes(needle));
  elements.fileCount.textContent = String(state.files.length);
  elements.fileContent.replaceChildren();

  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const icon = text(empty, "div", "empty-illustration", needle ? "⌕" : "＋");
    icon.setAttribute("aria-hidden", "true");
    text(empty, "h3", "empty-title", needle ? "No files found" : "This vault is ready when you are");
    text(empty, "p", "empty-copy", needle ? "Try another search term, or clear the search to see every file." : "Add the first project file and it will be available here for your workspace.");
    elements.fileContent.append(empty);
    return;
  }

  const wrap = document.createElement("div");
  wrap.className = "file-table-wrap";
  const table = document.createElement("table");
  table.className = "file-table";
  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");
  ["File", "Added by", "Last updated", "Size", ""].forEach((label) => {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headerRow.append(th);
  });
  thead.append(headerRow);
  table.append(thead);
  const tbody = document.createElement("tbody");

  for (const file of filtered) {
    const row = document.createElement("tr");
    const nameCell = document.createElement("td");
    nameCell.className = "file-col-name";
    const info = document.createElement("div");
    info.className = "file-info";
    const kind = fileKind(file);
    const kindIcon = text(info, "span", `file-type-icon ${kind.className}`, kind.label);
    kindIcon.setAttribute("aria-hidden", "true");
    const meta = document.createElement("div");
    meta.className = "file-meta";
    const filename = text(meta, "span", "filename", file.filename || "Untitled file");
    filename.title = file.filename || "Untitled file";
    text(meta, "span", "file-sub", `${String(file.mime_type || "File")} · ${isEditableTextFile(file) ? "text editor available" : "Edit action available · format support varies"}`);
    info.append(meta);
    nameCell.append(info);
    row.append(nameCell);

    const owner = document.createElement("td");
    owner.className = "muted-cell";
    owner.textContent = file.created_by_name || "Workspace member";
    row.append(owner);

    const date = document.createElement("td");
    date.className = "muted-cell";
    date.textContent = formatDate(file.created_at_utc);
    row.append(date);

    const size = document.createElement("td");
    size.className = "muted-cell";
    size.textContent = formatBytes(file.size_bytes);
    row.append(size);

    const actions = document.createElement("td");
    const actionGroup = document.createElement("div");
    actionGroup.className = "row-actions";
    actionGroup.append(actionButton("View", "file-action-btn", () => previewFile(file), "Open a safe read-only preview when this file type is supported"));
    if (state.role !== "viewer") {
      actionGroup.append(actionButton("Edit", "file-action-btn", () => editFile(file), isEditableTextFile(file) ? "Edit this text file and save a new encrypted version" : "Check whether this format can be edited safely in SyncSpace"));
    }
    actionGroup.append(actionButton("Download", "", () => downloadVersion(file, file.current_version_id), "Download the latest version"));
    if (state.role !== "viewer") {
      actionGroup.append(actionButton("Delete", "danger-btn", () => deleteFile(file), "Delete this file"));
    }
    actions.append(actionGroup);
    row.append(actions);
    tbody.append(row);
  }
  table.append(tbody);
  wrap.append(table);
  elements.fileContent.append(wrap);
}

async function loadFiles() {
  const data = await requestJson(`${apiBase}/files`);
  state.files = Array.isArray(data.files) ? data.files : [];
  renderFiles();
}

function parseFilenameFromHeader(header) {
  if (!header) return "";
  const encoded = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (encoded) {
    try { return decodeURIComponent(encoded[1].replace(/^"|"$/g, "")); } catch { return ""; }
  }
  const plain = header.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1] : "";
}

async function downloadVersion(file, versionId) {
  if (!versionId) {
    showNotice("A downloadable version is not available for this file yet.", "error");
    return;
  }
  hideNotice();
  try {
    const response = await request(`${apiBase}/files/${encodeURIComponent(file.file_id)}/versions/${encodeURIComponent(versionId)}`);
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = parseFilenameFromHeader(response.headers.get("content-disposition")) || file.filename || "download";
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  } catch (error) {
    showNotice(error.message || "The file could not be downloaded.", "error");
  }
}

function previewKind(file) {
  const extension = String(file.filename || "").split(".").pop().toLowerCase();
  const mime = String(file.mime_type || "").toLowerCase().split(";")[0].trim();
  if (mime === "application/pdf" || extension === "pdf") return "pdf";
  if (["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"].includes(mime)) return "image";
  if (["txt", "md", "csv", "log", "json"].includes(extension)) return "text";
  return "unsupported";
}

let previewObjectUrl = null;
async function previewFile(file) {
  elements.previewTitle.textContent = file.filename || "File preview";
  elements.previewSubtitle.textContent = "Read-only preview · latest saved version";
  elements.previewBody.replaceChildren();
  const loading = document.createElement("p");
  loading.className = "preview-message";
  loading.textContent = "Loading preview…";
  elements.previewBody.append(loading);
  if (!elements.previewDialog.open) elements.previewDialog.showModal();
  if (!file.current_version_id) {
    loading.textContent = "No saved version is available to preview.";
    return;
  }
  try {
    const response = await request(`${apiBase}/files/${encodeURIComponent(file.file_id)}/versions/${encodeURIComponent(file.current_version_id)}`);
    const blob = await response.blob();
    elements.previewBody.replaceChildren();
    const kind = previewKind(file);
    if (kind === "pdf") {
      previewObjectUrl = URL.createObjectURL(new Blob([blob], { type: "application/pdf" }));
      const embed = document.createElement("embed");
      embed.className = "preview-frame";
      embed.type = "application/pdf";
      embed.title = `PDF preview: ${file.filename || "file"}`;
      embed.src = previewObjectUrl;
      const fallback = document.createElement("a");
      fallback.className = "secondary-btn";
      fallback.href = previewObjectUrl;
      fallback.target = "_blank";
      fallback.rel = "noopener noreferrer";
      fallback.textContent = "Open PDF in a new tab if the preview is blocked";
      elements.previewBody.append(fallback, embed);
    } else if (kind === "image") {
      previewObjectUrl = URL.createObjectURL(blob);
      const image = document.createElement("img");
      image.className = "preview-image";
      image.alt = file.filename || "Uploaded image";
      image.src = previewObjectUrl;
      elements.previewBody.append(image);
    } else if (kind === "text") {
      const pre = document.createElement("pre");
      pre.className = "preview-text";
      pre.textContent = await blob.text();
      elements.previewBody.append(pre);
    } else {
      const message = document.createElement("p");
      message.className = "preview-message";
      message.textContent = "A safe in-browser preview is not available for this format yet. Use Download to open it with an application on your device.";
      elements.previewBody.append(message);
    }
  } catch (error) {
    elements.previewBody.replaceChildren();
    const message = document.createElement("p");
    message.className = "preview-message";
    message.textContent = error.message || "The file preview could not be loaded.";
    elements.previewBody.append(message);
  }
}

async function editFile(file) {
  if (state.role === "viewer") {
    showNotice("Viewer access is read-only. Ask the workspace Owner for Editor access to edit files.", "error");
    return;
  }
  if (!isEditableTextFile(file)) {
    const extension = String(file.filename || "").split(".").pop().toUpperCase() || "this";
    showNotice(`SyncSpace cannot safely edit ${extension} files in the Files vault yet. The in-app file editor currently supports TXT, MD, CSV, JSON, and LOG. Download this file to edit it in its native application; Word, Excel, PowerPoint, and PDF editing requires a format-specific editor.`, "error");
    return;
  }
  if (!file.current_version_id) { showNotice("No saved file content is available to edit.", "error"); return; }
  elements.editTitle.textContent = `Edit ${file.filename || "text file"}`;
  elements.editText.value = "";
  elements.saveEdit.disabled = true;
  elements.saveEdit.textContent = "Loading…";
  if (!elements.editDialog.open) elements.editDialog.showModal();
  try {
    const response = await request(`${apiBase}/files/${encodeURIComponent(file.file_id)}/versions/${encodeURIComponent(file.current_version_id)}`);
    const blob = await response.blob();
    if (blob.size > 5 * 1024 * 1024) throw new Error("Text editing is limited to 5 MB for browser responsiveness.");
    elements.editText.value = await blob.text();
    state.activeFile = file;
    elements.saveEdit.disabled = false;
    elements.saveEdit.textContent = "Save changes";
  } catch (error) {
    elements.editDialog.close();
    showNotice(error.message || "This file could not be opened in the text editor.", "error");
  }
}

async function saveEditedFile() {
  const file = state.activeFile;
  if (!file || state.role === "viewer") return;
  const bytes = new TextEncoder().encode(elements.editText.value);
  if (bytes.byteLength > MAX_FILE_BYTES) { showNotice("The edited file exceeds the 10 MB limit.", "error"); return; }
  elements.saveEdit.disabled = true;
  elements.saveEdit.textContent = "Saving…";
  try {
    await request(`${apiBase}/files/${encodeURIComponent(file.file_id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
    });
    elements.editDialog.close();
    showNotice("Saved as a new encrypted file version.", "success");
    await loadFiles();
  } catch (error) {
    showNotice(error.message || "The edited file could not be saved.", "error");
  } finally {
    elements.saveEdit.disabled = false;
    elements.saveEdit.textContent = "Save changes";
  }
}

function clearPreview() {
  if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
  previewObjectUrl = null;
  elements.previewBody.replaceChildren();
}

async function deleteFile(file) {
  if (state.role === "viewer") return;
  const confirmed = window.confirm(`Delete “${file.filename || "this file"}”? This cannot be undone.`);
  if (!confirmed) return;
  hideNotice();
  try {
    await request(`${apiBase}/files/${encodeURIComponent(file.file_id)}`, { method: "DELETE" });
    showNotice("File deleted.", "success");
    if (state.activeFile?.file_id === file.file_id && elements.editDialog.open) elements.editDialog.close();
    await loadFiles();
  } catch (error) {
    showNotice(error.message || "The file could not be deleted.", "error");
  }
}

async function flushQueuedUploads() {
  if (!workspaceId || !navigator.onLine || state.role === "viewer" || state.busy || state.flushingQueue) return;
  state.flushingQueue = true;
  state.busy = true;
  elements.chooseFiles.disabled = true;
  elements.fileInput.disabled = true;
  let uploaded = 0;
  let failure = "";
  try {
    const queued = await getQueuedUploads();
    queued.sort((left, right) => String(left.queuedAt).localeCompare(String(right.queuedAt)));
    for (const item of queued) {
      if (!navigator.onLine) break;
      showNotice(`Uploading saved offline file: ${item.filename}`);
      try {
        await uploadRequest(item.filename, item.mimeType, item.blob);
        await removeQueuedUpload(item.id);
        uploaded += 1;
      } catch (error) {
        failure = `${item.filename}: ${error.message || "upload failed"}`;
        break;
      }
    }
  } catch (error) {
    failure = error.message || "Offline uploads could not be read from this browser.";
  } finally {
    state.flushingQueue = false;
    state.busy = false;
    elements.chooseFiles.disabled = state.role === "viewer";
    elements.fileInput.disabled = state.role === "viewer";
  }
  if (uploaded) {
    try { await loadFiles(); } catch { /* The uploaded data is saved; the list can refresh next time. */ }
  }
  let remaining = 0;
  try { remaining = (await getQueuedUploads()).length; } catch { /* Keep the upload result visible. */ }
  if (failure) showNotice(`${uploaded ? `${uploaded} queued file${uploaded === 1 ? "" : "s"} uploaded. ` : ""}${failure}`, "error");
  else if (remaining) showNotice(`${remaining} file${remaining === 1 ? "" : "s"} remain saved on this device and will retry when connected.`, "info");
  else if (uploaded) showNotice(`${uploaded} offline file${uploaded === 1 ? "" : "s"} uploaded successfully.`, "success");
}

async function uploadFiles(fileList) {
  if (state.role === "viewer" || state.busy) return;
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const oversized = files.filter((file) => file.size > MAX_FILE_BYTES);
  if (oversized.length) {
    const names = oversized.map((file) => file.name).join(", ");
    showNotice(`${names} exceeds the 10 MB per-file limit. No files from this selection were uploaded.`, "error");
    return;
  }
  state.busy = true;
  elements.chooseFiles.disabled = true;
  elements.fileInput.disabled = true;
  hideNotice();
  let succeeded = 0;
  let queued = 0;
  const failures = [];
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (!navigator.onLine) {
      try {
        await queueOfflineFile(file);
        queued += 1;
      } catch (error) {
        failures.push(`${file.name}: ${error.message || "could not save offline"}`);
      }
      continue;
    }
    showNotice(`Uploading ${index + 1} of ${files.length}: ${file.name}`);
    try {
      await uploadRequest(file.name, file.type || "application/octet-stream", file);
      succeeded += 1;
    } catch (error) {
      if (error instanceof TypeError || !navigator.onLine) {
        try {
          await queueOfflineFile(file);
          queued += 1;
        } catch (queueError) {
          failures.push(`${file.name}: upload interrupted; ${queueError.message || "offline save failed"}`);
        }
      } else {
        failures.push(`${file.name}: ${error.message || "upload failed"}`);
      }
      if (window.location.pathname === "/auth.html") break;
    }
  }
  state.busy = false;
  elements.chooseFiles.disabled = state.role === "viewer";
  elements.fileInput.disabled = state.role === "viewer";
  elements.fileInput.value = "";
  if (navigator.onLine && succeeded) {
    try { await loadFiles(); } catch (error) { failures.push(error.message || "The file list could not be refreshed."); }
  }
  const parts = [];
  if (succeeded) parts.push(`${succeeded} file${succeeded === 1 ? "" : "s"} uploaded`);
  if (queued) parts.push(`${queued} file${queued === 1 ? "" : "s"} saved on this device for upload when reconnected`);
  if (failures.length) parts.push(failures.join(" · "));
  showNotice(parts.join(". ") || "No files were uploaded.", failures.length ? "error" : queued ? "info" : "success");
}

function setLoadingError(message) {
  elements.fileContent.replaceChildren();
  const stateNode = document.createElement("div");
  stateNode.className = "empty-state";
  text(stateNode, "div", "empty-illustration", "!");
  text(stateNode, "h3", "empty-title", "We couldn't open this vault");
  text(stateNode, "p", "empty-copy", message);
  elements.fileContent.append(stateNode);
}

async function initialize() {
  if (workspaceId) {
    const room = workspaceId.replace(/^SYNC_/, "");
    elements.backLink.href = `/tools.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}`;
    elements.workspaceBackLink.href = `/workspace.html?workspaceId=${encodeURIComponent(workspaceId)}`;
  }
  if (!workspaceId) {
    elements.workspaceName.textContent = "Workspace not selected";
    setLoadingError("Open the file vault from a workspace link that includes a workspaceId.");
    elements.chooseFiles.disabled = true;
    elements.fileInput.disabled = true;
    return;
  }

  try {
    const meData = await requestJson("/api/auth/me");
    state.user = meData.user || null;
    elements.userName.textContent = state.user?.display_name || state.user?.email || "Workspace member";

    const workspaceData = await requestJson(`${apiBase}`);
    state.workspace = workspaceData.workspace || null;
    elements.workspaceName.textContent = state.workspace?.workspace_name || "Workspace";
    const membership = Array.isArray(state.workspace?.members)
      ? state.workspace.members.find((member) => String(member.user_id) === String(state.user?.user_id))
      : null;
    setRole(membership?.member_role || state.workspace?.member_role || state.workspace?.memberRole || "viewer");
    await loadFiles();
    if (navigator.onLine) await flushQueuedUploads();
  } catch (error) {
    if (window.location.pathname === "/auth.html") return;
    showNotice(error.message || "The workspace could not be loaded. Please try again.", "error");
    setLoadingError(error.message || "The workspace could not be loaded. Please try again.");
  }
}

elements.chooseFiles.addEventListener("click", () => {
  if (state.role !== "viewer") elements.fileInput.click();
});
elements.fileInput.addEventListener("change", (event) => uploadFiles(event.currentTarget.files));
window.addEventListener("online", () => { void flushQueuedUploads(); });
elements.searchInput.addEventListener("input", renderFiles);
elements.closePreview.addEventListener("click", () => elements.previewDialog.close());
elements.closeEdit.addEventListener("click", () => elements.editDialog.close());
elements.cancelEdit.addEventListener("click", () => elements.editDialog.close());
elements.saveEdit.addEventListener("click", saveEditedFile);
elements.previewDialog.addEventListener("close", clearPreview);
elements.previewDialog.addEventListener("click", (event) => {
  if (event.target === elements.previewDialog) elements.previewDialog.close();
});
elements.editDialog.addEventListener("click", (event) => {
  if (event.target === elements.editDialog) elements.editDialog.close();
});
elements.dropzone.addEventListener("dragover", (event) => {
  event.preventDefault();
  if (state.role !== "viewer" && !state.busy) elements.dropzone.classList.add("drag-over");
});
elements.dropzone.addEventListener("dragleave", (event) => {
  if (!elements.dropzone.contains(event.relatedTarget)) elements.dropzone.classList.remove("drag-over");
});
elements.dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  elements.dropzone.classList.remove("drag-over");
  uploadFiles(event.dataTransfer?.files);
});

initialize();
