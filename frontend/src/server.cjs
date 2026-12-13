// SyncSpace server
//  - relays Yjs updates between laptops and saves each room to disk
//  - serves the built website (dist folder)
//  - REST APIs: conflicts (Inspector), history (Time-Travel), lab (Network Lab)
const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");
const Y = require("yjs");
const { setupWSConnection, setPersistence, getYDoc, docs } = require("y-websocket/bin/utils");

const PORT = process.env.PORT || 1234; // hosting sites choose the port
fs.mkdirSync("rooms", { recursive: true });

const safe = (name) => String(name).replace(/[^\w-]/g, "_").slice(0, 60);
const roomFile = (name) => "rooms/" + safe(name) + ".bin";
const historyFile = (name) => "rooms/" + safe(name) + ".history.json";

// conflicts.js is a browser module (ESM). We load it here too, so both use the same detector.
let conflicts = null;
import("./conflicts.js")
  .then((m) => { conflicts = m; })
  .catch((e) => console.error("Could not load conflicts.js:", e.message));

// =====================================================
// Board history (Time-Travel). Kept on the server, never inside the shared board,
// so it adds no work to the live canvas.
// =====================================================
const MAX_VERSIONS = 150;
const histories = new Map();

function getHistory(room) {
  const key = safe(room);
  if (!histories.has(key)) {
    let versions = [];
    try {
      if (fs.existsSync(historyFile(room))) versions = JSON.parse(fs.readFileSync(historyFile(room), "utf8"));
    } catch (e) {
      versions = [];
    }
    const last = versions[versions.length - 1];
    histories.set(key, { versions, lastJson: last ? JSON.stringify(last.state) : "", saveTimer: null });
  }
  return histories.get(key);
}

function saveHistory(room) {
  const h = getHistory(room);
  clearTimeout(h.saveTimer);
  h.saveTimer = setTimeout(function () {
    try { fs.writeFileSync(historyFile(room), JSON.stringify(h.versions)); } catch (e) { /* ignore */ }
  }, 3000);
}

const boardState = (doc) => ({
  items: doc.getMap("items").toJSON(),
  strokes: doc.getMap("strokes").toJSON(),
  connectors: doc.getMap("connectors").toJSON(),
});

function diffLabel(a, b) {
  const n = (c, w) => c + " " + w + (c === 1 ? "" : "s");
  let added = 0, removed = 0, moved = 0, resized = 0, recoloured = 0, texted = 0;
  for (const id in b.items) {
    const nw = b.items[id], old = a.items[id];
    if (!old) added++;
    else {
      if (old.x !== nw.x || old.y !== nw.y) moved++;
      if (old.w !== nw.w || old.h !== nw.h) resized++;
      if (old.color !== nw.color) recoloured++;
      if (old.text !== nw.text || old.fs !== nw.fs) texted++;
    }
  }
  for (const id in a.items) if (!b.items[id]) removed++;
  const sAdd = Object.keys(b.strokes).filter((k) => !a.strokes[k]).length;
  const sDel = Object.keys(a.strokes).filter((k) => !b.strokes[k]).length;
  const cAdd = Object.keys(b.connectors).filter((k) => !a.connectors[k]).length;
  const cDel = Object.keys(a.connectors).filter((k) => !b.connectors[k]).length;
  const parts = [];
  if (added) parts.push("added " + n(added, "item"));
  if (removed) parts.push("deleted " + n(removed, "item"));
  if (moved) parts.push("moved " + n(moved, "item"));
  if (resized) parts.push("resized " + n(resized, "item"));
  if (recoloured) parts.push("recoloured " + n(recoloured, "item"));
  if (texted) parts.push("edited text of " + n(texted, "item"));
  if (sAdd && sDel) parts.push("erased part of a drawing");
  else if (sAdd) parts.push("drew " + n(sAdd, "line"));
  else if (sDel) parts.push("erased " + n(sDel, "drawing"));
  if (cAdd) parts.push("added " + n(cAdd, "connector"));
  if (cDel) parts.push("removed " + n(cDel, "connector"));
  return parts.slice(0, 3).join(", ") || "changed the board";
}

// Who made an update? Browser updates carry their connection, which maps to the awareness name.
// Updates made by the server itself (restore, resolve) carry a text label: "server|what|who".
function authorOf(doc, origin) {
  if (typeof origin === "string") {
    const p = origin.split("|");
    if (p[0] === "server") return { author: { name: p[2] || "Server", color: "#7c5cff" }, hint: p[1] };
    return null;
  }
  const ids = doc.conns && doc.conns.get(origin);
  if (!ids) return null;
  for (const id of ids) {
    const st = doc.awareness.getStates().get(id);
    if (st && st.user) return { author: { name: st.user.name, color: st.user.color } };
  }
  return null;
}

function attachHistory(room, doc) {
  const h = getHistory(room);
  const authors = new Map();
  let hint = null, timer = null, firstAt = 0;

  function commit() {
    timer = null;
    firstAt = 0;
    const state = boardState(doc);
    const json = JSON.stringify(state);
    const who = [...authors.values()];
    const why = hint;
    authors.clear();
    hint = null;
    if (json === h.lastJson) return; // only log/settings changed, not the board
    const prev = h.lastJson ? JSON.parse(h.lastJson) : { items: {}, strokes: {}, connectors: {} };
    const num = (h.versions.length ? h.versions[h.versions.length - 1].n : 0) + 1;
    h.versions.push({
      id: "v" + num, n: num, time: Date.now(),
      authors: who.length ? who : [{ name: why ? "Server" : "Someone", color: why ? "#7c5cff" : "#999999" }],
      label: why || diffLabel(prev, state),
      itemCount: Object.keys(state.items).length,
      state,
    });
    if (h.versions.length > MAX_VERSIONS) h.versions.shift();
    h.lastJson = json;
    saveHistory(room);
  }

  doc.on("update", function (update, origin) {
    const a = authorOf(doc, origin);
    if (a) {
      authors.set(a.author.name, a.author);
      if (a.hint) hint = a.hint;
    }
    if (!firstAt) firstAt = Date.now();
    clearTimeout(timer);
    // wait until the activity pauses, but never longer than 6 seconds
    timer = setTimeout(commit, Date.now() - firstAt > 6000 ? 0 : 1500);
  });

  if (!h.versions.length && Object.keys(doc.getMap("items").toJSON()).length) {
    hint = "Starting point";
    commit();
  }
}

function applyState(doc, st) {
  const items = doc.getMap("items"), strokes = doc.getMap("strokes"), conns = doc.getMap("connectors");
  items.clear();
  strokes.clear();
  conns.clear();
  for (const [id, it] of Object.entries(st.items || {})) {
    const m = new Y.Map();
    for (const [k, v] of Object.entries(it)) if (k !== "text") m.set(k, v);
    const t = new Y.Text();
    m.set("text", t);
    items.set(id, m);
    t.insert(0, it.text || "");
  }
  for (const [id, s] of Object.entries(st.strokes || {})) {
    const m = new Y.Map();
    m.set("color", s.color);
    m.set("width", s.width);
    const arr = new Y.Array();
    m.set("points", arr);
    strokes.set(id, m);
    arr.push(s.points || []);
  }
  for (const [id, c] of Object.entries(st.connectors || {})) {
    const m = new Y.Map();
    m.set("from", c.from);
    m.set("to", c.to);
    conns.set(id, m);
  }
}

// =====================================================
// Saving each room to disk (and starting its history)
// =====================================================
setPersistence({
  bindState: async function (name, doc) {
    const file = roomFile(name);
    if (fs.existsSync(file)) {
      Y.applyUpdate(doc, fs.readFileSync(file));
    }
    let timer = null;
    doc.on("update", function () {
      clearTimeout(timer);
      timer = setTimeout(function () {
        fs.writeFileSync(file, Y.encodeStateAsUpdate(doc));
      }, 500);
    });
    attachHistory(name, doc);
  },
  writeState: async function () {},
});

// =====================================================
// Conflict helpers
// =====================================================
function peekDoc(room) {
  const live = docs.get(room);
  if (live) return live;
  const d = new Y.Doc();
  if (fs.existsSync(roomFile(room))) Y.applyUpdate(d, fs.readFileSync(roomFile(room)));
  return d;
}

const currentOf = (doc) => (target, field) => {
  const d = doc.getMap("items").get(target);
  if (!d) return undefined;
  if (field === "position") return [d.get("x"), d.get("y")];
  if (field === "size") return [d.get("w"), d.get("h")];
  if (field === "color") return d.get("color");
  if (field === "text") return d.get("text").toString();
  return "exists";
};

function applyTextDiff(ytext, newText) {
  const oldText = ytext.toString();
  let start = 0;
  while (start < oldText.length && start < newText.length && oldText[start] === newText[start]) start++;
  let oldEnd = oldText.length, newEnd = newText.length;
  while (oldEnd > start && newEnd > start && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  if (oldEnd > start) ytext.delete(start, oldEnd - start);
  if (newEnd > start) ytext.insert(start, newText.slice(start, newEnd));
}

function resolveConflict(room, body) {
  if (!conflicts) return { code: 503, body: { error: "Conflict detector is still loading" } };
  const doc = getYDoc(room);
  const list = conflicts.enrichConflicts(doc.getArray("log").toArray(), currentOf(doc), doc.getMap("resolutions").toJSON());
  const c = list.find((x) => x.id === body.id);
  if (!c) return { code: 404, body: { error: "Conflict not found" } };
  const by = String(body.by || "Someone").slice(0, 20);
  const choice = String(body.choice || "");
  const items = doc.getMap("items"), conns = doc.getMap("connectors");

  if (c.kind === "deleted") {
    if (choice === "restore") {
      const del = c.a.field === "deleted" ? c.a : c.b;
      const edit = del === c.a ? c.b : c.a;
      if (items.has(c.target)) return { code: 409, body: { error: "Item already exists" } };
      if (!del.snapshot) return { code: 409, body: { error: "No saved copy of the item" } };
      const s = Object.assign({}, del.snapshot);
      if (edit.field in s) s[edit.field] = edit.to;
      doc.transact(function () {
        const m = new Y.Map();
        m.set("type", s.type);
        m.set("x", s.position[0]);
        m.set("y", s.position[1]);
        m.set("w", s.size[0]);
        m.set("h", s.size[1]);
        m.set("color", s.color);
        const t = new Y.Text();
        m.set("text", t);
        items.set(c.target, m);
        t.insert(0, s.text || "");
        (s.links || []).forEach(function (l) {
          const link = new Y.Map();
          link.set("from", l[1]);
          link.set("to", l[2]);
          conns.set(l[0], link);
        });
        doc.getMap("resolutions").set(c.id, { choice, by, time: Date.now() });
      }, "server|restored a deleted item|" + by);
    } else {
      doc.transact(() => doc.getMap("resolutions").set(c.id, { choice: "keep-deleted", by, time: Date.now() }), "server|resolved a conflict|" + by);
    }
    return { code: 200, body: { ok: true } };
  }

  const d = items.get(c.target);
  if (!d) return { code: 409, body: { error: "The object no longer exists" } };
  const value = choice === "a" ? c.a.to : choice === "b" ? c.b.to : body.value;
  if (value === undefined || value === null) return { code: 400, body: { error: "No value to apply" } };
  doc.transact(function () {
    if (c.field === "position") { d.set("x", value[0]); d.set("y", value[1]); }
    else if (c.field === "size") { d.set("w", value[0]); d.set("h", value[1]); }
    else if (c.field === "color") d.set("color", Number(value));
    else if (c.field === "text") applyTextDiff(d.get("text"), String(value));
    doc.getMap("resolutions").set(c.id, { choice, by, time: Date.now() });
  }, "server|resolved a conflict|" + by);
  return { code: 200, body: { ok: true } };
}

// =====================================================
// Network Lab presets and reports
// =====================================================
const LAB_PROFILES = [
  { id: "stable", name: "Stable", latency: 20, jitter: 5, bandwidth: 10000, loss: 0, offline: false },
  { id: "slow", name: "Slow", latency: 400, jitter: 100, bandwidth: 256, loss: 1, offline: false },
  { id: "unstable", name: "Unstable", latency: 150, jitter: 300, bandwidth: 1000, loss: 8, offline: false },
  { id: "lossy", name: "High Packet Loss", latency: 120, jitter: 80, bandwidth: 2000, loss: 25, offline: false },
  { id: "offline", name: "Offline", latency: 0, jitter: 0, bandwidth: 10000, loss: 0, offline: true },
];
const labReports = [];

// =====================================================
// HTTP: API + the built website
// =====================================================
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function send(res, code, obj) {
  res.writeHead(code, Object.assign({ "Content-Type": "application/json", "Cache-Control": "no-store" }, CORS));
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise(function (resolve) {
    let data = "";
    req.on("data", function (c) {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on("end", function () {
      try { resolve(JSON.parse(data || "{}")); } catch (e) { resolve({}); }
    });
  });
}

const meta = (v) => { const { state, ...rest } = v; return rest; };

async function handleApi(req, res, url) {
  const p = url.split("/").filter(Boolean); // ["api", ...]
  const method = req.method;

  if (p[1] === "ping") return send(res, 200, { ok: true, t: Date.now() });

  if (p[1] === "lab") {
    if (p[2] === "profiles") return send(res, 200, { profiles: LAB_PROFILES });
    if (p[2] === "metrics" && method === "POST") {
      const body = await readBody(req);
      labReports.push(Object.assign({ received: Date.now() }, body));
      if (labReports.length > 300) labReports.shift();
      return send(res, 200, { ok: true, count: labReports.length });
    }
    if (p[2] === "metrics") return send(res, 200, { count: labReports.length, reports: labReports.slice(-50) });
  }

  if (p[1] === "rooms" && p[2]) {
    const room = p[2];

    if (p[3] === "conflicts") {
      if (!conflicts) return send(res, 503, { error: "Conflict detector is still loading" });
      if (p[4] === "resolve" && method === "POST") {
        const r = resolveConflict(room, await readBody(req));
        return send(res, r.code, r.body);
      }
      const doc = peekDoc(room);
      const list = conflicts.enrichConflicts(doc.getArray("log").toArray(), currentOf(doc), doc.getMap("resolutions").toJSON());
      return send(res, 200, { source: "server", time: Date.now(), conflicts: list });
    }

    if (p[3] === "history") {
      const h = getHistory(room);
      if (!p[4]) return send(res, 200, { versions: h.versions.map(meta) });
      const v = h.versions.find((x) => x.id === p[4]);
      if (!v) return send(res, 404, { error: "Version not found" });
      if (p[5] === "restore" && method === "POST") {
        const body = await readBody(req);
        const by = String(body.by || "Someone").slice(0, 20);
        const doc = getYDoc(room);
        doc.transact(() => applyState(doc, v.state), "server|restored version #" + v.n + "|" + by);
        return send(res, 200, { ok: true, restored: v.n });
      }
      return send(res, 200, { version: meta(v), state: v.state });
    }
  }
  return send(res, 404, { error: "Unknown API" });
}

// Also give out the built app (the dist folder), so one address serves everything
const DIST = path.join(__dirname, "..", "dist");
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const server = http.createServer(function (req, res) {
  const url = req.url.split("?")[0];
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS);
    return res.end();
  }
  if (url.startsWith("/api/")) {
    handleApi(req, res, url).catch((err) => send(res, 500, { error: err.message }));
    return;
  }
  const file = path.join(DIST, url === "/" ? "index.html" : url);
  if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("Not found. Did you run: npm run build ?");
  }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});

const wss = new WebSocket.Server({ server: server });
wss.on("connection", function (ws, req) {
  setupWSConnection(ws, req, { gc: true });
});

server.listen(PORT, "0.0.0.0", function () {
  console.log("SyncSpace server running on ws://0.0.0.0:" + PORT);
});
