// Adaptive Sync Scheduler + Network-Aware Performance Optimiser + Intelligent Sync Recovery Engine.
// Nothing here ever delays YOUR OWN editing: local edits are drawn first.
// This file only decides how often background messages (cursors, view, pings) go out,
// and it watches the connection so it can explain and repair problems.
import * as Y from "yjs";

const $ = (id) => document.getElementById(id);
const MODES = ["Normal", "Reduced", "Survival"];

// small fingerprint of a byte list (used to compare boards between laptops)
function fingerprint(bytes) {
  let h = 2166136261;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

export function createHealth({ doc, provider, awareness, idb, apiBase, toast, isOnline, isManualOffline }) {
  const perf = {
    level: 0, // 0 Normal, 1 Reduced, 2 Survival
    fps: 60,
    serverRtt: null, // measured: HTTP round trip to the server
    peerRtt: null, // measured: round trip to the slowest teammate (set by studio.js)
    optimiser: true,
    pendingBytes: 0, // measured: bytes waiting in the socket
    offlineEdits: 0, // counted: edits made while not synced
    redundant: 0, // counted: received updates that changed nothing
    converge: "No peers to compare yet",
  };
  const events = [];
  let fpsSource = () => 60;
  let busySource = () => false;
  let onLevel = () => {};
  const startedAt = performance.now();
  let calm = 0, failures = 0, lastReconnectAt = 0, syncingSince = 0, downSince = 0, wasDown = false;
  let lastLocalEdit = 0, fp = "", fpDirty = true, fpChangedAt = performance.now(), mismatchSince = 0;
  const peerChanged = new Map();
  const peerLast = new Map();

  const pill = $("health-pill");
  const panel = $("health-panel");
  const rows = $("health-rows");
  const logBox = $("health-log");
  const toggle = $("health-opt");

  function explain(text) {
    events.unshift({ t: Date.now(), text });
    if (events.length > 8) events.pop();
    paint();
  }

  // ---------- Intervals (the Adaptive Sync Scheduler) ----------
  const peers = () => Math.max(0, awareness.getStates().size - 1);
  const rtt = () => Math.max(perf.serverRtt || 0, perf.peerRtt || 0);
  // how often a drag or pen stroke is sent
  const dragMs = () => Math.round((rtt() < 80 ? 30 : rtt() < 200 ? 50 : 80) * [1, 1.6, 2.5][perf.level]);
  // how often my cursor may be sent (only while I am acting)
  const cursorMs = () => [30, 100, 250][perf.level] * (peers() > 4 ? 2 : 1);
  // how often background presence (selection, view, fingerprint) is batched
  const presenceMs = () => [60, 250, 700][perf.level];
  const pingMs = () => [2000, 4000, 8000][perf.level];
  const showCursors = () => perf.level < 2;

  // ---------- Batched presence updates ----------
  let pending = {};
  let timer = null;

  function flushPresence() {
    clearTimeout(timer);
    timer = null;
    let batch = pending;
    pending = {};
    // priority: while I am dragging or drawing, only the cursor goes out. The rest waits.
    if (busySource()) {
      const hold = {};
      for (const k of ["view", "selected", "fp"]) {
        if (k in batch) {
          hold[k] = batch[k];
          delete batch[k];
        }
      }
      if (Object.keys(hold).length) {
        pending = hold;
        timer = setTimeout(flushPresence, 400);
      }
    }
    const keys = Object.keys(batch);
    if (!keys.length) return;
    const cur = awareness.getLocalState() || {};
    if (!keys.some((k) => JSON.stringify(cur[k]) !== JSON.stringify(batch[k]))) return;
    awareness.setLocalState(Object.assign({}, cur, batch)); // one message for all fields
  }

  function queuePresence(field, value, immediate) {
    pending[field] = value;
    if (immediate) flushPresence();
    else if (!timer) timer = setTimeout(flushPresence, presenceMs());
  }

  // ---------- Panel ----------
  function paint() {
    pill.textContent = "Health: " + (perf.optimiser ? MODES[perf.level] : "Optimiser off") + " | " + Math.round(perf.fps) + " fps";
    pill.className = "pill health l" + (perf.optimiser ? perf.level : 0);
    if (panel.hidden) return;
    const data = [
      ["Mode", MODES[perf.level] + (perf.optimiser ? "" : " (optimiser off)"), ""],
      ["FPS", String(Math.round(perf.fps)), "measured"],
      ["Server round trip", perf.serverRtt == null ? "-" : perf.serverRtt + " ms", "measured"],
      ["Teammate round trip", perf.peerRtt == null ? "-" : Math.round(perf.peerRtt) + " ms", "measured"],
      ["Sync delay (one way)", perf.peerRtt == null ? "-" : "about " + Math.round(perf.peerRtt / 2) + " ms", "estimated"],
      ["Unsent bytes in socket", perf.pendingBytes + " B", "measured"],
      ["Offline edits waiting", String(perf.offlineEdits), "counted"],
      ["Updates that changed nothing", String(perf.redundant), "counted"],
      ["Boards identical?", perf.converge, "checked"],
    ];
    rows.textContent = "";
    data.forEach(function ([k, v, tag]) {
      const row = document.createElement("div");
      row.className = "hrow";
      const a = document.createElement("span");
      a.textContent = k;
      const b = document.createElement("b");
      b.textContent = v;
      row.append(a, b);
      if (tag) {
        const t = document.createElement("i");
        t.textContent = tag;
        row.append(t);
      }
      rows.append(row);
    });
    logBox.textContent = "";
    if (!events.length) logBox.textContent = "Nothing needed fixing so far.";
    events.forEach(function (e) {
      const d = document.createElement("div");
      d.className = "hlog";
      d.textContent = new Date(e.t).toLocaleTimeString() + "  " + e.text;
      logBox.append(d);
    });
  }

  pill.addEventListener("click", function () {
    panel.hidden = !panel.hidden;
    paint();
  });
  toggle.addEventListener("change", function () {
    perf.optimiser = toggle.checked;
    if (!perf.optimiser && perf.level !== 0) {
      perf.level = 0;
      onLevel(0);
    }
    explain(perf.optimiser ? "Optimiser switched on." : "Optimiser switched off. Every update is sent at full speed.");
  });

  // ---------- Network-Aware Performance Optimiser ----------
  function evaluate() {
    perf.fps = fpsSource();
    if (performance.now() - startedAt < 4000 || document.hidden || !perf.optimiser) return paint();
    const r = rtt();
    let want = 0;
    if (perf.fps < 30 || r > 400) want = 1;
    if (perf.fps < 18 || r > 1000) want = 2;
    if (want > perf.level) {
      perf.level = want;
      calm = 0;
      onLevel(want);
      explain("Switched to " + MODES[want] + " mode (" + Math.round(perf.fps) + " fps, round trip " + (r ? r + " ms" : "unknown") + "). Fewer background messages and effects. Your own editing stays instant.");
    } else if (want < perf.level) {
      if (++calm >= 5) {
        perf.level--;
        calm = 0;
        onLevel(perf.level);
        explain("Conditions improved. Back to " + MODES[perf.level] + " mode.");
      }
    } else calm = 0;
    paint();
  }
  setInterval(evaluate, 1000);

  // ---------- Measurements ----------
  async function pingServer() {
    if (isOnline() && !document.hidden) {
      const t0 = performance.now();
      try {
        const ctl = new AbortController();
        const to = setTimeout(() => ctl.abort(), 4000);
        const r = await fetch(apiBase + "/api/ping?t=" + Date.now(), { signal: ctl.signal, cache: "no-store" });
        clearTimeout(to);
        if (!r.ok) throw new Error("bad");
        perf.serverRtt = Math.round(performance.now() - t0);
        failures = 0;
      } catch (e) {
        perf.serverRtt = null;
        failures++;
      }
    } else {
      perf.serverRtt = null;
      failures = 0;
    }
    setTimeout(pingServer, Math.round(pingMs() * 1.5));
  }
  pingServer();

  setInterval(function () {
    perf.pendingBytes = provider.ws && provider.ws.bufferedAmount ? provider.ws.bufferedAmount : 0;
  }, 1000);

  // ---------- Pending and redundant updates ----------
  doc.on("update", function (update, origin) {
    fpDirty = true;
    if (origin === provider || origin === idb) return;
    lastLocalEdit = performance.now();
    if (!provider.wsconnected || !provider.synced) perf.offlineEdits++;
  });
  // an update that arrives from the server but changes nothing was already applied
  doc.on("afterTransaction", function (tr) {
    if (tr.origin === provider && tr.changed.size === 0 && tr.deleteSet.clients.size === 0) perf.redundant++;
  });

  // ---------- Intelligent Sync Recovery Engine ----------
  function resync(reason) {
    lastReconnectAt = performance.now();
    provider.disconnect();
    setTimeout(function () {
      if (!isManualOffline()) provider.connect();
    }, 300);
    explain(reason);
    toast(["Sync recovery: ", reason]);
  }

  provider.on("status", function (e) {
    if (e.status === "disconnected") {
      if (!downSince) downSince = performance.now();
      wasDown = true;
    } else if (e.status === "connected") {
      downSince = 0;
    }
  });
  provider.on("sync", function (isSynced) {
    if (!isSynced) return;
    syncingSince = 0;
    if (wasDown) {
      wasDown = false;
      const n = perf.offlineEdits;
      perf.offlineEdits = 0;
      explain("Reconnected. Sent " + n + " edit(s) made while offline and received your teammates' changes. Checking that all boards match...");
    } else {
      perf.offlineEdits = 0;
    }
  });

  function checkStall() {
    const now = performance.now();
    if (isManualOffline() || !navigator.onLine) return;
    if (provider.wsconnected && failures >= 2 && now - lastReconnectAt > 15000) {
      failures = 0;
      return resync("The server stopped answering for about 6 s while the connection looked open (a stalled socket). Reconnected.");
    }
    if (provider.wsconnected && !provider.synced) {
      if (!syncingSince) syncingSince = now;
      else if (now - syncingSince > 8000 && now - lastReconnectAt > 15000) {
        syncingSince = 0;
        return resync("Synchronisation stayed on 'Syncing' for 8 s. Restarted the sync handshake.");
      }
    } else syncingSince = 0;
    if (!provider.wsconnected && downSince && now - downSince > 15000 && now - lastReconnectAt > 30000) {
      lastReconnectAt = now;
      provider.connect();
      explain("Still disconnected after 15 s. Tried to reconnect again.");
    }
  }
  setInterval(checkStall, 2000);

  // Verify that all laptops hold the same board: compare a fingerprint of what each has applied
  setInterval(function () {
    if (!fpDirty) return;
    fpDirty = false;
    const h = fingerprint(Y.encodeStateVector(doc));
    if (h !== fp) {
      fp = h;
      fpChangedAt = performance.now();
      queuePresence("fp", h);
    }
  }, 1500);

  awareness.on("change", function () {
    const now = performance.now();
    awareness.getStates().forEach(function (st, id) {
      if (id === doc.clientID || !st.fp) return;
      if (peerLast.get(id) !== st.fp) {
        peerLast.set(id, st.fp);
        peerChanged.set(id, now);
      }
    });
  });

  setInterval(function () {
    if (!isOnline() || !provider.synced) return;
    const now = performance.now();
    const others = [];
    awareness.getStates().forEach((st, id) => id !== doc.clientID && st.fp && others.push([id, st.fp]));
    if (!others.length) {
      perf.converge = "No peers to compare yet";
      return;
    }
    const diff = others.filter(([, f]) => f !== fp);
    if (!diff.length) {
      perf.converge = "Verified: identical with " + others.length + " teammate(s)";
      mismatchSince = 0;
      return;
    }
    const quiet = now - fpChangedAt > 4000 && diff.every(([id]) => now - (peerChanged.get(id) || 0) > 4000) && now - lastLocalEdit > 4000;
    if (!quiet) {
      perf.converge = "Checking (edits in progress)";
      mismatchSince = 0;
      return;
    }
    if (!mismatchSince) mismatchSince = now;
    perf.converge = "Differs from " + diff.length + " teammate(s)";
    if (now - mismatchSince > 6000 && now - lastReconnectAt > 20000) {
      mismatchSince = 0;
      resync("Boards stayed different for 6 s although nobody was editing. Reconnected to force a fresh sync.");
    }
  }, 2000);

  paint();

  return {
    perf,
    dragMs,
    cursorMs,
    presenceMs,
    pingMs,
    showCursors,
    queuePresence,
    flushPresence,
    paint,
    setFpsSource: (f) => (fpsSource = f),
    setBusySource: (f) => (busySource = f),
    setOnLevel: (f) => (onLevel = f),
  };
}
