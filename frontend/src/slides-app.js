import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { IndexeddbPersistence } from "y-indexeddb";
import { jsPDF } from "jspdf";

const LOCAL = {};
const SEED = {};
const params = new URLSearchParams(location.search);
const workspaceId = params.get("workspaceId") || "";
const room = params.get("room") || "";
const requestedPresentationId = params.get("presentationId") || "default";
const presentationId = /^[\w.-]{1,100}$/.test(requestedPresentationId) ? requestedPresentationId : "default";
const $ = (id) => document.getElementById(id);
const ui = {
  deckName: $("deck-name"), back: $("back-link"), brand: $("brand-link"), sync: $("sync-status"), syncLabel: $("sync-label"),
  message: $("page-message"), list: $("slide-list"), count: $("slide-count"), label: $("slide-label"), attribution: $("slide-attribution"), permission: $("permission-badge"),
  canvas: $("slide-canvas"), eyebrow: $("slide-eyebrow"), title: $("slide-title"), body: $("slide-body"), footer: $("slide-footer"),
  add: $("add-slide"), duplicate: $("duplicate-slide"), remove: $("delete-slide"), theme: $("theme-select"), undo: $("undo-button"), redo: $("redo-button"), pdf: $("export-pdf"),
};
const themes = {
  violet: { name: "Violet Studio", bg: [248, 247, 255], ink: [38, 39, 62], muted: [89, 91, 117], accent: [96, 79, 198] },
  midnight: { name: "Midnight", bg: [23, 27, 43], ink: [246, 245, 255], muted: [197, 202, 221], accent: [168, 154, 255] },
  ocean: { name: "Ocean", bg: [234, 246, 247], ink: [21, 53, 62], muted: [76, 110, 118], accent: [7, 139, 145] },
  forest: { name: "Forest", bg: [238, 244, 237], ink: [33, 57, 42], muted: [99, 117, 102], accent: [57, 134, 94] },
  sunset: { name: "Warm Sunset", bg: [255, 243, 233], ink: [66, 45, 50], muted: [121, 94, 92], accent: [214, 106, 69] },
  minimal: { name: "Paper Minimal", bg: [255, 255, 255], ink: [34, 34, 34], muted: [102, 102, 102], accent: [38, 38, 38] },
};
const starterSlides = [
  { eyebrow: "SYNCSPACE · TEAM STORY", title: "Make the next idea matter.", body: "A clear story for the people building what comes next.\n\nShare the signal, align on the work, and leave with a decision.", layout: "cover" },
  { eyebrow: "01 · THE OPPORTUNITY", title: "Start with the signal", body: "The strongest teams turn complexity into a shared point of view.\n\n• What changed\n• Why it matters now\n• The opportunity in front of us", layout: "content" },
  { eyebrow: "02 · THE APPROACH", title: "Make the work visible", body: "Bring the important pieces into one room: the goal, the people, and the next milestone.\n\nClarity creates momentum—and momentum makes better work possible.", layout: "content" },
  { eyebrow: "03 · THE NEXT STEP", title: "Close with a decision", body: "Name the owner. Agree on the first action. Set a date to learn what worked.\n\nThen keep the conversation moving together.", layout: "content" },
];

let user = null;
let workspace = null;
let role = "viewer";
let canEdit = false;
let doc = null;
let slideOrder = null;
let slides = null;
let meta = null;
let provider = null;
let persistence = null;
let persistenceReady = false;
let synced = false;
let undoManager = null;
let currentSlideId = null;
let manualOffline = false;
let destroyed = false;
let observerTimer = null;
let lastInputAt = 0;
const removers = [];

function showMessage(text, kind = "info") {
  ui.message.textContent = text;
  ui.message.classList.toggle("visible", Boolean(text));
  ui.message.classList.toggle("error", kind === "error");
}
function authRedirect() { location.assign("/auth.html?mode=login"); }
async function apiGet(path) {
  const response = await fetch(path, { method: "GET", credentials: "same-origin", headers: { Accept: "application/json" }, cache: "no-store" });
  if (response.status === 401) { authRedirect(); throw new Error("Authentication required"); }
  if (!response.ok) {
    let detail = `Request failed (${response.status})`;
    try { const body = await response.json(); detail = body.error || body.message || detail; } catch { /* Keep the status fallback. */ }
    throw new Error(detail);
  }
  return response.json();
}
function userIdOf(value) { return value?.user_id ?? value?.userId ?? value?.id ?? ""; }
function selectWorkspaceRole(ws, currentUser) {
  const members = Array.isArray(ws.members) ? ws.members : null;
  const currentId = String(userIdOf(currentUser));
  let member = null;
  if (members) {
    member = members.find((entry) => String(userIdOf(entry)) === currentId) || null;
    if (!member) throw new Error("Your account is not listed as a member of this workspace.");
  }
  const candidate = member?.member_role || member?.role || ws.member_role || ws.memberRole || ws.current_user_role || ws.currentUserRole;
  const normalized = String(candidate || "").toLowerCase();
  if (!["owner", "editor", "viewer"].includes(normalized)) throw new Error("Your workspace membership role could not be verified.");
  return normalized;
}
function workspaceTitle(ws) { return ws.workspace_name || ws.workspaceName || ws.name || `Workspace ${workspaceId}`; }
function displayName() { return user?.display_name || user?.name || user?.email || "Team member"; }
function validRoom(value) { return /^[\w-]{1,80}$/.test(value); }
function setSync(state, label) {
  ui.sync.className = `status ${state}`;
  ui.syncLabel.textContent = label;
}
function updateSync() {
  if (!provider) return;
  if (manualOffline || !navigator.onLine) setSync("offline", persistenceReady ? "Offline · saved locally" : "Offline · saving locally");
  else if (provider.wsconnected && provider.synced) setSync("online", "Online · synced");
  else if (provider.wsconnected) setSync("", "Connected · syncing");
  else setSync("", "Reconnecting · local copy safe");
}
function updateUndoButtons() {
  if (!undoManager) return;
  ui.undo.disabled = !canEdit || undoManager.undoStack.length === 0;
  ui.redo.disabled = !canEdit || undoManager.redoStack.length === 0;
}
function orderedIds() { return slideOrder ? [...new Set(slideOrder.toArray().map(String))] : []; }
function getSlide(id = currentSlideId) {
  const slide = id ? slides?.get(id) : null;
  return slide instanceof Y.Map ? slide : null;
}
function getText(slide, field) {
  const value = slide?.get(field);
  return value instanceof Y.Text ? value.toString() : "";
}
function safeText(value) { return typeof value === "string" ? value : ""; }
function localStamp(slide, field) {
  if (!slide || !user) return;
  slide.set(`${field}Editor`, displayName());
  slide.set(`${field}EditedAt`, new Date().toISOString());
}
function attribution(slide) {
  if (!slide) return "No edit history yet";
  const name = safeText(slide.get("lastEditor")) || safeText(slide.get("titleEditor")) || safeText(slide.get("bodyEditor"));
  const timestamp = safeText(slide.get("lastEditedAt")) || safeText(slide.get("titleEditedAt")) || safeText(slide.get("bodyEditedAt"));
  if (!name && !timestamp) return "No edit history yet";
  const date = timestamp ? new Date(timestamp) : null;
  const when = date && Number.isFinite(date.getTime()) ? date.toLocaleString() : timestamp || "time unavailable";
  return `Last edited by ${name || "a collaborator"} · ${when}`;
}
function slidePreviewTheme(themeName) {
  const presets = {
    violet: ["#f8f7ff", "#292741", "#695ac5"], midnight: ["#171b2b", "#f6f5ff", "#a89aff"], ocean: ["#eaf6f7", "#15353e", "#078b91"],
    forest: ["#eef4ed", "#21392a", "#39865e"], sunset: ["#fff3e9", "#422d32", "#d66a45"], minimal: ["#fff", "#222", "#262626"],
  };
  return presets[themeName] || presets.violet;
}
function createReorderButton(label, delta, index, total) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "reorder";
  button.textContent = delta < 0 ? "↑" : "↓";
  button.disabled = !canEdit || index + delta < 0 || index + delta >= total;
  button.setAttribute("aria-label", `${delta < 0 ? "Move" : "Move"} ${label} ${delta < 0 ? "up" : "down"}`);
  button.title = button.getAttribute("aria-label");
  button.addEventListener("click", () => moveSlide(label, delta));
  return button;
}
function renderSidebar() {
  const ids = orderedIds();
  ui.list.replaceChildren();
  ui.count.textContent = `${ids.length} ${ids.length === 1 ? "slide" : "slides"}`;
  ids.forEach((id, index) => {
    const slide = getSlide(id);
    const row = document.createElement("div");
    row.className = "slide-row";
    const number = document.createElement("span");
    number.className = "slide-index";
    number.textContent = String(index + 1);
    number.setAttribute("aria-hidden", "true");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "slide-thumb";
    button.setAttribute("aria-current", String(id === currentSlideId));
    button.setAttribute("aria-label", `Go to slide ${index + 1}: ${getText(slide, "title") || "Untitled slide"}`);
    button.title = attribution(slide);
    const [bg, ink, accent] = slidePreviewTheme(safeText(meta?.get("theme")));
    button.style.setProperty("--thumb-bg", bg);
    button.style.setProperty("--thumb-ink", ink);
    button.style.setProperty("--thumb-muted", accent);
    const title = document.createElement("strong");
    title.textContent = getText(slide, "title") || "Untitled slide";
    const preview = document.createElement("span");
    preview.textContent = getText(slide, "body").replace(/\s+/g, " ").trim() || "Add supporting text";
    button.append(title, preview);
    button.addEventListener("click", () => selectSlide(id));
    const actions = document.createElement("div");
    actions.className = "slide-actions";
    actions.append(createReorderButton(id, -1, index, ids.length), createReorderButton(id, 1, index, ids.length));
    row.append(number, button, actions);
    ui.list.append(row);
  });
  ui.label.textContent = ids.length ? `Slide ${Math.max(1, ids.indexOf(currentSlideId) + 1)} of ${ids.length}` : "No slides yet";
  const empty = ids.length === 0;
  ui.duplicate.disabled = !canEdit || empty;
  ui.remove.disabled = !canEdit || ids.length <= 1;
  ui.add.disabled = !canEdit;
}
function renderCurrentSlide() {
  const slide = getSlide();
  const ids = orderedIds();
  if (!slide) {
    ui.title.value = "";
    ui.body.value = "";
    ui.title.disabled = true;
    ui.body.disabled = true;
    ui.canvas.dataset.layout = "content";
    ui.eyebrow.textContent = "PRESENTATION";
    ui.footer.textContent = "SyncSpace";
    ui.attribution.textContent = "No slide selected";
    ui.title.placeholder = ids.length ? "Slide unavailable" : "Add a slide to begin";
    return;
  }
  ui.title.disabled = !canEdit;
  ui.body.disabled = !canEdit;
  if (document.activeElement !== ui.title) ui.title.value = getText(slide, "title");
  if (document.activeElement !== ui.body) ui.body.value = getText(slide, "body");
  ui.canvas.dataset.layout = safeText(slide.get("layout")) || "content";
  ui.eyebrow.textContent = safeText(slide.get("eyebrow")) || "SYNCSPACE PRESENTATION";
  ui.footer.textContent = `SyncSpace · ${Math.max(1, ids.indexOf(currentSlideId) + 1)}`;
  ui.title.setAttribute("aria-label", `Slide ${Math.max(1, ids.indexOf(currentSlideId) + 1)} title`);
  ui.body.setAttribute("aria-label", `Slide ${Math.max(1, ids.indexOf(currentSlideId) + 1)} body`);
  ui.attribution.textContent = attribution(slide);
  ui.attribution.title = attribution(slide);
  ui.title.title = attribution(slide);
  ui.body.title = attribution(slide);
  const theme = safeText(meta?.get("theme")) || "violet";
  ui.canvas.dataset.theme = themes[theme] ? theme : "violet";
  ui.theme.value = themes[theme] ? theme : "violet";
}
function renderAll() {
  const ids = orderedIds();
  if (currentSlideId && !ids.includes(currentSlideId)) currentSlideId = ids[0] || null;
  if (!currentSlideId && ids.length) currentSlideId = ids[0];
  renderSidebar();
  renderCurrentSlide();
  updateUndoButtons();
}
function scheduleRender() {
  if (observerTimer !== null) return;
  observerTimer = window.setTimeout(() => {
    observerTimer = null;
    if (!destroyed) renderAll();
  }, 20);
}
function selectSlide(id) {
  if (!orderedIds().includes(id)) return;
  currentSlideId = id;
  renderAll();
  ui.title.focus({ preventScroll: true });
}
function updateYText(text, nextValue) {
  const oldValue = text.toString();
  if (oldValue === nextValue) return;
  let start = 0;
  const maxPrefix = Math.min(oldValue.length, nextValue.length);
  while (start < maxPrefix && oldValue[start] === nextValue[start]) start += 1;
  let suffix = 0;
  while (suffix < oldValue.length - start && suffix < nextValue.length - start && oldValue[oldValue.length - 1 - suffix] === nextValue[nextValue.length - 1 - suffix]) suffix += 1;
  const deleteCount = oldValue.length - start - suffix;
  const insertText = nextValue.slice(start, nextValue.length - suffix);
  if (deleteCount) text.delete(start, deleteCount);
  if (insertText) text.insert(start, insertText);
}
function editField(field, nextValue) {
  if (!canEdit || !doc) return;
  const slide = getSlide();
  const text = slide?.get(field);
  if (!(text instanceof Y.Text)) return;
  if (text.toString() === nextValue) return;
  doc.transact(() => {
    updateYText(text, nextValue);
    slide.set(`${field}Editor`, displayName());
    slide.set(`${field}EditedAt`, new Date().toISOString());
    slide.set("lastEditor", displayName());
    slide.set("lastEditedAt", new Date().toISOString());
  }, LOCAL);
  lastInputAt = performance.now();
}
function newId() {
  return globalThis.crypto?.randomUUID ? crypto.randomUUID() : `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
function createSlideRecord({ title = "Untitled slide", body = "Add a few supporting points", eyebrow = "NEW SLIDE", layout = "content", copyFrom = null, id = newId() } = {}) {
  const slide = new Y.Map();
  slides.set(id, slide);
  const titleText = new Y.Text();
  const bodyText = new Y.Text();
  slide.set("title", titleText);
  slide.set("body", bodyText);
  titleText.insert(0, copyFrom ? getText(copyFrom, "title") : title);
  bodyText.insert(0, copyFrom ? getText(copyFrom, "body") : body);
  slide.set("eyebrow", copyFrom ? safeText(copyFrom.get("eyebrow")) : eyebrow);
  slide.set("layout", copyFrom ? safeText(copyFrom.get("layout")) : layout);
  slide.set("lastEditor", displayName());
  slide.set("lastEditedAt", new Date().toISOString());
  return id;
}
function addSlide() {
  if (!canEdit || !doc) return;
  let id;
  doc.transact(() => {
    id = createSlideRecord();
    const ids = orderedIds();
    const currentIndex = ids.indexOf(currentSlideId);
    slideOrder.insert(currentIndex < 0 ? ids.length : currentIndex + 1, [id]);
  }, LOCAL);
  currentSlideId = id;
  renderAll();
  ui.title.focus();
}
function duplicateSlide() {
  if (!canEdit || !doc || !currentSlideId) return;
  const original = getSlide();
  if (!original) return;
  let id;
  doc.transact(() => {
    id = createSlideRecord({ copyFrom: original });
    const ids = orderedIds();
    slideOrder.insert(Math.max(0, ids.indexOf(currentSlideId) + 1), [id]);
  }, LOCAL);
  currentSlideId = id;
  renderAll();
  ui.title.focus();
}
function deleteSlide() {
  const ids = orderedIds();
  if (!canEdit || !doc || !currentSlideId || ids.length <= 1) return;
  const index = ids.indexOf(currentSlideId);
  const doomedId = currentSlideId;
  const title = getText(getSlide(), "title") || "Untitled slide";
  if (!window.confirm(`Delete “${title}”? This removes it from the shared deck.`)) return;
  doc.transact(() => {
    const latestIndex = orderedIds().indexOf(doomedId);
    if (latestIndex >= 0 && orderedIds().length > 1) slideOrder.delete(latestIndex, 1);
    slides.delete(doomedId);
  }, LOCAL);
  currentSlideId = ids[Math.max(0, index - 1)] === doomedId ? ids[index + 1] : ids[Math.max(0, index - 1)];
  if (!orderedIds().includes(currentSlideId)) currentSlideId = orderedIds()[0] || null;
  renderAll();
}
function moveSlide(id, delta) {
  if (!canEdit || !doc) return;
  doc.transact(() => {
    const ids = orderedIds();
    const from = ids.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ids.length) return;
    slideOrder.delete(from, 1);
    slideOrder.insert(to, [id]);
  }, LOCAL);
  currentSlideId = id;
  renderAll();
}
function changeTheme(value) {
  if (!canEdit || !themes[value] || !meta) return;
  doc.transact(() => {
    meta.set("theme", value);
    meta.set("themeEditor", displayName());
    meta.set("themeEditedAt", new Date().toISOString());
  }, LOCAL);
}
function seedStarterIfEmpty() {
  if (!provider?.synced || !persistenceReady || orderedIds().length || !canEdit || destroyed) return;
  doc.transact(() => {
    if (orderedIds().length) return;
    const ids = starterSlides.map((content, index) => {
      const id = `starter-${index + 1}`;
      createSlideRecord({ ...content, id });
      return id;
    });
    slideOrder.insert(0, ids);
    if (!meta.has("theme")) meta.set("theme", "violet");
  }, SEED);
  currentSlideId = orderedIds()[0] || null;
  renderAll();
}
function configureAccess(roleValue) {
  role = roleValue;
  canEdit = role === "owner" || role === "editor";
  ui.permission.textContent = canEdit ? `${role} · editing enabled` : "viewer · read only";
  ui.permission.classList.toggle("viewer", !canEdit);
  ui.permission.title = canEdit ? "Workspace owners and editors can edit this presentation" : "Viewer access is read-only";
  ui.title.readOnly = !canEdit;
  ui.body.readOnly = !canEdit;
  ui.theme.disabled = !canEdit;
  if (!canEdit) showMessage("Viewer access: you can navigate and export this presentation, but editing is disabled.");
}
function bindControls() {
  ui.title.addEventListener("input", () => editField("title", ui.title.value));
  ui.body.addEventListener("input", () => editField("body", ui.body.value));
  ui.add.addEventListener("click", addSlide);
  ui.duplicate.addEventListener("click", duplicateSlide);
  ui.remove.addEventListener("click", deleteSlide);
  ui.theme.addEventListener("change", () => changeTheme(ui.theme.value));
  ui.undo.addEventListener("click", () => undoManager?.undo());
  ui.redo.addEventListener("click", () => undoManager?.redo());
  ui.pdf.addEventListener("click", exportPdf);
  document.addEventListener("keydown", onShortcut);
}
function onShortcut(event) {
  if (!(event.ctrlKey || event.metaKey) || !canEdit) return;
  const key = event.key.toLowerCase();
  if (key === "z") {
    event.preventDefault();
    if (event.shiftKey) undoManager?.redo(); else undoManager?.undo();
  } else if (key === "y") {
    event.preventDefault();
    undoManager?.redo();
  }
}
function safeFileBaseName() {
  return `${workspaceTitle(workspace || {})}-presentation`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "presentation";
}
function exportPdf() {
  const ids = orderedIds();
  if (!ids.length) { showMessage("Add at least one slide before exporting.", "error"); return; }
  try {
    const pdf = new jsPDF({ orientation: "landscape", unit: "pt", format: "a4", compress: true });
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const margin = 62;
    ids.forEach((id, index) => {
      if (index) pdf.addPage();
      const slide = getSlide(id);
      const themeKey = safeText(meta?.get("theme")) || "violet";
      const theme = themes[themeKey] || themes.violet;
      const title = getText(slide, "title") || "Untitled slide";
      const body = getText(slide, "body");
      pdf.setFillColor(...theme.bg);
      pdf.rect(0, 0, pageWidth, pageHeight, "F");
      pdf.setFillColor(...theme.accent);
      pdf.rect(0, 0, 9, pageHeight, "F");
      pdf.setTextColor(...theme.accent);
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(10);
      const eyebrow = safeText(slide?.get("eyebrow")) || "SYNCSPACE PRESENTATION";
      pdf.text(eyebrow.toUpperCase(), margin, 92, { maxWidth: pageWidth - margin * 2 });
      pdf.setTextColor(...theme.ink);
      pdf.setFontSize(safeText(slide?.get("layout")) === "cover" ? 34 : 29);
      const titleLines = pdf.splitTextToSize(title, pageWidth - margin * 2);
      let y = 143;
      pdf.text(titleLines, margin, y, { lineHeightFactor: 1.12 });
      y += titleLines.length * 38 + 22;
      pdf.setTextColor(...theme.muted);
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(15);
      const maxBodyWidth = pageWidth - margin * 2;
      for (const paragraph of body.split("\n")) {
        const lines = paragraph ? pdf.splitTextToSize(paragraph, maxBodyWidth) : [""];
        for (const line of lines) {
          if (y > pageHeight - 65) { pdf.addPage(); pdf.setFillColor(...theme.bg); pdf.rect(0, 0, pageWidth, pageHeight, "F"); pdf.setTextColor(...theme.muted); y = 72; }
          if (line) pdf.text(line, margin, y);
          y += 23;
        }
      }
      pdf.setTextColor(...theme.muted);
      pdf.setFontSize(9);
      pdf.text(`SyncSpace · ${index + 1} / ${ids.length}`, pageWidth - margin, pageHeight - 28, { align: "right" });
    });
    pdf.setProperties({ title: `${workspaceTitle(workspace || {})} — Presentation`, subject: "SyncSpace presentation PDF", author: displayName() });
    pdf.save(`${safeFileBaseName()}.pdf`);
    showMessage("Presentation exported as PDF. This prototype does not create PowerPoint/PPTX files.");
    window.setTimeout(() => ui.message.classList.remove("visible"), 4000);
  } catch (error) {
    showMessage(error?.message || "Could not create the presentation PDF.", "error");
  }
}
function cleanup() {
  if (destroyed) return;
  destroyed = true;
  if (observerTimer !== null) window.clearTimeout(observerTimer);
  for (const remove of removers) remove();
  if (undoManager) {
    undoManager.off("stack-item-added", updateUndoButtons);
    undoManager.off("stack-item-popped", updateUndoButtons);
    undoManager.off("stack-cleared", updateUndoButtons);
    undoManager.destroy();
  }
  provider?.destroy();
  persistence?.destroy();
  doc?.destroy();
}

async function start() {
  const chooserParams = new URLSearchParams();
  if (workspaceId) chooserParams.set("workspaceId", workspaceId);
  if (room) chooserParams.set("room", room);
  const chooserUrl = `/tools.html${chooserParams.size ? `?${chooserParams.toString()}` : ""}`;
  ui.back.href = chooserUrl;
  ui.brand.href = chooserUrl;
  ui.back.title = "Return to workspace tools";
  if (!workspaceId) {
    ui.deckName.textContent = "Workspace not selected";
    setSync("error", "Workspace required");
    showMessage("This presentation needs workspaceId in the URL. Open it from a workspace.", "error");
    return;
  }
  if (!validRoom(room)) {
    ui.deckName.textContent = "Collaboration room unavailable";
    setSync("error", "Room required");
    showMessage("This presentation needs a valid room parameter. No collaboration connection was started.", "error");
    return;
  }
  if (requestedPresentationId !== presentationId) showMessage("The presentation ID was invalid; using the default presentation.");
  try {
    const auth = await apiGet("/api/auth/me");
    user = auth.user || null;
    if (!userIdOf(user)) throw new Error("Your account session did not return a user ID. Please sign in again.");
    const workspaceResponse = await apiGet(`/api/workspaces/${encodeURIComponent(workspaceId)}`);
    workspace = workspaceResponse.workspace || workspaceResponse;
    if (!workspace || typeof workspace !== "object") throw new Error("Workspace details were not returned.");
    configureAccess(selectWorkspaceRole(workspace, user));
    ui.deckName.textContent = `${workspaceTitle(workspace)} · Presentation`;

    doc = new Y.Doc();
    const namespace = `presentation:${presentationId}`;
    slideOrder = doc.getArray(`${namespace}:order`);
    slides = doc.getMap(`${namespace}:slides`);
    meta = doc.getMap(`${namespace}:meta`);
    undoManager = new Y.UndoManager([slideOrder, slides, meta], { trackedOrigins: new Set([LOCAL]), captureTimeout: 650 });
    undoManager.on("stack-item-added", updateUndoButtons);
    undoManager.on("stack-item-popped", updateUndoButtons);
    undoManager.on("stack-cleared", updateUndoButtons);
    const onDocUpdate = () => scheduleRender();
    doc.on("update", onDocUpdate);
    removers.push(() => doc?.off("update", onDocUpdate));

    persistence = new IndexeddbPersistence(`collabspace-slides-${workspaceId}-${presentationId}`, doc);
    const onLocalReady = () => {
      persistenceReady = true;
      updateSync();
      renderAll();
      seedStarterIfEmpty();
    };
    persistence.on("synced", onLocalReady);
    removers.push(() => persistence?.off("synced", onLocalReady));
    const wsScheme = location.protocol === "https:" ? "wss:" : "ws:";
    provider = new WebsocketProvider(`${wsScheme}//${location.host}`, room, doc, { disableBc: true });
    const onProviderSync = (isSynced) => {
      synced = Boolean(isSynced);
      updateSync();
      if (synced) seedStarterIfEmpty();
      renderAll();
    };
    provider.on("sync", onProviderSync);
    provider.on("status", updateSync);
    provider.on("connection-close", updateSync);
    provider.on("connection-error", updateSync);
    removers.push(() => provider?.off("sync", onProviderSync));
    removers.push(() => provider?.off("status", updateSync));
    removers.push(() => provider?.off("connection-close", updateSync));
    removers.push(() => provider?.off("connection-error", updateSync));
    const onOnline = () => { if (navigator.onLine && !manualOffline) provider?.connect(); updateSync(); };
    const onOffline = () => updateSync();
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    removers.push(() => window.removeEventListener("online", onOnline));
    removers.push(() => window.removeEventListener("offline", onOffline));
    bindControls();
    renderAll();
    if (!navigator.onLine) updateSync(); else setSync("", "Connecting · local copy readying");
    if (role === "viewer") showMessage("Viewer access: you can navigate and export this presentation, but editing is disabled.");
  } catch (error) {
    if (location.pathname !== "/auth.html" && error.message !== "Authentication required") {
      ui.deckName.textContent = "Could not load presentation";
      setSync("error", "Workspace unavailable");
      showMessage(error.message || "Something went wrong while loading this presentation.", "error");
      for (const control of [ui.add, ui.duplicate, ui.remove, ui.theme, ui.undo, ui.redo, ui.pdf]) control.disabled = true;
      ui.title.disabled = true;
      ui.body.disabled = true;
    }
  }
}

window.addEventListener("pagehide", cleanup, { once: true });
start();
