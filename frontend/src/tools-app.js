const byId = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const workspaceId = params.get("workspaceId") || "";
const suppliedRoom = params.get("room") || "";
const room = suppliedRoom || workspaceId.replace(/^SYNC_/, "");
const notice = byId("workspace-notice");

function setNotice(message) {
  notice.textContent = message;
  notice.classList.add("visible");
}

function disableToolLinks() {
  for (const id of ["open-spreadsheet", "open-document", "open-presentation", "open-whiteboard", "open-files"]) {
    const link = byId(id);
    link.href = "/workspace.html";
    link.setAttribute("aria-disabled", "true");
    link.tabIndex = -1;
  }
}

async function loadChooser() {
  if (!workspaceId || !/^[\w-]{1,80}$/.test(room)) {
    byId("workspace-name").textContent = "No workspace selected";
    byId("back-link").href = "/workspace.html";
    disableToolLinks();
    setNotice("Create or select a workspace first.");
    return;
  }

  byId("open-spreadsheet").href = `/sheets.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}`;
  byId("open-document").href = `/document.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}&documentId=main`;
  byId("open-presentation").href = `/slides.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}&presentationId=main`;
  byId("open-whiteboard").href = `/studio.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}`;
  byId("open-files").href = `/files.html?workspaceId=${encodeURIComponent(workspaceId)}`;

  try {
    const authResponse = await fetch("/api/auth/me", { credentials: "same-origin", cache: "no-store" });
    if (authResponse.status === 401) {
      location.assign("/auth.html?mode=login");
      return;
    }
    if (!authResponse.ok) throw new Error(`Sign-in check failed (${authResponse.status}).`);

    const workspaceResponse = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    const payload = await workspaceResponse.json().catch(() => ({}));
    if (!workspaceResponse.ok) throw new Error(payload.error || payload.message || `Workspace request failed (${workspaceResponse.status}).`);
    const workspace = payload.workspace || payload;
    byId("workspace-name").textContent = workspace.workspace_name || workspace.workspaceName || "Selected workspace";
    byId("back-link").href = `/workspace.html?workspaceId=${encodeURIComponent(workspaceId)}`;
    byId("open-spreadsheet").href = `/sheets.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}`;
    byId("open-document").href = `/document.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}&documentId=main`;
    byId("open-presentation").href = `/slides.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}&presentationId=main`;
    byId("open-whiteboard").href = `/studio.html?workspaceId=${encodeURIComponent(workspaceId)}&room=${encodeURIComponent(room)}`;
    byId("open-files").href = `/files.html?workspaceId=${encodeURIComponent(workspaceId)}`;
  } catch (error) {
    byId("workspace-name").textContent = "Workspace unavailable";
    byId("back-link").href = "/workspace.html";
    disableToolLinks();
    setNotice(error.message || "Could not load the selected workspace.");
  }
}

loadChooser();
