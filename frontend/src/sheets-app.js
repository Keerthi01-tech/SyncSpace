import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { IndexeddbPersistence } from "y-indexeddb";
import { createXlsxBytes } from "./xlsx-export.js";
import { createSheetPdfBytes } from "./sheet-pdf-export.js";

const ROWS = 50;
const COLS = 20;
const LOCAL = {};
const params = new URLSearchParams(location.search);
const workspaceId = params.get("workspaceId");
const room = params.get("room");
const $ = (id) => document.getElementById(id);
const refs = {
  title: $("workspace-title"), role: $("role-badge"), sync: $("sync-status"), syncLabel: $("sync-label"),
  back: $("back-link"), offlineToggle: $("offline-toggle"), permission: $("edit-permission"), message: $("page-message"),
  address: $("cell-address"), formula: $("formula-input"), formulaPreset: $("formula-preset"), latency: $("local-latency"),
  undo: $("undo-button"), redo: $("redo-button"), clearCell: $("clear-cell-button"),
  resolveConflicts: $("resolve-conflict-button"), conflictPanel: $("conflict-panel"), conflictAddress: $("conflict-address"), conflictList: $("conflict-list"), combineConflict: $("combine-conflict-button"),
  xlsx: $("download-xlsx"), pdf: $("download-pdf"), print: $("print-sheet"),
  attribution: $("cell-attribution"),
  head: $("sheet-head"), body: $("sheet-body"), colgroup: $("sheet-colgroup"),
};

let user = null;
let workspace = null;
let role = "viewer";
let canEdit = false;
let doc = null;
let cells = null;
let cellConflicts = null;
let idb = null;
let provider = null;
let undoManager = null;
let selected = { row: 0, col: 0 };
let manualOffline = false;
let localPersistenceReady = false;
let destroyed = false;
let attributionForKey = null;
let attributionRequestId = 0;
let lastUndoCellKey = null;
const cellAttributions = new Map();
let attributionRefreshTimer = null;
const cellInputs = new Map();
const removers = [];

const cellKey = (row, col) => `${columnName(col)}${row + 1}`;
function columnName(index) {
  let value = index + 1;
  let name = "";
  while (value > 0) {
    value -= 1;
    name = String.fromCharCode(65 + (value % 26)) + name;
    value = Math.floor(value / 26);
  }
  return name;
}
function parseAddress(address) {
  const match = String(address).trim().toUpperCase().match(/^([A-Z]{1,2})([1-9]\d*)$/);
  if (!match) return null;
  let col = 0;
  for (const ch of match[1]) col = col * 26 + ch.charCodeAt(0) - 64;
  const row = Number(match[2]);
  if (row > ROWS || col < 1 || col > COLS) return null;
  return { row: row - 1, col: col - 1 };
}
function showMessage(text, kind = "info") {
  refs.message.textContent = text;
  refs.message.classList.add("visible");
  refs.message.style.background = kind === "error" ? "#ffe1e1" : "#fff3b0";
}
function hideMessage() {
  refs.message.textContent = "";
  refs.message.classList.remove("visible");
}
function setSync(state, text) {
  refs.sync.className = `pill ${state}`;
  refs.syncLabel.textContent = text;
}
function authRedirect() {
  location.assign("/auth.html");
}

async function apiGet(path) {
  const response = await fetch(path, { method: "GET", credentials: "same-origin", headers: { Accept: "application/json" }, cache: "no-store" });
  if (response.status === 401) {
    authRedirect();
    throw new Error("Authentication required");
  }
  if (!response.ok) {
    let detail = `Request failed (${response.status})`;
    try {
      const body = await response.json();
      detail = body.error || body.message || detail;
    } catch (_) { /* Keep the status fallback. */ }
    throw new Error(detail);
  }
  return response.json();
}

function selectRole(ws, memberUser) {
  const people = Array.isArray(ws.members) ? ws.members : [];
  const member = people.find((entry) => String(entry.user_id ?? entry.userId ?? "") === String(memberUser.user_id));
  const candidate = member?.member_role || member?.role || ws.member_role || ws.memberRole || ws.current_user_role || ws.currentUserRole;
  const normalized = String(candidate || "").toLowerCase();
  return ["owner", "editor", "viewer"].includes(normalized) ? normalized : "viewer";
}
function workspaceTitle(ws) {
  return ws.workspace_name || ws.workspaceName || ws.name || `Workspace ${workspaceId}`;
}

function buildGrid() {
  refs.colgroup.replaceChildren();
  const cornerCol = document.createElement("col");
  cornerCol.className = "row-col";
  refs.colgroup.appendChild(cornerCol);
  for (let col = 0; col < COLS; col += 1) {
    const element = document.createElement("col");
    element.className = "cell-col";
    refs.colgroup.appendChild(element);
  }

  refs.head.replaceChildren();
  const corner = document.createElement("th");
  corner.scope = "col";
  corner.textContent = "#";
  corner.setAttribute("aria-label", "Row and column headers");
  refs.head.appendChild(corner);
  for (let col = 0; col < COLS; col += 1) {
    const header = document.createElement("th");
    header.scope = "col";
    header.textContent = columnName(col);
    header.id = `col-${col}`;
    refs.head.appendChild(header);
  }

  refs.body.replaceChildren();
  cellInputs.clear();
  for (let row = 0; row < ROWS; row += 1) {
    const tr = document.createElement("tr");
    const rowHeader = document.createElement("th");
    rowHeader.scope = "row";
    rowHeader.textContent = String(row + 1);
    rowHeader.id = `row-${row}`;
    tr.appendChild(rowHeader);
    for (let col = 0; col < COLS; col += 1) {
      const td = document.createElement("td");
      td.dataset.row = String(row);
      td.dataset.col = String(col);
      const input = document.createElement("input");
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.dataset.row = String(row);
      input.dataset.col = String(col);
      input.setAttribute("aria-label", `Cell ${cellKey(row, col)}`);
      input.setAttribute("aria-describedby", `row-${row} col-${col}`);
      input.readOnly = !canEdit;
      input.addEventListener("focus", () => {
        selected = { row, col };
        updateSelection();
        const raw = cells?.get(cellKey(row, col));
        input.value = raw == null ? "" : String(raw);
        updateFormulaBar();
      });
      input.addEventListener("input", () => {
        selected = { row, col };
        updateSelection();
        commitCell(row, col, input.value);
      });
      input.addEventListener("blur", () => {
        refreshCell(row, col);
        if (selected.row === row && selected.col === col) updateFormulaBar();
      });
      input.addEventListener("keydown", (event) => onCellKeydown(event, row, col));
      td.appendChild(input);
      tr.appendChild(td);
      cellInputs.set(cellKey(row, col), { input, td, row, col });
    }
    refs.body.appendChild(tr);
  }
}

function numericValue(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const text = value.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}
function formulaParts(value) {
  if (typeof value !== "string" || !value.startsWith("=")) return null;
  const match = value.match(/^=(SUM|AVERAGE|COUNT|MIN|MAX)\(\s*([A-Z]{1,2}[1-9]\d*)\s*:\s*([A-Z]{1,2}[1-9]\d*)\s*\)$/i);
  if (!match) return { error: "#FORMULA!" };
  const first = parseAddress(match[2]);
  const last = parseAddress(match[3]);
  if (!first || !last) return { error: "#REF!" };
  return { fn: match[1].toUpperCase(), first, last };
}
function evaluateCell(row, col, visiting = new Set()) {
  const key = cellKey(row, col);
  const raw = cells?.get(key);
  if (raw == null || raw === "") return "";
  const number = numericValue(raw);
  if (number !== null) return number;
  if (typeof raw !== "string" || !raw.startsWith("=")) return String(raw);
  if (visiting.has(key)) return "#CYCLE!";
  const parsed = formulaParts(raw);
  if (!parsed) return String(raw);
  if (parsed.error) return parsed.error;
  const nextVisiting = new Set(visiting);
  nextVisiting.add(key);
  const rowStart = Math.min(parsed.first.row, parsed.last.row);
  const rowEnd = Math.max(parsed.first.row, parsed.last.row);
  const colStart = Math.min(parsed.first.col, parsed.last.col);
  const colEnd = Math.max(parsed.first.col, parsed.last.col);
  const numbers = [];
  for (let r = rowStart; r <= rowEnd; r += 1) {
    for (let c = colStart; c <= colEnd; c += 1) {
      const result = evaluateCell(r, c, nextVisiting);
      if (typeof result === "string" && result.startsWith("#")) return result;
      const item = numericValue(result);
      if (item !== null) numbers.push(item);
    }
  }
  switch (parsed.fn) {
    case "SUM": return numbers.reduce((sum, value) => sum + value, 0);
    case "COUNT": return numbers.length;
    case "AVERAGE": return numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : "#DIV/0!";
    case "MIN": return numbers.length ? Math.min(...numbers) : 0;
    case "MAX": return numbers.length ? Math.max(...numbers) : 0;
    default: return "#FORMULA!";
  }
}
function rawValue(row, col) {
  const value = cells?.get(cellKey(row, col));
  return value == null ? "" : String(value);
}
function formatCell(row, col) {
  const raw = cells?.get(cellKey(row, col));
  if (raw == null || raw === "") return { value: "", formula: false, error: false };
  const isFormula = typeof raw === "string" && raw.startsWith("=");
  if (!isFormula) return { value: String(raw), formula: false, error: false };
  const result = evaluateCell(row, col);
  return { value: String(result), formula: true, error: typeof result === "string" && result.startsWith("#") };
}
function refreshCell(row, col) {
  const entry = cellInputs.get(cellKey(row, col));
  if (!entry) return;
  const { input, td } = entry;
  const isActivelyEditing = document.activeElement === input;
  const formatted = formatCell(row, col);
  if (!isActivelyEditing) input.value = formatted.value;
  input.classList.toggle("formula-result", formatted.formula);
  input.classList.toggle("error-result", formatted.error);
  input.readOnly = !canEdit;
  input.title = formatted.error ? "Unsupported or invalid formula" : formatted.formula ? `Formula result: ${formatted.value}` : "";
  td.classList.toggle("selected", selected.row === row && selected.col === col);
  if (selected.row === row && selected.col === col) {
    input.setAttribute("aria-current", "true");
  } else {
    input.removeAttribute("aria-current");
  }
  renderCellAttribution(cellKey(row, col));
}
function refreshAllCells() {
  for (let row = 0; row < ROWS; row += 1) {
    for (let col = 0; col < COLS; col += 1) refreshCell(row, col);
  }
  updateUndoButtons();
  updateFormulaBar();
}
function updateSelection() {
  const address = cellKey(selected.row, selected.col);
  refs.address.textContent = address;
  for (const [key, entry] of cellInputs) entry.td.classList.toggle("selected", key === address);
  updateFormulaBar();
  updateSelectedAttribution(address);
  renderConflictPanel();
}
function updateSelectedAttribution(address) {
  attributionForKey = address;
  const value = cells?.get(address);
  const attribution = value == null || value === "" ? null : cellAttributions.get(address);
  if (!attribution) {
    refs.attribution.textContent = "";
    refs.attribution.removeAttribute("title");
    return;
  }
  const description = attributionDescription(attribution);
  refs.attribution.textContent = description;
  refs.attribution.title = attribution.edited_at_utc ? `Server-reported UTC timestamp: ${attribution.edited_at_utc}` : description;
}
const CONFLICT = {};
function conflictEntries(address) {
  if (!cellConflicts) return [];
  return [...cellConflicts.entries()].map(([id, entry]) => ({ id, ...entry })).filter((entry) => entry.cellKey === address);
}
function preserveCellConflict(address, localValue, remoteValue) {
  if (!cellConflicts || String(localValue) === String(remoteValue)) return;
  const attribution = cellAttributions.get(address);
  const candidates = [
    { value: String(localValue), userId: String(user?.user_id || ""), editorName: user?.display_name || user?.name || user?.email || "This editor" },
    { value: String(remoteValue), userId: String(attribution?.actor_user_id || ""), editorName: attribution?.actor_display_name || "Another editor" },
  ];
  const existing = conflictEntries(address);
  const additions = candidates.filter((candidate) => !existing.some((entry) => entry.value === candidate.value && entry.userId === candidate.userId));
  if (!additions.length) return;
  doc.transact(() => {
    for (const candidate of additions) {
      const id = `${address}:${doc.clientID}:${crypto.randomUUID?.() || Date.now().toString(36)}`;
      cellConflicts.set(id, { cellKey: address, ...candidate, editedAt: new Date().toISOString() });
    }
  }, CONFLICT);
  renderConflictPanel();
}
function resolveCellConflict(address, value) {
  if (!canEdit || !cellConflicts || !cells) return;
  const entries = conflictEntries(address);
  if (entries.length < 2) return;
  doc.transact(() => {
    if (value === "") cells.delete(address); else cells.set(address, String(value));
    for (const entry of entries) cellConflicts.delete(entry.id);
  }, LOCAL);
  recordLocalAttribution(address);
  const coordinates = parseAddress(address);
  if (coordinates) refreshCell(coordinates.row, coordinates.col);
  updateFormulaBar();
  renderConflictPanel();
  showMessage(`Resolved concurrent edits in ${address}.`);
  window.setTimeout(hideMessage, 2400);
}
function renderConflictPanel() {
  if (!refs.resolveConflicts || !refs.conflictPanel) return;
  for (const [key, entry] of cellInputs) entry.td.classList.toggle("has-conflict", conflictEntries(key).length >= 2);
  const address = cellKey(selected.row, selected.col);
  const entries = conflictEntries(address);
  refs.resolveConflicts.disabled = entries.length < 2;
  refs.resolveConflicts.textContent = entries.length >= 2 ? `Review conflict (${entries.length})` : "Review conflict";
  refs.conflictPanel.hidden = entries.length < 2;
  refs.conflictAddress.textContent = address;
  refs.conflictList.replaceChildren();
  for (const entry of entries) {
    const item = document.createElement("li");
    item.className = "conflict-item";
    const description = document.createElement("span");
    description.textContent = `${entry.editorName || "Collaborator"} · ${entry.editedAt ? new Date(entry.editedAt).toLocaleString() : "time unavailable"}`;
    const value = document.createElement("code");
    value.className = "conflict-value";
    value.textContent = entry.value === "" ? "[cell deleted]" : entry.value;
    const keep = document.createElement("button");
    keep.type = "button";
    keep.className = "button tool secondary";
    keep.textContent = "Keep this";
    keep.disabled = !canEdit;
    keep.addEventListener("click", () => resolveCellConflict(address, entry.value));
    item.append(description, value, keep);
    refs.conflictList.appendChild(item);
  }
  refs.combineConflict.disabled = !canEdit || entries.length < 2 || entries.every((entry) => entry.value === "");
  refs.combineConflict.onclick = () => {
    const values = [...new Set(entries.map((entry) => entry.value).filter((value) => value !== ""))];
    resolveCellConflict(address, values.join(" | "));
  };
}

const attributionColors = ["#a34100", "#2458a6", "#08794e", "#7a3db8", "#a3215a", "#006c76", "#805c00", "#4b5563"];
function colorForActor(userId) {
  let hash = 2166136261;
  for (const character of String(userId || "")) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return attributionColors[(hash >>> 0) % attributionColors.length];
}
function attributionDescription(attribution) {
  const actor = String(attribution.actor_display_name || "Unknown editor");
  const editedAt = String(attribution.edited_at_utc || "");
  const date = editedAt ? new Date(editedAt) : null;
  const time = date && Number.isFinite(date.getTime()) ? date.toLocaleString() : editedAt || "time unavailable";
  return `Last edited by ${actor} · ${time}${date && Number.isFinite(date.getTime()) ? " (local time)" : ""}`;
}
function renderCellAttribution(address) {
  const entry = cellInputs.get(address);
  if (!entry) return;
  const value = cells?.get(address);
  const attribution = value == null || value === "" ? null : cellAttributions.get(address);
  const formulaTooltip = entry.input.classList.contains("error-result")
    ? "Unsupported or invalid formula"
    : entry.input.classList.contains("formula-result") ? `Formula result: ${entry.input.value}` : "";
  entry.td.classList.toggle("has-attribution", Boolean(attribution));
  if (!attribution) {
    delete entry.td.dataset.editorName;
    entry.td.style.removeProperty("--cell-editor-color");
    entry.td.removeAttribute("title");
    entry.input.setAttribute("aria-label", `Cell ${address}`);
    entry.input.title = formulaTooltip;
    return;
  }
  const color = colorForActor(attribution.actor_user_id);
  const description = attributionDescription(attribution);
  entry.td.dataset.editorName = String(attribution.actor_display_name || "Unknown editor").trim() || "Unknown editor";
  entry.td.style.setProperty("--cell-editor-color", color);
  entry.td.title = description;
  entry.input.setAttribute("aria-label", `Cell ${address}. ${description}`);
  entry.input.title = [formulaTooltip, description].filter(Boolean).join(" · ");
}
async function refreshAttributions() {
  const result = await apiGet(`/api/workspaces/${encodeURIComponent(workspaceId)}/sheets/attributions`);
  if (destroyed) return;
  cellAttributions.clear();
  for (const attribution of Array.isArray(result?.attributions) ? result.attributions : []) {
    if (typeof attribution.cell_key === "string") cellAttributions.set(attribution.cell_key, attribution);
  }
  for (const address of cellInputs.keys()) renderCellAttribution(address);
  updateSelectedAttribution(cellKey(selected.row, selected.col));
}
function scheduleAttributionRefresh() {
  window.clearTimeout(attributionRefreshTimer);
  attributionRefreshTimer = window.setTimeout(() => {
    refreshAttributions().catch(() => {});
  }, 450);
}
function recordLocalAttribution(address) {
  const value = cells?.get(address);
  if (value == null || value === "") {
    cellAttributions.delete(address);
    renderCellAttribution(address);
    if (address === cellKey(selected.row, selected.col)) updateSelectedAttribution(address);
    return;
  }
  if (!user?.user_id) return;
  cellAttributions.set(address, {
    cell_key: address,
    actor_user_id: user.user_id,
    actor_display_name: user.display_name || "You",
    edited_at_utc: new Date().toISOString(),
  });
  renderCellAttribution(address);
  if (address === cellKey(selected.row, selected.col)) updateSelectedAttribution(address);
}
function updateFormulaBar() {
  if (!cells || document.activeElement === refs.formula) return;
  refs.formula.value = rawValue(selected.row, selected.col);
  refs.formula.readOnly = !canEdit;
  refs.formula.setAttribute("aria-label", `Formula bar value for selected cell ${cellKey(selected.row, selected.col)}`);
}
function beginCellUndoGroup(key) {
  if (lastUndoCellKey !== null && lastUndoCellKey !== key) undoManager?.stopCapturing();
  lastUndoCellKey = key;
}
function stopCellUndoGroup() {
  undoManager?.stopCapturing();
  lastUndoCellKey = null;
}
function undoSheet() {
  stopCellUndoGroup();
  undoManager?.undo();
}
function redoSheet() {
  stopCellUndoGroup();
  undoManager?.redo();
}
function writeCell(row, col, value) {
  if (!canEdit || !cells || row < 0 || row >= ROWS || col < 0 || col >= COLS) return;
  const key = cellKey(row, col);
  const normalized = String(value);
  beginCellUndoGroup(key);
  const startedAt = performance.now();
  doc.transact(() => {
    if (normalized === "") cells.delete(key);
    else cells.set(key, normalized);
  }, LOCAL);
  recordLocalAttribution(key);
  const elapsed = Math.max(0, performance.now() - startedAt);
  refs.latency.textContent = `Local edit: ${elapsed < 1 ? "< 1 ms" : `${Math.round(elapsed)} ms`}`;
}
function insertFormula(name) {
  if (!canEdit || !cells || !["SUM", "AVERAGE", "COUNT", "MIN", "MAX"].includes(name)) return;
  stopCellUndoGroup();
  const rangeStartRow = selected.row > 0 ? 0 : Math.min(ROWS - 1, selected.row + 1);
  const rangeEndRow = selected.row > 0 ? selected.row - 1 : Math.min(ROWS - 1, selected.row + 1);
  const first = cellKey(rangeStartRow, selected.col);
  const last = cellKey(rangeEndRow, selected.col);
  const formula = `=${name}(${first}:${last})`;
  refs.formula.value = formula;
  writeCell(selected.row, selected.col, formula);
  refs.formula.focus();
  refs.formula.setSelectionRange(formula.indexOf("(") + 1, formula.length - 1);
  showMessage(`Inserted ${name} over ${first}:${last}. Edit the range in the formula bar if needed.`);
  window.setTimeout(hideMessage, 3200);
}
function commitCell(row, col, value) {
  if (!canEdit || !cells) return;
  if (value === "") {
    if (cells.has(cellKey(row, col))) writeCell(row, col, "");
    return;
  }
  if (cells.get(cellKey(row, col)) !== value) writeCell(row, col, value);
}
function clearSelectedCell() {
  if (!canEdit || !cells) return;
  const address = cellKey(selected.row, selected.col);
  const current = cells.get(address);
  if (current == null || current === "") {
    showMessage(`${address} is already empty.`);
    window.setTimeout(hideMessage, 1800);
    return;
  }
  writeCell(selected.row, selected.col, "");
  showMessage(`Deleted ${address}. Use Undo to restore it.`);
  window.setTimeout(hideMessage, 2400);
}
function updateUndoButtons() {
  if (!undoManager) return;
  refs.undo.disabled = !canEdit || undoManager.undoStack.length === 0;
  refs.redo.disabled = !canEdit || undoManager.redoStack.length === 0;
}

function navigate(row, col, focus = true) {
  const nextRow = Math.max(0, Math.min(ROWS - 1, row));
  const nextCol = Math.max(0, Math.min(COLS - 1, col));
  selected = { row: nextRow, col: nextCol };
  updateSelection();
  if (focus) {
    const target = cellInputs.get(cellKey(nextRow, nextCol))?.input;
    target?.focus();
    target?.select();
  }
}
function onCellKeydown(event, row, col) {
  if (event.altKey && !event.ctrlKey && !event.metaKey && ["=", "+"].includes(event.key)) {
    event.preventDefault();
    insertFormula("SUM");
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
    event.preventDefault();
    if (event.shiftKey) redoSheet(); else undoSheet();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
    event.preventDefault();
    redoSheet();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
    event.preventDefault();
    copySelection();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return; // Let the paste event carry text and TSV.
  if (event.key === "Enter") {
    event.preventDefault();
    navigate(row + (event.shiftKey ? -1 : 1), col);
    return;
  }
  if (event.key === "Tab") {
    event.preventDefault();
    navigate(row, col + (event.shiftKey ? -1 : 1));
    return;
  }
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const start = event.currentTarget.selectionStart;
  const end = event.currentTarget.selectionEnd;
  if (event.key === "ArrowUp") {
    event.preventDefault();
    navigate(row - 1, col);
  } else if (event.key === "ArrowDown") {
    event.preventDefault();
    navigate(row + 1, col);
  } else if (event.key === "ArrowLeft" && start === 0 && end === 0) {
    event.preventDefault();
    navigate(row, col - 1);
  } else if (event.key === "ArrowRight" && start === event.currentTarget.value.length && end === start) {
    event.preventDefault();
    navigate(row, col + 1);
  }
}

function pasteMatrix(text) {
  if (!canEdit || !cells) return;
  const matrix = String(text).replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").map((line) => line.split("\t"));
  const top = selected.row;
  const left = selected.col;
  const changed = new Set();
  stopCellUndoGroup();
  doc.transact(() => {
    matrix.forEach((line, rowOffset) => {
      line.forEach((value, colOffset) => {
        const row = top + rowOffset;
        const col = left + colOffset;
        if (row >= ROWS || col >= COLS) return;
        const key = cellKey(row, col);
        if (value === "") {
          if (cells.has(key)) { cells.delete(key); changed.add(key); }
        } else if (cells.get(key) !== value) {
          cells.set(key, value);
          changed.add(key);
        }
      });
    });
  }, LOCAL);
  stopCellUndoGroup();
  for (const key of changed) recordLocalAttribution(key);
  refs.latency.textContent = `Local edit: < 1 ms`;
  const target = cellInputs.get(cellKey(top, left))?.input;
  target?.focus();
  showMessage(`Pasted ${matrix.length} row${matrix.length === 1 ? "" : "s"} starting at ${cellKey(top, left)}.`);
  window.setTimeout(hideMessage, 2200);
}
function selectedTSV() {
  return rawValue(selected.row, selected.col);
}
function exportDisplayValue(row, col) {
  const raw = cells?.get(cellKey(row, col));
  if (raw == null) return "";
  if (typeof raw === "string" && raw.startsWith("=")) {
    const parsed = formulaParts(raw);
    if (parsed && !parsed.error && parsed.fn) return String(evaluateCell(row, col));
  }
  return String(raw);
}
function exportFileBaseName() {
  const name = String(workspaceTitle(workspace || {})).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return name || "workspace";
}
function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function xlsxCellValue(row, col) {
  const raw = cells?.get(cellKey(row, col));
  if (raw == null || raw === "") return "";
  if (typeof raw === "string" && raw.startsWith("=")) {
    const parsed = formulaParts(raw);
    if (parsed?.fn && !parsed.error) {
      return {
        formula: `${parsed.fn}(${cellKey(parsed.first.row, parsed.first.col)}:${cellKey(parsed.last.row, parsed.last.col)})`,
        result: evaluateCell(row, col),
      };
    }
  }
  const number = numericValue(raw);
  if (number !== null && String(number) === String(raw).trim()) return number;
  return String(raw);
}
function downloadXlsx() {
  try {
    const values = Array.from({ length: ROWS }, (_, row) => Array.from({ length: COLS }, (_, col) => xlsxCellValue(row, col)));
    const bytes = createXlsxBytes(values, "Sheet 1");
    const blob = new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    saveBlob(blob, `${exportFileBaseName()}-sheet.xlsx`);
  } catch (error) {
    showMessage(error.message || "The Excel workbook could not be created.", "error");
  }
}
function downloadPdf() {
  try {
    const title = workspaceTitle(workspace || {});
    const values = Array.from({ length: ROWS }, (_, row) => Array.from({ length: COLS }, (_, col) => exportDisplayValue(row, col)));
    const bytes = createSheetPdfBytes(values, title);
    saveBlob(new Blob([bytes], { type: "application/pdf" }), `${exportFileBaseName()}-sheet.pdf`);
  } catch (error) {
    showMessage(error.message || "The PDF file could not be created.", "error");
  }
}
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}
function printSheet() {
  const popup = window.open("", "_blank");
  if (!popup) {
    showMessage("Your browser blocked the print window. Allow pop-ups for this site and try again.", "error");
    return;
  }
  popup.opener = null;
  const title = workspaceTitle(workspace || {});
  const columnHeaders = Array.from({ length: COLS }, (_, col) => `<th scope="col">${columnName(col)}</th>`).join("");
  const bodyRows = Array.from({ length: ROWS }, (_, row) => {
    const cellsHtml = Array.from({ length: COLS }, (_, col) => `<td>${escapeHtml(exportDisplayValue(row, col))}</td>`).join("");
    return `<tr><th scope="row">${row + 1}</th>${cellsHtml}</tr>`;
  }).join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(title)} — Sheet 1</title><style>
    @page { size: landscape; margin: 10mm; }
    * { box-sizing: border-box; }
    body { margin: 0; color: #1b1b1f; font: 10pt Arial, sans-serif; }
    h1 { margin: 0 0 4mm; font-size: 16pt; }
    .subtitle { margin: 0 0 4mm; color: #555; font-size: 9pt; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    th, td { border: 1px solid #777; padding: 2px 3px; vertical-align: top; overflow-wrap: anywhere; white-space: pre-wrap; font-size: 7pt; }
    thead th { background: #eee; text-align: center; }
    thead th:first-child, tbody th { width: 7mm; }
    tbody th { background: #f4f0e5; text-align: right; }
  </style></head><body><h1>${escapeHtml(title)}</h1><p class="subtitle">Sheet 1 · 50 rows × 20 columns</p><table aria-label="${escapeHtml(title)} spreadsheet"><thead><tr><th scope="col">#</th>${columnHeaders}</tr></thead><tbody>${bodyRows}</tbody></table></body></html>`;
  try {
    popup.document.open();
    popup.document.write(html);
    popup.document.close();
    popup.focus();
    popup.print();
  } catch (_) {
    popup.close();
    showMessage("The print-ready sheet could not be opened. Please try again.", "error");
  }
}
async function copySelection() {
  const text = selectedTSV();
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) await navigator.clipboard.writeText(text);
    else {
      const temporary = document.createElement("textarea");
      temporary.value = text;
      temporary.style.position = "fixed";
      temporary.style.opacity = "0";
      document.body.appendChild(temporary);
      temporary.select();
      const ok = document.execCommand("copy");
      temporary.remove();
      if (!ok) throw new Error("Clipboard access unavailable");
    }
    showMessage(`Copied ${cellKey(selected.row, selected.col)}.`);
    window.setTimeout(hideMessage, 1600);
  } catch (_) {
    showMessage("Clipboard access was blocked. Select the cell value in the formula bar and copy it.");
    window.setTimeout(hideMessage, 3200);
  }
}

function bindSheetControls() {
  refs.formula.readOnly = !canEdit;
  refs.formulaPreset.disabled = !canEdit;
  refs.clearCell.disabled = !canEdit;
  refs.formula.addEventListener("input", () => writeCell(selected.row, selected.col, refs.formula.value));
  refs.formula.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      navigate(selected.row + (event.shiftKey ? -1 : 1), selected.col);
    } else if (event.key === "Escape") {
      refs.formula.value = rawValue(selected.row, selected.col);
      refs.formula.blur();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) redoSheet(); else undoSheet();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
      event.preventDefault();
      redoSheet();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
      // Native text copying is useful in the formula bar; leave it untouched.
    }
  });
  refs.formula.addEventListener("blur", updateFormulaBar);
  refs.formula.addEventListener("paste", (event) => {
    if (!canEdit) return;
    const text = event.clipboardData?.getData("text/plain");
    if (text == null) return;
    event.preventDefault();
    pasteMatrix(text);
  });
  refs.undo.addEventListener("click", undoSheet);
  refs.redo.addEventListener("click", redoSheet);
  refs.formulaPreset.addEventListener("change", () => {
    const name = refs.formulaPreset.value;
    refs.formulaPreset.value = "";
    if (name) insertFormula(name);
  });
  refs.clearCell.addEventListener("click", clearSelectedCell);
  refs.resolveConflicts.addEventListener("click", () => refs.conflictPanel.scrollIntoView({ behavior: "smooth", block: "nearest" }));
  refs.offlineToggle.disabled = !provider;
  refs.offlineToggle.addEventListener("click", () => {
    if (!provider) return;
    manualOffline = !manualOffline;
    refs.offlineToggle.textContent = manualOffline ? "Reconnect" : "Test offline";
    refs.offlineToggle.setAttribute("aria-pressed", String(manualOffline));
    refs.offlineToggle.title = manualOffline
      ? "Reconnect and sync your saved local edits"
      : "Disconnect this tab to test local editing; changes will sync when you reconnect";
    if (manualOffline) provider.disconnect();
    else if (navigator.onLine) provider.connect();
    syncState();
  });
  refs.xlsx.addEventListener("click", downloadXlsx);
  refs.pdf.addEventListener("click", downloadPdf);
  refs.print.addEventListener("click", printSheet);
  document.addEventListener("paste", (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === "formula-input") return;
    if (!canEdit || !event.clipboardData) return;
    event.preventDefault();
    pasteMatrix(event.clipboardData.getData("text/plain"));
  });
}

function syncState() {
  if (!provider) return;
  if (manualOffline || !navigator.onLine) {
    setSync("offline", localPersistenceReady ? "Offline · saved locally" : "Offline · saving locally");
  } else if (provider.wsconnected && provider.synced) {
    setSync("online", "Online · synced");
  } else if (provider.wsconnected) {
    setSync("syncing", "Connected · syncing");
  } else {
    setSync("reconnecting", "Reconnecting… · saved locally");
  }
}

function cleanup() {
  if (destroyed) return;
  destroyed = true;
  window.clearTimeout(attributionRefreshTimer);
  for (const remove of removers) remove();
  if (cells && cellsObserver) cells.off("observe", cellsObserver);
  if (cellConflicts && conflictsObserver) cellConflicts.unobserve(conflictsObserver);
  if (undoManager) {
    undoManager.off("stack-item-added", updateUndoButtons);
    undoManager.off("stack-item-popped", updateUndoButtons);
    undoManager.off("stack-cleared", updateUndoButtons);
    undoManager.destroy();
  }
  provider?.destroy();
  idb?.destroy();
  doc?.destroy();
}
let cellsObserver = null;
let conflictsObserver = null;

async function start() {
  refs.back.href = workspaceId
    ? `/tools.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room || workspaceId.replace(/^SYNC_/, ""))}`
    : "/tools.html";
  if (!workspaceId) {
    showMessage("This sheet needs a workspaceId in the URL. Open it from a workspace.", "error");
    refs.title.textContent = "Workspace not selected";
    setSync("error", "Not connected");
    return;
  }
  const roomValid = Boolean(room && /^[\w-]{1,80}$/.test(room));
  if (!roomValid) {
    showMessage("This sheet needs a valid room in the URL (room=…). No collaboration connection was started.", "error");
    setSync("error", "Room required");
  }

  try {
    const auth = await apiGet("/api/auth/me");
    user = auth.user;
    if (!user?.user_id) throw new Error("Your account session did not return a user ID. Please sign in again.");
    const workspaceResponse = await apiGet(`/api/workspaces/${encodeURIComponent(workspaceId)}`);
    workspace = workspaceResponse.workspace || workspaceResponse;
    if (!workspace || typeof workspace !== "object") throw new Error("Workspace details were not returned.");
    role = selectRole(workspace, user);
    canEdit = role === "owner" || role === "editor";
    refs.title.textContent = workspaceTitle(workspace);
    refs.role.textContent = role;
    refs.role.title = `Your workspace role is ${role}`;
    refs.permission.textContent = canEdit ? "Edits enabled" : "View only";
    refs.permission.title = canEdit ? "Editors and owners can change cells" : "Your viewer role is read-only";
    if (!canEdit) {
      refs.permission.style.background = "#f1edff";
      refs.formula.placeholder = "View only — select a cell to inspect its value";
    }
    if (roomValid) {
      doc = new Y.Doc();
      cells = doc.getMap("sheetCells");
      cellConflicts = doc.getMap("sheetCellConflicts");
      buildGrid();
      undoManager = new Y.UndoManager([cells], { trackedOrigins: new Set([LOCAL]), captureTimeout: 650 });
      undoManager.on("stack-item-added", updateUndoButtons);
      undoManager.on("stack-item-popped", updateUndoButtons);
      undoManager.on("stack-cleared", updateUndoButtons);
      cellsObserver = (eventOrEvents, transaction) => {
        if (!transaction.local) {
          const events = Array.isArray(eventOrEvents) ? eventOrEvents : [eventOrEvents];
          for (const event of events) {
            if (!event?.keysChanged) continue;
            for (const address of event.keysChanged) {
              const entry = cellInputs.get(address);
              const stored = cells.get(address);
              const remoteValue = stored == null ? "" : String(stored);
              const localDraft = entry && document.activeElement === entry.input
                ? entry.input.value
                : address === cellKey(selected.row, selected.col) && document.activeElement === refs.formula ? refs.formula.value : null;
              if (localDraft !== null && localDraft !== remoteValue) {
                preserveCellConflict(address, localDraft, remoteValue);
              }
            }
          }
        }
        refreshAllCells();
      };
      cells.observe(cellsObserver);
      conflictsObserver = renderConflictPanel;
      cellConflicts.observe(conflictsObserver);
      const onYjsUpdate = () => scheduleAttributionRefresh();
      doc.on("update", onYjsUpdate);
      removers.push(() => doc?.off("update", onYjsUpdate));

      // Browser-local persistence is scoped per workspace, as required for sheets.
      idb = new IndexeddbPersistence(`collabspace-sheet-${workspaceId}`, doc);
      const onIdbSynced = () => {
        localPersistenceReady = true;
        if (provider?.wsconnected) syncState();
        else if (manualOffline || !navigator.onLine) syncState();
      };
      idb.on("synced", onIdbSynced);
      removers.push(() => idb?.off("synced", onIdbSynced));
      const wsScheme = location.protocol === "https:" ? "wss:" : "ws:";
      const wsBase = `${wsScheme}//${location.host}`;
      // y-websocket appends the room as /ROOM; the server maps it to SYNC_${ROOM}.
      provider = new WebsocketProvider(wsBase, room, doc, { disableBc: true });
      provider.on("status", syncState);
      provider.on("sync", syncState);
      provider.on("connection-close", syncState);
      provider.on("connection-error", syncState);
      removers.push(() => provider?.off("status", syncState));
      removers.push(() => provider?.off("sync", syncState));
      removers.push(() => provider?.off("connection-close", syncState));
      removers.push(() => provider?.off("connection-error", syncState));
      const onNetwork = () => {
        if (navigator.onLine && !manualOffline) provider?.connect();
        syncState();
      };
      const onOffline = () => syncState();
      window.addEventListener("online", onNetwork);
      window.addEventListener("offline", onOffline);
      removers.push(() => window.removeEventListener("online", onNetwork));
      removers.push(() => window.removeEventListener("offline", onOffline));
    } else {
      buildGrid();
      for (const entry of cellInputs.values()) entry.input.disabled = true;
      refs.formula.disabled = true;
    }
    bindSheetControls();
    updateSelection();
    refreshAllCells();
    refreshAttributions().catch(() => {});
    if (roomValid) syncState();
    else showMessage("The page is in preview only until a valid collaboration room is provided.", "error");
    if (!canEdit) showMessage("Viewer access: this sheet is read-only. Owners and editors can make changes.");
  } catch (error) {
    if (location.pathname !== "/auth.html" && error.message !== "Authentication required") {
      refs.title.textContent = "Could not load workspace";
      refs.role.textContent = "Unavailable";
      setSync("error", "Workspace unavailable");
      showMessage(error.message || "Something went wrong while loading this sheet.", "error");
    }
  }
}

window.addEventListener("pagehide", cleanup, { once: true });
start();
