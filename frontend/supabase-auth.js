/* Supabase browser authentication for Acquire. */
(function() {
  let client = null;
  let accessToken = null;
  let currentUser = null;
  let currentProfile = null;
  let config = null;
  let initStarted = false;
  let pendingEmail = null;

  function escapeHtml(value) {
    return String(value || '').replace(/[&<>'"]/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    }[ch]));
  }

  function renderAuthControls(message) {
    const container = document.getElementById('auth-controls');
    if (!container) return;

    if (!window.supabase) {
      container.innerHTML = `
        <div style="font-size:12px;color:var(--red);margin:8px 0;">The Supabase browser client failed to load. Refresh the page.</div>
      `;
      return;
    }

    if (!config || !config.supabaseUrl || !config.supabaseAnonKey) {
      container.innerHTML = `
        <div style="font-size:12px;color:var(--red);margin:8px 0;">Supabase is not configured. Set SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY on the server.</div>
      `;
      return;
    }

    if (currentUser && currentProfile) {
      container.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;margin-top:8px;">
          <div style="flex:1;font-size:13px;color:var(--text-mid);overflow:hidden;text-overflow:ellipsis;">
            <strong>${escapeHtml(currentProfile.username)}</strong>${currentUser.email ? ` · ${escapeHtml(currentUser.email)}` : ''}
          </div>
          <button class="btn" type="button" onclick="AcquireAuth.signOut()">Sign Out</button>
        </div>
      `;
      return;
    }

    if (currentUser && !currentProfile) {
      container.innerHTML = `
        <p style="font-size:12px;color:var(--text-mid);margin:8px 0;">Choose a username to play online.</p>
        <input id="username-input" maxlength="30" placeholder="Username" style="width:100%;padding:10px;border:2px solid var(--border);border-radius:6px;margin-bottom:8px;" />
        <button class="btn btn-primary" type="button" style="width:100%;" onclick="AcquireAuth.saveProfile()">Save Username</button>
        ${message ? `<div style="font-size:12px;color:var(--red);margin-top:6px;">${escapeHtml(message)}</div>` : ''}
      `;
      return;
    }

    container.innerHTML = `
      <input id="auth-email-input" type="email" placeholder="Email address" style="width:100%;padding:10px;border:2px solid var(--border);border-radius:6px;margin-bottom:8px;" />
      <button class="btn btn-primary" type="button" style="width:100%;" onclick="AcquireAuth.signIn()">Email Me a Sign-in Link</button>
      <button class="btn" type="button" style="width:100%;margin-top:8px;" onclick="AcquireAuth.signInWithGoogle()">Sign in with Google</button>
      <button class="btn" type="button" style="width:100%;margin-top:8px;" onclick="AcquireAuth.enterCode()">I Have a Sign-in Code</button>
      ${message ? `<div style="font-size:12px;color:var(--text-mid);margin-top:6px;">${escapeHtml(message)}</div>` : ''}
    `;
  }

  async function applySession(session) {
    accessToken = session && session.access_token;
    currentUser = session && session.user;
    currentProfile = null;
    window.currentUserId = currentUser ? currentUser.id : null;
    window.currentUsername = null;
    window.isAuthenticated = false;

    if (accessToken) {
      try {
        const response = await fetch('/api/me', {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (response.ok) {
          const data = await response.json();
          currentProfile = data.profile;
          if (currentProfile) {
            window.currentUsername = currentProfile.username;
            window.isAuthenticated = true;
          }
        }
      } catch (error) {
        console.warn('Failed to load profile:', error);
      }
    }

    renderAuthControls();
    if (typeof window.rSetup === 'function' && document.querySelector('.setup')) {
      // Re-render setup only when the auth state settles after the initial page render.
      clearTimeout(window.__acquireAuthRerender);
      window.__acquireAuthRerender = setTimeout(() => {
        if (document.querySelector('.setup') && typeof window.rSetup === 'function') {
          window.rSetup();
          renderAuthControls();
        }
      }, 50);
    }
  }

  async function init() {
    if (initStarted) return;
    initStarted = true;

    try {
      const response = await fetch('/api/public-config');
      config = await response.json();
    } catch (error) {
      config = null;
    }

    if (!window.supabase || !config || !config.supabaseUrl || !config.supabaseAnonKey) {
      renderAuthControls();
      return;
    }

    client = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey);
    window.acquireSupabase = client;

    try {
      const sessionResult = await client.auth.getSession();
      await applySession(sessionResult.data.session);
    } catch (error) {
      console.warn('Session restoration failed:', error);
      await applySession(null);
    }

    client.auth.onAuthStateChange((event, session) => {
      applySession(session).catch(error => console.warn('Auth state handling failed:', error));
    });
  }

  async function signIn() {
    const input = document.getElementById('auth-email-input');
    const email = input && input.value.trim();
    if (!email) return renderAuthControls('Enter your email address.');
    if (!client) return renderAuthControls('Supabase is not configured.');

    const { error } = await client.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: window.location.origin + window.location.pathname }
    });
    if (error) {
      if (/rate.?limit/i.test(error.message || '')) {
        pendingEmail = email;
        renderCodeEntry(email, `Email sending is rate-limited, but a valid code still works here. (${error.message})`);
      } else {
        renderAuthControls(error.message);
      }
    } else {
      pendingEmail = email;
      renderCodeEntry(email);
    }
  }

  function renderCodeEntry(email, message) {
    const container = document.getElementById('auth-controls');
    if (!container) return;
    container.innerHTML = `
      <p style="font-size:12px;color:var(--text-mid);margin:8px 0;">${email ? `Email sent to <strong>${escapeHtml(email)}</strong>. ` : ''}On this device, enter the sign-in code instead of tapping the link:</p>
      <input id="auth-code-email-input" type="email" placeholder="Email address" value="${escapeHtml(email || '')}" style="width:100%;padding:10px;border:2px solid var(--border);border-radius:6px;margin-bottom:8px;" />
      <input id="auth-code-input" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="Sign-in code" style="width:100%;padding:10px;border:2px solid var(--border);border-radius:6px;margin-bottom:8px;" />
      <button class="btn btn-primary" type="button" style="width:100%;" onclick="AcquireAuth.verifyCode()">Verify Code</button>
      <button class="btn" type="button" style="width:100%;margin-top:8px;" onclick="AcquireAuth.renderAuthControls()">Back</button>
      ${message ? `<div style="font-size:12px;color:var(--red);margin-top:6px;">${escapeHtml(message)}</div>` : ''}
    `;
  }

  async function verifyCode() {
    const input = document.getElementById('auth-code-input');
    const emailInput = document.getElementById('auth-code-email-input');
    const token = input && input.value.trim();
    const email = (emailInput && emailInput.value.trim()) || pendingEmail;
    if (!email || !token) return renderCodeEntry(email || '', 'Enter your email and the sign-in code.');
    if (!client) return renderCodeEntry(email, 'Supabase is not configured.');
    const { error } = await client.auth.verifyOtp({ email, token, type: 'email' });
    if (error) renderCodeEntry(email, error.message);
  }

  function enterCode() {
    const input = document.getElementById('auth-email-input');
    renderCodeEntry((input && input.value.trim()) || '');
  }

  async function signInWithGoogle() {
    if (!client) return renderAuthControls('Supabase is not configured.');
    const { error } = await client.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: window.location.origin + window.location.pathname }
    });
    if (error) renderAuthControls(error.message);
  }

  async function saveProfile() {
    const input = document.getElementById('username-input');
    const username = input && input.value.trim();
    if (!username) return renderAuthControls('Enter a username.');
    if (!accessToken) return renderAuthControls('Sign in first.');

    const response = await fetch('/api/me/profile', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ username })
    });
    const data = await response.json();
    if (!response.ok || !data.success) {
      renderAuthControls(data.message || data.error || 'Could not save username.');
      return;
    }

    currentProfile = data.profile;
    window.currentUsername = currentProfile.username;
    window.isAuthenticated = true;
    renderAuthControls();
    if (typeof window.rSetup === 'function' && document.querySelector('.setup')) { window.rSetup(); renderAuthControls(); }
  }

  async function signOut() {
    if (client) await client.auth.signOut();
    accessToken = null;
    currentUser = null;
    currentProfile = null;
    window.currentUserId = null;
    window.currentUsername = null;
    window.isAuthenticated = false;
    renderAuthControls();
    if (typeof window.rSetup === 'function' && document.querySelector('.setup')) { window.rSetup(); renderAuthControls(); }
  }

  async function authFetch(url, options) {
    if (!accessToken) throw new Error('Sign in first.');
    const request = options ? { ...options } : {};
    request.headers = { ...(request.headers || {}), Authorization: `Bearer ${accessToken}` };
    if (request.body && typeof request.body === 'object' && !(request.body instanceof FormData)) {
      request.headers['Content-Type'] = 'application/json';
      request.body = JSON.stringify(request.body);
    }
    return fetch(url, request);
  }

  window.AcquireAuth = {
    init,
    signIn,
    verifyCode,
    enterCode,
    signInWithGoogle,
    signOut,
    saveProfile,
    authFetch,
    renderAuthControls,
    get client() { return client; },
    get token() { return accessToken; },
    get user() { return currentUser; },
    get profile() { return currentProfile; },
    get config() { return config; }
  };

  document.addEventListener('DOMContentLoaded', () => { init(); renderAuthControls(); });
  init();
})();
