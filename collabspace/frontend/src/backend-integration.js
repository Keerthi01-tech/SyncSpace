import * as Y from "yjs";

const $ = (id) => document.getElementById(id);
const API_BASE = (import.meta.env.VITE_API_BASE || "/api").replace(/\/$/, "");

function encodeBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function setText(id, value) {
  const element = $(id);
  if (element) element.textContent = String(value);
}

function displayNumber(value, suffix = "", digits = 0) {
  return Number.isFinite(Number(value)) ? `${Number(value).toFixed(digits)}${suffix}` : "—";
}

export function createBackendIntegration({ workspaceId, user, provider, doc, persistenceReady, getMetrics, applyPolicy }) {
  const workspacePath = `/workspaces/${encodeURIComponent(workspaceId)}`;
  let membershipReady = false;
  let registrationPromise = null;
  let telemetryTimer = null;
  let lastRecoveryAt = 0;
  let lastPolicy = null;
  let lastScheduler = null;
  let destroyed = false;

  function updateConnectionLabel(text, state = "neutral") {
    const pill = $("perf-toggle");
    if (!pill) return;
    pill.dataset.state = state;
    setText("perf-toggle-label", text);
  }

  function setPanel(open) {
    const panel = $("perf-panel");
    const toggle = $("perf-toggle");
    if (!panel || !toggle) return;
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
  }

  async function request(path, options = {}) {
    const response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        "x-user-id": user.id,
        ...(options.headers || {})
      }
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload.error || `Backend request failed (${response.status})`);
    }
    return payload;
  }

  async function ensureMembership() {
    if (membershipReady) return;
    if (registrationPromise) return registrationPromise;
    registrationPromise = (async () => {
      let lastError;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          await request("/users", {
            method: "POST",
            body: JSON.stringify({
              userId: user.id,
              displayName: user.name,
              role: "editor",
              colorHex: user.color
            })
          });
          await request("/workspaces/join", {
            method: "POST",
            body: JSON.stringify({
              workspaceId,
              userId: user.id,
              displayName: user.name,
              role: "editor"
            })
          });
          membershipReady = true;
          setText("perf-user", `${user.name} · ${user.id}`);
          return;
        } catch (error) {
          lastError = error;
          await new Promise((resolve) => setTimeout(resolve, Math.min(250 * (attempt + 1), 1400)));
        }
      }
      throw lastError || new Error("Could not join this workspace.");
    })();
    try {
      await registrationPromise;
    } finally {
      registrationPromise = null;
    }
  }

  function renderPolicy(decision) {
    const policy = decision?.policy || decision?.decision?.policy || {};
    const directives = policy.client_directives || {};
    if (!Object.keys(directives).length) return;
    lastPolicy = policy;
    applyPolicy(policy);
    const mode = policy.mode || decision.mode || "BALANCED";
    updateConnectionLabel(`Optimizer · ${mode.replaceAll("_", " ").toLowerCase()}`, "ready");
    setText("perf-mode", mode.replaceAll("_", " "));
    setText("perf-directives", [
      directives.use_viewport_culling ? "Viewport culling" : null,
      directives.reduce_nonessential_animations ? "Reduced motion" : null,
      directives.reduce_expensive_canvas_effects ? "Reduced effects" : null,
      directives.defer_offscreen_rendering ? "Deferred offscreen work" : null,
      `Presence ≤ ${directives.recommended_presence_rate_hz ?? policy.cursor_update_hz ?? 25} Hz`
    ].filter(Boolean).join(" · "));
  }

  function renderScheduler(scheduler) {
    if (!scheduler) return;
    lastScheduler = scheduler;
    const policy = scheduler.policy || scheduler.scheduler_policy || {};
    const counters = scheduler.counters || {};
    const coalesced = counters.awareness_frames_coalesced ?? counters.cursor_events_coalesced ?? 0;
    const flushed = counters.awareness_frames_flushed ?? counters.cursor_events_flushed ?? 0;
    setText("perf-scheduler", `${policy.mode || "BALANCED"} · ${policy.awarenessCoalesceMs ?? policy.awareness_coalesce_ms ?? 40} ms awareness window`);
    setText("perf-coalescing", `${coalesced} coalesced · ${flushed} flushed`);
  }

  function renderMetrics(metrics) {
    if (!metrics) return;
    setText("perf-fps", displayNumber(metrics.fps, " fps", 0));
    setText("perf-frame", displayNumber(metrics.frame_time_ms, " ms", 1));
    setText("perf-rtt", displayNumber(metrics.rtt_ms, " ms", 0));
    setText("perf-jitter", displayNumber(metrics.jitter_ms, " ms", 0));
    setText("perf-objects", displayNumber(metrics.object_count, "", 0));
    setText("perf-visible", displayNumber(metrics.visible_object_count, "", 0));
    setText("perf-users", displayNumber(metrics.concurrent_users, "", 0));
    setText("perf-sampled-at", `Last browser sample: ${new Date().toLocaleTimeString()}`);
  }

  async function refreshStatus() {
    await ensureMembership();
    const [optimizer, scheduler] = await Promise.all([
      request(`${workspacePath}/performance-optimizer`),
      request(`${workspacePath}/sync-scheduler/status`)
    ]);
    renderPolicy(optimizer.latest || optimizer);
    renderScheduler(scheduler);
    setText("perf-api", "Connected");
    return { optimizer, scheduler };
  }

  async function sendTelemetry() {
    if (destroyed || !provider.wsconnected || !provider.synced) return;
    try {
      await ensureMembership();
      const metrics = getMetrics();
      if (!metrics || !Number.isFinite(metrics.fps) || !Number.isFinite(metrics.frame_time_ms)) return;
      renderMetrics(metrics);
      const response = await request(`${workspacePath}/performance/telemetry`, {
        method: "POST",
        body: JSON.stringify({ userId: user.id, source_origin: "live_browser", ...metrics })
      });
      renderPolicy(response.optimization || response);
      await refreshStatus();
      setText("perf-sampled-at", `Last browser sample: ${new Date().toLocaleTimeString()}`);
    } catch (error) {
      setText("perf-api", error.message);
      updateConnectionLabel("Backend · retrying", "error");
    }
  }

  async function verifyRecovery(reason = "RECONNECT") {
    if (destroyed || !provider.wsconnected || !provider.synced || Date.now() - lastRecoveryAt < 1800) return;
    lastRecoveryAt = Date.now();
    try {
      await ensureMembership();
      setText("perf-recovery", "Checking local and server replicas…");
      const started = await request(`${workspacePath}/sync-recovery/start`, {
        method: "POST",
        body: JSON.stringify({
          userId: user.id,
          sessionId: `YWS_${doc.clientID}`,
          reason,
          lastKnownSequenceNo: null
        })
      });
      const recovery = started.recovery;
      if (Number(recovery?.pending_before || 0) > 0) {
        await request(`${workspacePath}/sync-recovery/${encodeURIComponent(recovery.recovery_id)}/flush-queued`, {
          method: "POST",
          body: JSON.stringify({ userId: user.id, networkMetrics: {} })
        });
        await new Promise((resolve) => setTimeout(resolve, 450));
      }

      let result;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const stateVector = encodeBase64(Y.encodeStateVector(doc));
        const verified = await request(`${workspacePath}/sync-recovery/${encodeURIComponent(recovery.recovery_id)}/verify`, {
          method: "POST",
          body: JSON.stringify({ userId: user.id, clientStateVectorB64: stateVector })
        });
        result = verified.result;
        if (result?.converged) break;
        if (attempt === 0 && provider.wsconnected) {
          await new Promise((resolve) => setTimeout(resolve, 900));
        }
      }
      if (result?.converged) {
        setText("perf-recovery", `Replicas converged · ${result.status}`);
      } else {
        setText("perf-recovery", "Sync is still catching up. Local IndexedDB changes are retained; verification will retry on the next sync.");
      }
    } catch (error) {
      setText("perf-recovery", `Recovery check unavailable: ${error.message}`);
    }
  }

  async function onSynced(isSynced) {
    if (!isSynced || !provider.wsconnected || destroyed) return;
    try {
      // IndexedDB and the websocket provider both merge into this Y.Doc; wait for
      // the local restore before asking the backend to verify replica convergence.
      await persistenceReady;
      if (destroyed || !provider.wsconnected || !provider.synced) return;
      await ensureMembership();
      setText("perf-api", "Connected");
      await Promise.allSettled([refreshStatus(), verifyRecovery("YJS_SYNCED")]);
      await sendTelemetry();
      if (!telemetryTimer) telemetryTimer = window.setInterval(sendTelemetry, 15000);
    } catch (error) {
      setText("perf-api", error.message);
      updateConnectionLabel("Backend · retrying", "error");
    }
  }

  function onStatus(event) {
    if (event?.status === "disconnected") {
      setText("perf-api", "Waiting for the collaboration server");
      updateConnectionLabel("Optimizer · offline", "offline");
      return;
    }
    if (event?.status === "connected") {
      setText("perf-api", "Connected · loading workspace");
      ensureMembership().catch((error) => {
        setText("perf-api", error.message);
        updateConnectionLabel("Backend · retrying", "error");
      });
    }
  }

  const toggle = $("perf-toggle");
  toggle?.addEventListener("click", () => setPanel($("perf-panel")?.hidden !== false));
  $("perf-close")?.addEventListener("click", () => setPanel(false));
  $("perf-refresh")?.addEventListener("click", async () => {
    setText("perf-api", "Refreshing…");
    try {
      await refreshStatus();
      await sendTelemetry();
    } catch (error) {
      setText("perf-api", error.message);
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && $("perf-panel") && !$("perf-panel").hidden) setPanel(false);
  });

  provider.on("status", onStatus);
  provider.on("sync", onSynced);
  updateConnectionLabel("Optimizer · connecting", "neutral");
  setText("perf-user", `${user.name} · ${user.id}`);

  return {
    setPanel,
    async refresh() {
      try {
        await refreshStatus();
        await sendTelemetry();
      } catch (error) {
        setText("perf-api", error.message);
      }
    },
    destroy() {
      destroyed = true;
      if (telemetryTimer) window.clearInterval(telemetryTimer);
      provider.off("status", onStatus);
      provider.off("sync", onSynced);
    }
  };
}
