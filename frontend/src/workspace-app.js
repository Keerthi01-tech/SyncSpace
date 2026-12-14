import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";

const byId = (id) => document.getElementById(id);
const state = { user: null, workspaces: [], active: null, members: [], summary: null, tab: 'overview', auditLoadedFor: null, busy: false };
let toastTimer;
let summaryPollTimer = null;

function node(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined && text !== null) item.textContent = String(text);
  return item;
}

function setNotice(message, kind = 'error') {
  const notice = byId('page-notice');
  notice.textContent = message;
  notice.classList.toggle('visible', Boolean(message));
  notice.classList.toggle('success', kind === 'success');
}

function showToast(message) {
  const toast = byId('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3200);
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    credentials: 'same-origin',
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
  });
  if (response.status === 401) {
    window.location.assign('/auth.html');
    throw new Error('Your session has ended. Redirecting to sign in…');
  }
  let payload = {};
  const raw = await response.text();
  if (raw) {
    try { payload = JSON.parse(raw); } catch { payload = {}; }
  }
  if (!response.ok) {
    throw new Error(payload.message || payload.error || `Request failed (${response.status}).`);
  }
  return payload;
}

function workspaceId() { return state.active?.workspace_id || ''; }
function roomId() { return workspaceId().replace(/^SYNC_/, ''); }
function isOwner() { return state.active?.member_role === 'owner'; }
function displayCount(value) { return value === null || value === undefined || value === '' ? '—' : Number.isFinite(Number(value)) ? String(value) : '—'; }

function updateUser(user) {
  state.user = user;
  const name = user?.display_name || user?.email || 'Team member';
  byId('user-name').textContent = name;
  const initials = name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
  byId('user-avatar').textContent = initials || 'S';
}

function updateWorkspaceSelect() {
  const select = byId('workspace-select');
  select.replaceChildren();
  if (!state.workspaces.length) {
    const option = node('option', '', 'No workspaces yet');
    option.value = '';
    select.append(option);
    select.disabled = true;
    return;
  }
  for (const workspace of state.workspaces) {
    const option = node('option', '', workspace.workspace_name || 'Untitled workspace');
    option.value = workspace.workspace_id;
    option.selected = workspace.workspace_id === workspaceId();
    select.append(option);
  }
  select.disabled = false;
}

function setTab(tab) {
  state.tab = tab;
  document.querySelectorAll('[data-tab]').forEach((button) => button.setAttribute('aria-selected', String(button.dataset.tab === tab)));
  byId('overview-panel').hidden = tab !== 'overview';
  byId('activity-panel').hidden = tab !== 'activity';
  if (tab === 'activity') loadAudit();
}

function updateLinks() {
  const id = workspaceId();
  const room = roomId();
  const enabled = Boolean(id);
  const toolsLink = byId('workspace-tools-link');
  toolsLink.href = enabled ? `/tools.html?workspaceId=${encodeURIComponent(id)}&room=${encodeURIComponent(room)}` : '/tools.html';
  toolsLink.setAttribute('aria-disabled', String(!enabled));
  toolsLink.title = enabled ? 'Back to tools for this workspace' : 'Create or select a workspace first.';
  byId('workspace-tools-subtitle').textContent = enabled ? 'Choose a tool to open.' : 'Create a workspace first.';
  const links = [
    ['open-studio', enabled ? `/studio.html?workspaceId=${encodeURIComponent(id)}&room=${encodeURIComponent(room)}` : '/workspace.html'],
    ['open-sheets', enabled ? `/tools.html?workspaceId=${encodeURIComponent(id)}&room=${encodeURIComponent(room)}` : '/workspace.html'],
    ['open-files', enabled ? `/files.html?workspaceId=${encodeURIComponent(id)}` : '/workspace.html'],
  ];
  for (const [elementId, href] of links) {
    const link = byId(elementId);
    link.href = href;
    link.setAttribute('aria-disabled', String(!enabled));
    link.classList.toggle('disabled-link', !enabled);
    link.title = enabled ? '' : 'Create or select a workspace first.';
  }
}

async function refreshLiveSummary() {
  const id = workspaceId();
  if (!id || document.visibilityState !== 'visible') return;
  try {
    const summary = await api(`/api/workspaces/${encodeURIComponent(id)}/summary`);
    if (workspaceId() !== id) return;
    byId('metric-online').textContent = displayCount(summary?.online_members);
    byId('metric-edits').textContent = displayCount(summary?.edits_today);
    byId('metric-recoveries').textContent = displayCount(summary?.pending_recoveries);
  } catch {
    // Keep the last known values; the normal workspace load displays connection errors.
  }
}

function resetWorkspaceView() {
  state.summary = null;
  state.members = [];
  state.auditLoadedFor = null;
  byId('workspace-title').textContent = 'Choose a workspace';
  byId('workspace-subtitle').textContent = 'Your collaboration snapshot will appear here.';
  byId('workspace-role').hidden = true;
  byId('metric-online').textContent = '—';
  byId('metric-edits').textContent = '—';
  byId('metric-recoveries').textContent = '—';
  byId('metric-members').textContent = '—';
  byId('member-count-copy').textContent = 'People who belong to this workspace.';
  byId('activity-chart').replaceChildren(node('p', 'chart-empty', 'Activity data will appear when available.'));
  byId('member-list').replaceChildren(node('div', 'empty-state', 'Choose a workspace to see its members.'));
  byId('audit-list').replaceChildren(node('div', 'empty-state', 'Select a workspace to load its activity.'));
  byId('invite-card').hidden = true;
  byId('invite-result').hidden = true;
}

function renderSummary(summary) {
  state.summary = summary || {};
  byId('metric-online').textContent = displayCount(summary?.online_members);
  byId('metric-edits').textContent = displayCount(summary?.edits_today);
  byId('metric-recoveries').textContent = displayCount(summary?.pending_recoveries);
  const total = state.active?.member_count;
  byId('metric-members').textContent = displayCount(total);

  const chart = byId('activity-chart');
  chart.replaceChildren();
  const days = Array.isArray(summary?.activity_by_day) ? summary.activity_by_day : [];
  if (!days.length) {
    chart.append(node('p', 'chart-empty', 'No activity data is available for this workspace yet.'));
    return;
  }
  const counts = days.map((entry) => Number(entry?.count)).filter(Number.isFinite);
  if (!counts.length) {
    chart.append(node('p', 'chart-empty', 'No activity data is available for this workspace yet.'));
    return;
  }
  const max = Math.max(...counts, 1);
  for (const entry of days) {
    const count = Number(entry?.count);
    if (!Number.isFinite(count)) continue;
    const column = node('div', 'bar-item');
    column.setAttribute('role', 'img');
    column.setAttribute('aria-label', `${entry.day || 'Day'}: ${count} events`);
    column.append(node('span', 'bar-value', count));
    const track = node('span', 'bar-track');
    const bar = node('span', 'bar');
    bar.style.height = `${Math.max(4, Math.round((count / max) * 88))}px`;
    track.append(bar);
    column.append(track, node('span', 'bar-day', entry.day || '—'));
    chart.append(column);
  }
}

function renderMembers(members) {
  state.members = Array.isArray(members) ? members : [];
  const list = byId('member-list');
  list.replaceChildren();
  byId('member-count-copy').textContent = `${state.members.length} ${state.members.length === 1 ? 'person' : 'people'} in this workspace.`;
  byId('invite-card').hidden = !isOwner();
  if (!state.members.length) {
    list.append(node('div', 'empty-state', 'No members are listed for this workspace yet.'));
    return;
  }
  for (const member of state.members) {
    const row = node('div', 'member-row');
    const main = node('div', 'member-main');
    const name = member.display_name || member.email || 'Workspace member';
    const avatar = node('span', 'avatar', name.trim().slice(0, 1).toUpperCase() || '?');
    avatar.setAttribute('aria-hidden', 'true');
    const info = node('div', 'member-info');
    info.append(node('span', 'member-name', name));
    if (member.email) info.append(node('span', 'member-email', member.email));
    main.append(avatar, info);
    const actions = node('div', 'member-actions');
    if (isOwner() && member.user_id !== state.user?.user_id && member.member_role !== 'owner') {
      const role = document.createElement('select');
      role.setAttribute('aria-label', `Change ${name}'s role`);
      role.dataset.memberRole = member.user_id;
      for (const value of ['editor', 'viewer']) {
        const option = node('option', '', value[0].toUpperCase() + value.slice(1));
        option.value = value;
        option.selected = member.member_role === value;
        role.append(option);
      }
      const remove = node('button', 'btn danger small', 'Remove');
      remove.type = 'button';
      remove.dataset.removeMember = member.user_id;
      actions.append(role, remove);
    } else {
      actions.append(node('span', 'role-pill', member.member_role || 'member'));
    }
    if (member.member_status && member.member_status !== 'active') {
      const status = node('span', 'role-pill', member.member_status);
      actions.append(status);
    }
    row.append(main, actions);
    list.append(row);
  }
}

function formatWhen(value) {
  if (!value) return 'Time unavailable';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function renderAudit(events) {
  const list = byId('audit-list');
  list.replaceChildren();
  if (!Array.isArray(events) || !events.length) {
    list.append(node('div', 'empty-state', 'No activity has been recorded for this workspace yet.'));
    state.auditLoadedFor = workspaceId();
    return;
  }
  const actionLabels = {
    'sheet.cells_edited': 'edited spreadsheet cells',
    'file.downloaded': 'downloaded a file',
    'document.update_batch': 'edited shared content'
  };
  for (const event of events) {
    const row = node('article', 'audit-row');
    const content = node('div');
    const actor = event.actor_display_name || 'Someone';
    const action = actionLabels[event.action] || event.action || 'updated';
    const resource = [event.resource_type, event.resource_id].filter(Boolean).join(' · ');
    content.append(node('p', 'audit-title', `${actor} ${action}${resource ? ` · ${resource}` : ''}`));
    if (event.detail_json !== undefined && event.detail_json !== null && event.detail_json !== '') {
      let detail = event.detail_json;
      if (typeof detail !== 'string') detail = JSON.stringify(detail, null, 2);
      else {
        try { detail = JSON.stringify(JSON.parse(detail), null, 2); } catch { /* Preserve plain-text event details. */ }
      }
      content.append(node('p', 'audit-detail', detail));
    }
    row.append(content, node('time', 'audit-time', formatWhen(event.created_at_utc)));
    list.append(row);
  }
  state.auditLoadedFor = workspaceId();
}

async function loadAudit(force = false) {
  const id = workspaceId();
  if (!id || (!force && state.auditLoadedFor === id)) return;
  const list = byId('audit-list');
  list.replaceChildren(node('div', 'empty-state', 'Loading workspace activity…'));
  try {
    const result = await api(`/api/workspaces/${encodeURIComponent(id)}/audit?limit=50`);
    if (workspaceId() !== id) return;
    renderAudit(result.events);
  } catch (error) {
    if (workspaceId() !== id) return;
    list.replaceChildren(node('div', 'empty-state', error.message || 'Could not load activity.'));
  }
}

async function downloadAuditPdf() {
  const id = workspaceId();
  if (!id) return;
  const button = byId("export-audit-pdf");
  button.disabled = true;
  try {
    const result = await api(`/api/workspaces/${encodeURIComponent(id)}/audit?limit=200`);
    const events = Array.isArray(result.events) ? result.events : [];
    const workspaceName = state.active?.workspace_name || "Workspace";
    const pdf = new jsPDF({ orientation: "landscape", unit: "pt", format: "a4" });
    pdf.setProperties({ title: `${workspaceName} — audit log`, subject: "COLLABSPACE workspace audit export" });
    pdf.setFontSize(16);
    pdf.text(`${workspaceName} — audit log`, 30, 30);
    pdf.setFontSize(8);
    pdf.text(`Most recent ${events.length} events · Generated ${new Date().toLocaleString()}`, 30, 44);
    const body = events.map((event) => {
      let detail = event.detail_json ?? "";
      if (typeof detail === "string") {
        try { detail = JSON.stringify(JSON.parse(detail)); } catch { /* Keep plain-text details. */ }
      } else if (detail && typeof detail === "object") {
        detail = JSON.stringify(detail);
      }
      return [
        formatWhen(event.created_at_utc),
        event.actor_display_name || "Someone",
        event.action || "updated",
        [event.resource_type, event.resource_id].filter(Boolean).join(" / "),
        String(detail || ""),
      ];
    });
    autoTable(pdf, {
      startY: 54,
      head: [["Time", "Actor", "Action", "Resource", "Details"]],
      body,
      theme: "grid",
      margin: { left: 30, right: 30, top: 24, bottom: 24 },
      styles: { fontSize: 7, cellPadding: 4, overflow: "linebreak", valign: "top" },
      headStyles: { fillColor: [27, 27, 31], textColor: [255, 255, 255] },
      columnStyles: { 0: { cellWidth: 105 }, 1: { cellWidth: 90 }, 2: { cellWidth: 105 }, 3: { cellWidth: 115 } },
    });
    const safeName = String(workspaceName).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "workspace";
    pdf.save(`${safeName}-audit-log.pdf`);
    showToast(`Downloaded PDF with ${events.length} recent audit event${events.length === 1 ? "" : "s"}.`);
  } catch (error) {
    setNotice(error.message || "Could not create the audit PDF.");
  } finally {
    button.disabled = false;
  }
}

async function selectWorkspace(id) {
  const selected = state.workspaces.find((workspace) => workspace.workspace_id === id);
  if (!selected) return;
  state.active = selected;
  state.auditLoadedFor = null;
  setNotice('');
  updateWorkspaceSelect();
  updateLinks();
  byId('workspace-title').textContent = selected.workspace_name || 'Workspace';
  byId('workspace-subtitle').textContent = `Workspace ID: ${selected.workspace_id}`;
  byId('workspace-role').hidden = !selected.member_role;
  byId('workspace-role').textContent = selected.member_role || '';
  byId('metric-members').textContent = displayCount(selected.member_count);
  byId('metric-online').textContent = '—';
  byId('metric-edits').textContent = '—';
  byId('metric-recoveries').textContent = '—';
  byId('activity-chart').replaceChildren(node('p', 'chart-empty', 'Loading activity summary…'));
  byId('member-list').replaceChildren(node('div', 'empty-state', 'Loading workspace members…'));
  byId('invite-card').hidden = !isOwner();
  byId('invite-result').hidden = true;
  const currentId = id;
  const base = `/api/workspaces/${encodeURIComponent(id)}`;
  const [detailResult, summaryResult] = await Promise.allSettled([
    api(base), api(`${base}/summary`),
  ]);
  if (workspaceId() !== currentId) return;
  if (detailResult.status === 'fulfilled') {
    const workspace = detailResult.value.workspace || {};
    if (workspace.workspace_name) {
      selected.workspace_name = workspace.workspace_name;
      byId('workspace-title').textContent = workspace.workspace_name;
      updateWorkspaceSelect();
    }
    if (workspace.members) renderMembers(workspace.members);
    else renderMembers([]);
    if (workspace.member_role) {
      selected.member_role = workspace.member_role;
      byId('workspace-role').textContent = workspace.member_role;
      byId('workspace-role').hidden = false;
      byId('invite-card').hidden = !isOwner();
    }
  } else {
    byId('member-list').replaceChildren(node('div', 'empty-state', detailResult.reason?.message || 'Could not load workspace members.'));
    setNotice(detailResult.reason?.message || 'Could not load workspace details.');
  }
  if (summaryResult.status === 'fulfilled') renderSummary(summaryResult.value || {});
  else {
    byId('activity-chart').replaceChildren(node('p', 'chart-empty', summaryResult.reason?.message || 'Could not load activity summary.'));
    setNotice(summaryResult.reason?.message || 'Could not load workspace summary.');
  }
  if (state.tab === 'activity') loadAudit();
}

async function loadWorkspaces() {
  const result = await api('/api/workspaces');
  state.workspaces = Array.isArray(result.workspaces) ? result.workspaces : [];
  const params = new URLSearchParams(window.location.search);
  const requested = params.get('workspaceId');
  updateWorkspaceSelect();
  if (!state.workspaces.length) {
    state.active = null;
    resetWorkspaceView();
    updateLinks();
    byId('workspace-title').textContent = 'No workspace yet';
    byId('workspace-subtitle').textContent = 'Create your first workspace below to get started.';
    byId('activity-chart').replaceChildren(node('p', 'chart-empty', 'Activity will be available once you have a workspace.'));
    setNotice('Create a workspace to bring your team together.', 'success');
    return;
  }
  const initial = state.workspaces.find((workspace) => workspace.workspace_id === requested) || state.workspaces[0];
  await selectWorkspace(initial.workspace_id);
}

async function handleCreate(event) {
  event.preventDefault();
  const input = byId('workspace-name');
  const workspaceName = input.value.trim();
  if (!workspaceName) { input.focus(); return; }
  const submit = event.submitter;
  if (submit) submit.disabled = true;
  setNotice('');
  try {
    const result = await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ workspaceName }) });
    const created = result.workspace;
    if (!created?.workspace_id) throw new Error('Workspace was created, but no workspace ID was returned.');
    const entry = { ...created, member_role: 'owner' };
    state.workspaces.unshift(entry);
    input.value = '';
    updateWorkspaceSelect();
    await selectWorkspace(created.workspace_id);
    setNotice('Your workspace is ready. Invite teammates whenever you like.', 'success');
    showToast('Workspace created');
  } catch (error) {
    setNotice(error.message || 'Could not create the workspace.');
  } finally {
    if (submit) submit.disabled = false;
  }
}

async function handleInvite(event) {
  event.preventDefault();
  const id = workspaceId();
  if (!id || !isOwner()) return;
  const submit = event.submitter;
  if (submit) submit.disabled = true;
  setNotice('');
  const role = byId('invite-role').value;
  const expiresInHours = Number(byId('invite-expiry').value);
  try {
    const result = await api(`/api/workspaces/${encodeURIComponent(id)}/invites`, {
      method: 'POST', body: JSON.stringify({ role, expiresInHours }),
    });
    if (workspaceId() !== id) return;
    const invite = result.invite || {};
    byId('invite-url').textContent = invite.share_url || 'The server did not return an invite link.';
    byId('invite-result').hidden = false;
    byId('copy-invite').disabled = !invite.share_url;
    byId('copy-invite').dataset.copyUrl = invite.share_url || '';
    const expires = invite.expires_at_utc ? ` It expires ${formatWhen(invite.expires_at_utc)}.` : '';
    showToast(`Invite link created.${expires}`);
  } catch (error) {
    setNotice(error.message || 'Could not create an invite link.');
  } finally {
    if (submit) submit.disabled = false;
  }
}

async function copyInvite() {
  const url = byId('copy-invite').dataset.copyUrl;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    showToast('Invite link copied');
  } catch {
    const field = document.createElement('textarea');
    field.value = url;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.append(field);
    field.select();
    const copied = document.execCommand('copy');
    field.remove();
    showToast(copied ? 'Invite link copied' : 'Copy was unavailable. Select and copy the invite link.');
  }
}

async function changeMemberRole(userId, role, control) {
  if (!isOwner() || !workspaceId()) return;
  control.disabled = true;
  const id = workspaceId();
  try {
    await api(`/api/workspaces/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, {
      method: 'PATCH', body: JSON.stringify({ role }),
    });
    const member = state.members.find((entry) => entry.user_id === userId);
    if (member) member.member_role = role;
    showToast('Member role updated');
  } catch (error) {
    setNotice(error.message || 'Could not update the member role.');
    await refreshDetails(id);
  } finally { control.disabled = false; }
}

async function removeMember(userId, button) {
  if (!isOwner() || !workspaceId()) return;
  const member = state.members.find((entry) => entry.user_id === userId);
  const name = member?.display_name || member?.email || 'this member';
  if (!window.confirm(`Remove ${name} from this workspace?`)) return;
  button.disabled = true;
  const id = workspaceId();
  try {
    await api(`/api/workspaces/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' });
    state.members = state.members.filter((entry) => entry.user_id !== userId);
    renderMembers(state.members);
    const item = state.workspaces.find((workspace) => workspace.workspace_id === id);
    if (item && Number.isFinite(Number(item.member_count))) item.member_count = Math.max(0, Number(item.member_count) - 1);
    byId('metric-members').textContent = displayCount(item?.member_count);
    showToast('Member removed from workspace');
  } catch (error) {
    button.disabled = false;
    setNotice(error.message || 'Could not remove the member.');
  }
}

async function refreshDetails(id) {
  try {
    const result = await api(`/api/workspaces/${encodeURIComponent(id)}`);
    if (workspaceId() === id) renderMembers(result.workspace?.members || []);
  } catch (error) { setNotice(error.message || 'Could not refresh workspace members.'); }
}

async function logout() {
  const button = byId('logout-button');
  button.disabled = true;
  try { await api('/api/auth/logout', { method: 'POST' }); }
  catch (error) {
    if (error.message?.includes('Redirecting to sign in')) return;
    setNotice(error.message || 'Could not complete sign out. Redirecting to sign in…');
  }
  window.location.assign('/auth.html');
}

document.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => setTab(button.dataset.tab)));
document.querySelectorAll('[data-open-tab]').forEach((button) => button.addEventListener('click', () => setTab(button.dataset.openTab)));
byId('workspace-select').addEventListener('change', (event) => selectWorkspace(event.target.value));
byId('create-form').addEventListener('submit', handleCreate);
byId('invite-form').addEventListener('submit', handleInvite);
byId('copy-invite').addEventListener('click', copyInvite);
byId('refresh-activity').addEventListener('click', () => loadAudit(true));
byId('export-audit-pdf').addEventListener('click', downloadAuditPdf);
byId('logout-button').addEventListener('click', logout);
byId('member-list').addEventListener('change', (event) => {
  const userId = event.target.dataset.memberRole;
  if (userId) changeMemberRole(userId, event.target.value, event.target);
});
byId('member-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-remove-member]');
  if (button) removeMember(button.dataset.removeMember, button);
});
for (const id of ['open-studio', 'open-sheets', 'open-files']) {
  byId(id).addEventListener('click', (event) => {
    if (event.currentTarget.getAttribute('aria-disabled') === 'true') {
      event.preventDefault();
      setNotice('Create a workspace first, then choose the tool you want to open.', 'success');
    }
  });
}
document.addEventListener('visibilitychange', refreshLiveSummary);
window.addEventListener('pagehide', () => window.clearInterval(summaryPollTimer), { once: true });

async function start() {
  try {
    updateLinks();
    const auth = await api('/api/auth/me');
    updateUser(auth.user || {});
    await loadWorkspaces();
    await refreshLiveSummary();
    summaryPollTimer = window.setInterval(refreshLiveSummary, 5000);
  } catch (error) {
    if (!window.location.pathname.endsWith('/auth.html')) setNotice(error.message || 'Could not load your account or workspaces.');
    if (!state.user) {
      byId('user-name').textContent = 'Account unavailable';
      byId('user-avatar').textContent = '?';
    }
  }
}

start();
