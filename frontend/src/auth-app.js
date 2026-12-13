const $ = (id) => document.getElementById(id);
const notice = $('notice');
const inviteToken = new URLSearchParams(location.search).get('invite');
const requestedMode = new URLSearchParams(location.search).get('mode');
let inviteInfo = null;

function showNotice(message, type = '') {
  notice.textContent = message;
  notice.className = type;
}

async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function setMode(mode) {
  const isRegister = mode === 'register';
  $('login-form').hidden = isRegister;
  $('register-form').hidden = !isRegister;
  $('login-tab').setAttribute('aria-selected', String(!isRegister));
  $('register-tab').setAttribute('aria-selected', String(isRegister));
  $('heading').textContent = isRegister ? 'Create your account' : 'Welcome back';
  $('subheading').textContent = inviteInfo
    ? `Accept an invitation to ${inviteInfo.workspace_name} as a ${inviteInfo.role}.`
    : (isRegister ? 'Create the first owner account, or register from a valid team invitation.' : 'Sign in to your private workspace.');
  showNotice('');
}

$('login-tab').addEventListener('click', () => setMode('login'));
$('register-tab').addEventListener('click', () => setMode('register'));

document.querySelectorAll('[data-password-toggle]').forEach((button) => {
  button.addEventListener('click', () => {
    const input = $(button.dataset.passwordToggle);
    const showing = input.type === 'password';
    input.type = showing ? 'text' : 'password';
    const label = showing ? 'Hide password' : 'Show password';
    button.setAttribute('aria-label', label);
    button.title = label;
  });
});

const registrationPassword = $('register-password');
const confirmPassword = $('confirm-password');
function validatePasswordMatch() {
  confirmPassword.setCustomValidity(
    confirmPassword.value && confirmPassword.value !== registrationPassword.value
      ? 'Passwords do not match.'
      : ''
  );
}
registrationPassword.addEventListener('input', validatePasswordMatch);
confirmPassword.addEventListener('input', validatePasswordMatch);

try {
  const current = await api('/auth/me');
  if (current.user && requestedMode !== 'login') location.replace('/workspace.html');
} catch (error) {
  if (error.status !== 401) showNotice(error.message, 'error');
}

if (inviteToken) {
  try {
    const data = await api(`/auth/invites/${encodeURIComponent(inviteToken)}`);
    inviteInfo = data.invite;
    const banner = $('invite-banner');
    banner.classList.add('show');
    banner.textContent = `Invitation: ${inviteInfo.workspace_name} · ${inviteInfo.role} access · expires ${new Date(inviteInfo.expires_at_utc).toLocaleString()}`;
    setMode('register');
  } catch (error) {
    showNotice(`Invitation could not be loaded: ${error.message}`, 'error');
  }
}

if (!inviteToken && requestedMode === 'register') setMode('register');
else if (!inviteToken && requestedMode === 'login') setMode('login');

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('login-form').querySelector('button[type="submit"]');
  submit.disabled = true;
  showNotice('Signing in…');
  try {
    await api('/auth/login', { method: 'POST', body: JSON.stringify({ email: $('login-email').value.trim(), password: $('login-password').value }) });
    if (inviteToken) {
      try { await api('/auth/invites/accept', { method: 'POST', body: JSON.stringify({ inviteToken }) }); } catch (e) { if (!/already used/i.test(e.message)) throw e; }
    }
    location.replace('/workspace.html');
  } catch (error) {
    showNotice(error.message, 'error');
  } finally {
    submit.disabled = false;
  }
});

$('register-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  validatePasswordMatch();
  if (!confirmPassword.reportValidity()) {
    showNotice('Make sure both password fields match.', 'error');
    return;
  }
  const submit = $('register-form').querySelector('button[type="submit"]');
  submit.disabled = true;
  showNotice('Creating your account…');
  try {
    const result = await api('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        displayName: $('display-name').value.trim(),
        email: $('register-email').value.trim(),
        password: registrationPassword.value,
        inviteToken: inviteToken || undefined
      })
    });
    if (result.joinedWorkspaceId) location.replace(`/workspace.html?workspaceId=${encodeURIComponent(result.joinedWorkspaceId)}`);
    else location.replace('/workspace.html');
  } catch (error) {
    showNotice(error.message, 'error');
  } finally {
    submit.disabled = false;
  }
});
