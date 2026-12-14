import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { IndexeddbPersistence } from "y-indexeddb";
import { jsPDF } from "jspdf";

const params = new URLSearchParams(location.search);
const workspaceId = params.get("workspaceId") || "";
const room = params.get("room") || "";
const documentId = params.get("documentId") || "";
const LOCAL = Symbol("local-document-edit");
const allowedFonts = new Set(["Arial", "Georgia", "Times New Roman", "Verdana", "Courier New"]);
const allowedColors = /^#[0-9a-f]{6}$/i;
const allowedImageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const maxImageBytes = 2 * 1024 * 1024;
const byId = (id) => document.getElementById(id);
const ui = {
  workspace: byId("workspace-name"), back: byId("back-link"), title: byId("document-title"), role: byId("role-badge"),
  local: byId("local-status"), remote: byId("remote-status"), notice: byId("notice"), editor: byId("editor"),
  undo: byId("undo-button"), redo: byId("redo-button"), remove: byId("delete-button"), selectAll: byId("select-all-button"),
  bold: byId("bold-button"), italic: byId("italic-button"), underline: byId("underline-button"), font: byId("font-select"),
  size: byId("font-size"), color: byId("text-color"), imageButton: byId("insert-image-button"), imageInput: byId("image-input"),
  addPage: byId("add-page-button"), pageList: byId("page-list"), pageCount: byId("page-count"), pageIndicator: byId("page-indicator"),
  wordCount: byId("word-count"), attribution: byId("saved-attribution"), pdf: byId("download-pdf"),
};

let user = null;
let workspace = null;
let role = "viewer";
let canEdit = false;
let doc = null;
let titleText = null;
let pageOrder = null;
let attribution = null;
let provider = null;
let persistence = null;
let undoManager = null;
let activePageId = null;
let activeText = null;
let observedText = null;
let localReady = false;
let editorReady = false;
let currentName = "Workspace member";
let destroyed = false;
let pendingRender = false;
const removers = [];
const pageTexts = new Map();

function announce(message, isError = false) {
  ui.notice.textContent = message;
  ui.notice.classList.add("visible");
  ui.notice.classList.toggle("error", isError);
}
function clearAnnouncement() {
  ui.notice.textContent = "";
  ui.notice.classList.remove("visible", "error");
}
function setLocal(state, text) {
  ui.local.className = `badge ${state}`;
  ui.local.textContent = text;
}
function setRemote(state, text) {
  ui.remote.className = `badge ${state}`;
  ui.remote.textContent = text;
}
function apiError(message) { throw new Error(message); }
async function getJson(path) {
  const response = await fetch(path, { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
  if (response.status === 401) {
    location.assign("/auth.html?mode=login");
    apiError("Authentication required. Redirecting to sign in.");
  }
  let payload = {};
  try { payload = await response.json(); } catch (_) { /* A useful HTTP fallback is shown below. */ }
  if (!response.ok) apiError(payload.error || payload.message || `Request failed (${response.status}).`);
  return payload;
}
function workspaceRole(ws, memberUser) {
  const members = Array.isArray(ws.members) ? ws.members : [];
  const member = members.find((entry) => String(entry.user_id ?? entry.userId ?? "") === String(memberUser.user_id ?? ""));
  const candidate = member?.member_role || member?.role || ws.member_role || ws.memberRole || ws.current_user_role || ws.currentUserRole;
  const normalized = String(candidate || "").toLowerCase();
  return ["owner", "editor", "viewer"].includes(normalized) ? normalized : "viewer";
}
function workspaceName(ws) {
  return ws.workspace_name || ws.workspaceName || ws.name || `Workspace ${workspaceId}`;
}
function validateRoute() {
  const validRoom = /^[\w-]{1,80}$/.test(room);
  const validDocument = /^[\w-]{1,80}$/.test(documentId);
  if (!workspaceId || !validRoom || !validDocument) {
    ui.workspace.textContent = workspaceId ? "Invalid document link" : "Workspace not selected";
    ui.back.href = workspaceId
      ? `/tools.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}`
      : "/tools.html";
    ui.title.readOnly = true;
    ui.editor.contentEditable = "false";
    disableEditingControls();
    announce("Open a document from a workspace link with valid workspaceId, room, and documentId values. No collaboration connection was started.", true);
    setLocal("error", "Local storage: unavailable");
    setRemote("error", "Remote sync: not started");
    return false;
  }
  ui.back.href = `/tools.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}`;
  return true;
}
function disableEditingControls() {
  for (const control of [ui.title, ui.editor, ui.undo, ui.redo, ui.remove, ui.selectAll, ui.bold, ui.italic, ui.underline, ui.font, ui.size, ui.color, ui.imageButton, ui.addPage]) {
    control.disabled = true;
  }
  ui.editor.contentEditable = "false";
}
function applyPermissions() {
  ui.role.className = "badge";
  ui.role.textContent = `${role[0].toUpperCase()}${role.slice(1)}${canEdit ? " · can edit" : " · read-only"}`;
  ui.role.title = `Your workspace role is ${role}`;
  ui.title.readOnly = !canEdit || !editorReady;
  ui.editor.contentEditable = canEdit && editorReady ? "true" : "false";
  for (const control of [ui.undo, ui.redo, ui.remove, ui.selectAll, ui.bold, ui.italic, ui.underline, ui.font, ui.size, ui.color, ui.imageButton, ui.addPage]) {
    control.disabled = !canEdit || !editorReady;
  }
  if (!canEdit) announce("Viewer access: this document is read-only. You can review its content and download a PDF.");
}
function makePageId() {
  return globalThis.crypto?.randomUUID?.().replaceAll("-", "") || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}
function getPageText(pageId) {
  let text = pageTexts.get(pageId);
  if (!text) {
    text = doc.getText(`document:${documentId}:page:${pageId}`);
    pageTexts.set(pageId, text);
    undoManager?.addToScope(text);
  }
  return text;
}
function pageIds() { return [...new Set(pageOrder?.toArray() || [])]; }
function addPageToSharedOrder() {
  const id = makePageId();
  doc.transact(() => pageOrder.push([id]), LOCAL);
  getPageText(id);
  selectPage(id);
  markEdited();
}
function selectPage(id) {
  if (!pageOrder?.toArray().includes(id)) return;
  activePageId = id;
  activeText = getPageText(id);
  renderPages();
  observeActiveText();
  renderEditor(false);
  updateCounts();
}
function renderPages() {
  ui.pageList.replaceChildren();
  const pages = pageIds();
  pages.forEach((id, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "page-button";
    button.setAttribute("aria-current", id === activePageId ? "page" : "false");
    button.disabled = !pageOrder;
    const number = document.createElement("span");
    number.className = "page-index";
    number.textContent = String(index + 1);
    const label = document.createElement("span");
    label.textContent = `Page ${index + 1}`;
    button.append(number, label);
    button.addEventListener("click", () => selectPage(id));
    ui.pageList.appendChild(button);
  });
  const count = pages.length;
  ui.pageCount.textContent = `${count} ${count === 1 ? "page" : "pages"}`;
  const position = Math.max(0, pages.indexOf(activePageId)) + 1;
  ui.pageIndicator.textContent = `Page ${position} of ${count || 1}`;
}
function yTokens(text) {
  const tokens = [];
  for (const part of text.toDelta()) {
    if (typeof part.insert === "string") {
      for (let index = 0; index < part.insert.length; index += 1) tokens.push(part.insert[index]);
    } else if (part.insert && typeof part.insert === "object") {
      tokens.push(part.insert);
    }
  }
  return tokens;
}
function domTokens(node = ui.editor, tokens = []) {
  if (node.nodeType === Node.TEXT_NODE) {
    const value = node.nodeValue || "";
    for (let index = 0; index < value.length; index += 1) tokens.push(value[index]);
    return tokens;
  }
  if (node.nodeType !== Node.ELEMENT_NODE && node !== ui.editor) return tokens;
  if (node.nodeType === Node.ELEMENT_NODE && node.tagName === "IMG") {
    const image = node;
    if (image.src.startsWith("data:image/")) tokens.push({ image: image.src, alt: image.alt || "Inserted image" });
    return tokens;
  }
  if (node.nodeType === Node.ELEMENT_NODE && node.tagName === "BR") {
    tokens.push("\n");
    return tokens;
  }
  const isBlock = node !== ui.editor && node.nodeType === Node.ELEMENT_NODE && ["DIV", "P", "LI"].includes(node.tagName);
  const startLength = tokens.length;
  for (const child of node.childNodes) domTokens(child, tokens);
  if (isBlock && tokens.length > startLength && tokens.at(-1) !== "\n") tokens.push("\n");
  return tokens;
}
function sameToken(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return a.image === b.image && a.alt === b.alt;
}
function readTypingAttributes() {
  const selection = window.getSelection();
  let element = selection?.anchorNode?.nodeType === Node.ELEMENT_NODE ? selection.anchorNode : selection?.anchorNode?.parentElement;
  while (element && element !== ui.editor) {
    const style = element.style;
    const attrs = {};
    if (style?.fontWeight === "bold" || Number(style?.fontWeight) >= 600 || element.tagName === "B" || element.tagName === "STRONG") attrs.bold = true;
    if (style?.fontStyle === "italic" || element.tagName === "I" || element.tagName === "EM") attrs.italic = true;
    if (style?.textDecorationLine?.includes("underline") || element.tagName === "U") attrs.underline = true;
    if (allowedFonts.has(style?.fontFamily?.replaceAll('"', "").replaceAll("'", ""))) attrs.font = style.fontFamily.replaceAll('"', "").replaceAll("'", "");
    const size = Number.parseFloat(style?.fontSize || "");
    if (Number.isFinite(size) && size >= 8 && size <= 72) attrs.size = `${Math.round(size)}px`;
    const color = style?.color || "";
    if (allowedColors.test(color)) attrs.color = color.toLowerCase();
    if (Object.keys(attrs).length) return attrs;
    element = element.parentElement;
  }
  return {};
}
function syncEditorToText() {
  if (!canEdit || !activeText) return;
  const next = domTokens();
  const previous = yTokens(activeText);
  let prefix = 0;
  while (prefix < previous.length && prefix < next.length && sameToken(previous[prefix], next[prefix])) prefix += 1;
  let oldTail = previous.length;
  let newTail = next.length;
  while (oldTail > prefix && newTail > prefix && sameToken(previous[oldTail - 1], next[newTail - 1])) {
    oldTail -= 1;
    newTail -= 1;
  }
  if (prefix === oldTail && prefix === newTail) return;
  const insertions = next.slice(prefix, newTail);
  const attributes = readTypingAttributes();
  doc.transact(() => {
    const removeCount = oldTail - prefix;
    if (removeCount) activeText.delete(prefix, removeCount);
    let position = prefix;
    for (const token of insertions) {
      if (typeof token === "string") activeText.insert(position, token, attributes);
      else if (token?.image && isSafeImageData(token.image)) activeText.insertEmbed(position, { image: token.image, alt: String(token.alt || "Inserted image").slice(0, 180) });
      position += 1;
    }
  }, LOCAL);
  markEdited();
}
function isSafeImageData(value) {
  return typeof value === "string" && value.length <= Math.ceil(maxImageBytes * 1.5) && /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(value);
}
function safeStyle(element, attrs) {
  if (attrs.bold === true) element.style.fontWeight = "700";
  if (attrs.italic === true) element.style.fontStyle = "italic";
  if (attrs.underline === true) element.style.textDecoration = "underline";
  if (typeof attrs.font === "string" && allowedFonts.has(attrs.font)) element.style.fontFamily = attrs.font;
  if (typeof attrs.size === "string" && /^(?:[8-9]|[1-6]\d|7[0-2])px$/.test(attrs.size)) element.style.fontSize = attrs.size;
  if (typeof attrs.color === "string" && allowedColors.test(attrs.color)) element.style.color = attrs.color;
}
function renderEditor(restoreSelection = true) {
  if (!activeText) return;
  const selection = window.getSelection();
  const hadFocus = document.activeElement === ui.editor && selection?.rangeCount > 0 && ui.editor.contains(selection.anchorNode);
  const oldOffset = hadFocus ? selectionOffset(selection.anchorNode, selection.anchorOffset) : null;
  const fragment = document.createDocumentFragment();
  for (const part of activeText.toDelta()) {
    if (typeof part.insert === "string") {
      const span = document.createElement("span");
      safeStyle(span, part.attributes || {});
      span.appendChild(document.createTextNode(part.insert));
      fragment.appendChild(span);
    } else if (part.insert && typeof part.insert === "object" && part.insert.image && isSafeImageData(part.insert.image)) {
      const image = document.createElement("img");
      image.src = part.insert.image;
      image.alt = String(part.insert.alt || "Inserted image").slice(0, 180);
      image.contentEditable = "false";
      image.draggable = false;
      fragment.appendChild(image);
    }
  }
  ui.editor.replaceChildren(fragment);
  if (restoreSelection && hadFocus && oldOffset !== null) {
    const point = domPointAt(oldOffset);
    const range = document.createRange();
    range.setStart(point.node, point.offset);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  updateCounts();
}
function nodeLength(node) {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue?.length || 0;
  if (node.nodeType === Node.ELEMENT_NODE && node.tagName === "IMG") return 1;
  let total = 0;
  for (const child of node.childNodes || []) total += nodeLength(child);
  return total;
}
function selectionOffset(node, offset) {
  if (!node || !ui.editor.contains(node)) return null;
  if (node.nodeType === Node.TEXT_NODE) {
    let total = 0;
    let current = node;
    while (current && current !== ui.editor) {
      for (let sibling = current.previousSibling; sibling; sibling = sibling.previousSibling) total += nodeLength(sibling);
      current = current.parentNode;
    }
    return total + Math.min(offset, node.nodeValue?.length || 0);
  }
  let total = 0;
  for (let index = 0; index < Math.min(offset, node.childNodes.length); index += 1) total += nodeLength(node.childNodes[index]);
  let parent = node;
  while (parent && parent !== ui.editor) {
    for (let sibling = parent.previousSibling; sibling; sibling = sibling.previousSibling) total += nodeLength(sibling);
    parent = parent.parentNode;
  }
  return total;
}
function domPointAt(targetOffset) {
  const target = Math.max(0, targetOffset);
  let seen = 0;
  const walker = document.createTreeWalker(ui.editor, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      if (node !== ui.editor && node.nodeType === Node.ELEMENT_NODE && node.tagName !== "IMG") return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node;
  let lastText = null;
  while ((node = walker.nextNode())) {
    if (node.nodeType === Node.TEXT_NODE) {
      const length = node.nodeValue?.length || 0;
      lastText = node;
      if (target <= seen + length) return { node, offset: target - seen };
      seen += length;
    } else if (node.nodeType === Node.ELEMENT_NODE && node.tagName === "IMG") {
      if (target <= seen) return { node: node.parentNode, offset: Array.prototype.indexOf.call(node.parentNode.childNodes, node) };
      seen += 1;
    }
  }
  if (lastText) return { node: lastText, offset: lastText.nodeValue?.length || 0 };
  return { node: ui.editor, offset: ui.editor.childNodes.length };
}
function getSelectionOffsets() {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !ui.editor.contains(selection.anchorNode) || !ui.editor.contains(selection.focusNode)) return null;
  const anchor = selectionOffset(selection.anchorNode, selection.anchorOffset);
  const focus = selectionOffset(selection.focusNode, selection.focusOffset);
  if (anchor === null || focus === null) return null;
  return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) };
}
function applyFormatting(name, value) {
  if (!canEdit || !activeText) return;
  const range = getSelectionOffsets();
  if (!range || range.start === range.end) {
    announce("Select some text first, then choose a formatting option.");
    return;
  }
  const length = range.end - range.start;
  doc.transact(() => activeText.format(range.start, length, { [name]: value }), LOCAL);
  markEdited();
  renderEditor(true);
}
function markEdited() {
  if (!canEdit || !attribution || !user) return;
  attribution.set("last", {
    userId: String(user.user_id),
    name: String(user.display_name || user.name || user.email || "Workspace member").slice(0, 120),
    editedAt: new Date().toISOString(),
  });
  renderAttribution();
}
function renderAttribution() {
  const entry = attribution?.get("last");
  if (!entry || typeof entry !== "object") {
    ui.attribution.textContent = "No edits recorded yet";
    return;
  }
  const editorName = entry.userId === String(user?.user_id) ? "You" : String(entry.name || "Workspace member");
  const date = new Date(entry.editedAt || "");
  ui.attribution.textContent = `Last saved by ${editorName} · ${Number.isFinite(date.getTime()) ? date.toLocaleString() : "time unavailable"}`;
  ui.attribution.title = entry.editedAt || "";
}
function updateCounts() {
  const pages = pageIds();
  let aggregate = "";
  for (const id of pages) {
    const text = getPageText(id);
    aggregate += ` ${text.toDelta().map((part) => typeof part.insert === "string" ? part.insert : " ").join("")}`;
  }
  const matches = aggregate.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) || [];
  ui.wordCount.textContent = `${matches.length} ${matches.length === 1 ? "word" : "words"}`;
  renderPages();
}
function observeActiveText() {
  if (observedText) observedText.unobserve(onTextChanged);
  observedText = activeText;
  observedText?.observe(onTextChanged);
}
function onTextChanged() {
  if (!destroyed) renderEditor(true);
}
function observePageOrder() {
  pageOrder.observe(() => {
    const ids = pageIds();
    if (!ids.length) {
      const id = "page-1";
      doc.transact(() => pageOrder.push([id]), LOCAL);
      getPageText(id);
      activePageId = id;
      activeText = getPageText(id);
      observeActiveText();
      renderEditor(false);
    } else if (!ids.includes(activePageId)) {
      selectPage(ids[0]);
    }
    renderPages();
    updateCounts();
  });
}
function syncState() {
  if (!provider) return;
  if (!navigator.onLine) {
    setRemote("offline", "Remote sync: offline · queued locally");
  } else if (provider.wsconnected && provider.synced) {
    setRemote("online", "Remote sync: connected · synced");
  } else if (provider.wsconnected) {
    setRemote("syncing", "Remote sync: connected · syncing");
  } else {
    setRemote("offline", "Remote sync: reconnecting…");
  }
}
function setReadOnlyOnFailure(error) {
  ui.workspace.textContent = "Workspace unavailable";
  ui.role.textContent = "Access unavailable";
  ui.title.readOnly = true;
  ui.editor.contentEditable = "false";
  disableEditingControls();
  setRemote("error", "Remote sync: unavailable");
  announce(error.message || "Could not load this workspace.", true);
}
function insertImageFile(file) {
  if (!canEdit || !activeText || !file) return;
  if (!allowedImageTypes.has(file.type) || file.size <= 0 || file.size > maxImageBytes) {
    announce("Choose a PNG, JPEG, GIF, or WebP image smaller than 2 MB.", true);
    ui.imageInput.value = "";
    return;
  }
  const selection = getSelectionOffsets();
  const insertAt = selection?.start ?? activeText.length;
  const reader = new FileReader();
  reader.addEventListener("load", () => {
    if (typeof reader.result !== "string" || !isSafeImageData(reader.result) || !activeText) {
      announce("That image could not be safely inserted.", true);
      return;
    }
    doc.transact(() => activeText.insertEmbed(insertAt, { image: reader.result, alt: file.name.slice(0, 180) }), LOCAL);
    markEdited();
    ui.editor.focus();
    const point = domPointAt(insertAt + 1);
    const range = document.createRange();
    range.setStart(point.node, point.offset);
    range.collapse(true);
    const liveSelection = window.getSelection();
    liveSelection.removeAllRanges();
    liveSelection.addRange(range);
  });
  reader.addEventListener("error", () => announce("The selected image could not be read.", true), { once: true });
  reader.readAsDataURL(file);
  ui.imageInput.value = "";
}
function exportPdf() {
  const pages = pageIds();
  if (!pages.length) return;
  const pdf = new jsPDF({ unit: "pt", format: "a4" });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 54;
  const title = titleText.toString().trim() || "Untitled document";
  pages.forEach((pageId, index) => {
    if (index > 0) pdf.addPage();
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(17);
    pdf.text(title, margin, margin);
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(10);
    pdf.text(`Page ${index + 1} of ${pages.length}`, margin, margin + 20);
    pdf.setFontSize(11);
    const plain = getPageText(pageId).toDelta().map((part) => typeof part.insert === "string" ? part.insert : `[Image: ${String(part.insert?.alt || "inserted image")}]`).join("");
    const lines = pdf.splitTextToSize(plain, pageWidth - margin * 2);
    let y = margin + 48;
    for (const line of lines) {
      if (y > pageHeight - margin) {
        pdf.addPage();
        y = margin;
      }
      pdf.text(line || " ", margin, y);
      y += 15;
    }
  });
  const filename = `${(title || "document").replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "document"}.pdf`;
  pdf.save(filename);
}
function bindControls() {
  ui.editor.addEventListener("input", () => {
    if (!canEdit) return;
    clearAnnouncement();
    syncEditorToText();
  });
  ui.editor.addEventListener("paste", (event) => {
    if (!canEdit) { event.preventDefault(); return; }
    event.preventDefault();
    const plain = event.clipboardData?.getData("text/plain") || "";
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    range.deleteContents();
    range.insertNode(document.createTextNode(plain));
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    syncEditorToText();
  });
  ui.title.addEventListener("input", () => {
    if (!canEdit || !titleText) return;
    const next = ui.title.value;
    const previous = titleText.toString();
    let prefix = 0;
    while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) prefix += 1;
    let oldTail = previous.length;
    let newTail = next.length;
    while (oldTail > prefix && newTail > prefix && previous[oldTail - 1] === next[newTail - 1]) { oldTail -= 1; newTail -= 1; }
    if (oldTail === prefix && newTail === prefix) return;
    doc.transact(() => {
      if (oldTail > prefix) titleText.delete(prefix, oldTail - prefix);
      if (newTail > prefix) titleText.insert(prefix, next.slice(prefix, newTail));
    }, LOCAL);
    markEdited();
  });
  const format = (name, value) => applyFormatting(name, value);
  for (const button of [ui.remove, ui.bold, ui.italic, ui.underline]) button.addEventListener("mousedown", (event) => event.preventDefault());
  ui.bold.addEventListener("click", () => format("bold", true));
  ui.italic.addEventListener("click", () => format("italic", true));
  ui.underline.addEventListener("click", () => format("underline", true));
  ui.font.addEventListener("change", () => { if (allowedFonts.has(ui.font.value)) format("font", ui.font.value); });
  ui.size.addEventListener("change", () => {
    const size = Number(ui.size.value);
    if (Number.isInteger(size) && size >= 8 && size <= 72) format("size", `${size}px`);
    else announce("Font size must be a whole number from 8 to 72.", true);
  });
  ui.color.addEventListener("change", () => { if (allowedColors.test(ui.color.value)) format("color", ui.color.value.toLowerCase()); });
  ui.undo.addEventListener("click", () => { if (canEdit) undoManager?.undo(); });
  ui.redo.addEventListener("click", () => { if (canEdit) undoManager?.redo(); });
  ui.selectAll.addEventListener("click", () => {
    if (!canEdit) return;
    ui.editor.focus();
    const range = document.createRange();
    range.selectNodeContents(ui.editor);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  ui.remove.addEventListener("click", () => {
    if (!canEdit || !activeText) return;
    const range = getSelectionOffsets();
    if (!range || range.start === range.end) {
      announce("Select text or an image in the document before deleting.");
      return;
    }
    doc.transact(() => activeText.delete(range.start, range.end - range.start), LOCAL);
    markEdited();
  });
  ui.imageButton.addEventListener("click", () => { if (canEdit) ui.imageInput.click(); });
  ui.imageInput.addEventListener("change", () => insertImageFile(ui.imageInput.files?.[0]));
  ui.addPage.addEventListener("click", () => { if (canEdit && pageOrder.length < 100) addPageToSharedOrder(); else if (pageOrder?.length >= 100) announce("A document can contain up to 100 pages.", true); });
  ui.pdf.addEventListener("click", (event) => { event.preventDefault(); exportPdf(); });
  ui.editor.addEventListener("keydown", (event) => {
    if (!canEdit) { event.preventDefault(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      event.shiftKey ? undoManager?.redo() : undoManager?.undo();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
      event.preventDefault();
      undoManager?.redo();
    }
  });
  undoManager?.on("stack-item-added", updateUndoButtons);
  undoManager?.on("stack-item-popped", updateUndoButtons);
  undoManager?.on("stack-cleared", updateUndoButtons);
  window.addEventListener("online", syncState);
  window.addEventListener("offline", syncState);
  removers.push(() => window.removeEventListener("online", syncState), () => window.removeEventListener("offline", syncState));
}
function updateUndoButtons() {
  ui.undo.disabled = !canEdit || !editorReady || !undoManager?.undoStack.length;
  ui.redo.disabled = !canEdit || !editorReady || !undoManager?.redoStack.length;
}
function teardown() {
  if (destroyed) return;
  destroyed = true;
  for (const remove of removers) remove();
  observedText?.unobserve(onTextChanged);
  pageOrder?.unobserve?.(onPageOrderChanged);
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
function onPageOrderChanged() { renderPages(); updateCounts(); }

async function start() {
  if (!validateRoute()) return;
  setLocal("local-loading", "Local storage: checking…");
  setRemote("syncing", "Remote sync: connecting…");
  try {
    const auth = await getJson("/api/auth/me");
    user = auth.user;
    if (!user?.user_id) apiError("Your account session did not return a user ID. Please sign in again.");
    const response = await getJson(`/api/workspaces/${encodeURIComponent(workspaceId)}`);
    workspace = response.workspace || response;
    if (!workspace || typeof workspace !== "object") apiError("Workspace details were not returned.");
    role = workspaceRole(workspace, user);
    canEdit = role === "owner" || role === "editor";
    currentName = user.display_name || user.name || user.email || "Workspace member";
    ui.workspace.textContent = workspaceName(workspace);
    applyPermissions();

    doc = new Y.Doc();
    titleText = doc.getText(`document:${documentId}:title`);
    pageOrder = doc.getArray(`document:${documentId}:pages`);
    attribution = doc.getMap(`document:${documentId}:attribution`);
    undoManager = new Y.UndoManager([titleText, pageOrder], { trackedOrigins: new Set([LOCAL]), captureTimeout: 600 });
    titleText.observe(() => {
      if (document.activeElement !== ui.title) ui.title.value = titleText.toString();
    });
    attribution.observe(renderAttribution);
    pageOrder.observe(onPageOrderChanged);

    persistence = new IndexeddbPersistence(`collabspace-document-${workspaceId}-${documentId}`, doc);
    persistence.on("synced", () => {
      localReady = true;
      setLocal("local-ready", "Local storage: ready on this browser");
    });
    persistence.whenSynced.then(() => {
      if (destroyed) return;
      localReady = true;
      setLocal("local-ready", "Local storage: ready on this browser");
      if (pageIds().length === 0) {
        const firstPage = "page-1";
        doc.transact(() => pageOrder.push([firstPage]), LOCAL);
      }
      ui.title.value = titleText.toString();
      const first = pageIds()[0];
      if (first) selectPage(first);
      renderAttribution();
      editorReady = true;
      applyPermissions();
      provider = new WebsocketProvider(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}`, room, doc, { disableBc: true });
      provider.on("status", syncState);
      provider.on("sync", syncState);
      provider.on("connection-close", syncState);
      provider.on("connection-error", syncState);
      bindControls();
      updateUndoButtons();
      syncState();
    }).catch((error) => {
      setLocal("error", "Local storage: unavailable");
      announce(`Browser-local persistence could not be initialized: ${error.message || "storage error"}. Edits may not survive closing this browser.`, true);
    });
    persistence.on("error", () => setLocal("error", "Local storage: error"));
  } catch (error) {
    if (location.pathname !== "/auth.html" && error.message !== "Authentication required. Redirecting to sign in.") setReadOnlyOnFailure(error);
  }
}

window.addEventListener("pagehide", teardown, { once: true });
start();
