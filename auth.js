/* Engo Web — Google sign-in through Supabase Auth (same project and keys as the
   Windows desktop app). Hand-rolled PKCE flow (~4 KB, no client library):
   authorize redirect -> ?code exchange -> stored session -> avatar button. */
const EngoAuth = (() => {
  const SUPA_URL = 'https://milksrcwbqmkczlhjfsi.supabase.co';
  const SUPA_KEY = 'sb_publishable_YKIOHDPvVWXhck2btW7ELA_nkJG_a1R';
  const LS_KEY = 'engo-auth';
  const PKCE_KEY = 'engo-pkce';
  let user = null;

  const $ = id => document.getElementById(id);
  const toast = (m, ms) => (window.engoToast || alert)(m, ms);

  /* ---------- PKCE ---------- */
  const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  async function pkcePair() {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return { verifier, challenge: b64url(new Uint8Array(digest)) };
  }

  /* ---------- session ---------- */
  function saveSession(data) {
    const s = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + (data.expires_in || 3600),
      user: data.user,
    };
    localStorage.setItem(LS_KEY, JSON.stringify(s));
    setUser(s.user);
  }
  function loadSession() {
    try { return JSON.parse(localStorage.getItem(LS_KEY)); } catch (e) { return null; }
  }
  function clearSession() { localStorage.removeItem(LS_KEY); }

  async function api(path, opts) {
    const r = await fetch(SUPA_URL + '/auth/v1/' + path, opts);
    if (!r.ok) throw new Error('auth ' + r.status);
    return r.json();
  }

  async function exchangeCode(code, verifier) {
    const data = await api('token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': SUPA_KEY },
      body: JSON.stringify({ grant_type: 'pkce', auth_code: code, code_verifier: verifier }),
    });
    saveSession(data);
  }

  async function refresh(s) {
    try {
      const data = await api('token?grant_type=refresh_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPA_KEY },
        body: JSON.stringify({ refresh_token: s.refresh_token }),
      });
      saveSession(data);
      return true;
    } catch (e) { return false; }
  }

  /* ---------- flow ---------- */
  async function signIn() {
    const btn = $('btn-gate-google') && !$('auth-gate').classList.contains('hidden') ? $('btn-gate-google') : $('btn-google-signin');
    btn.disabled = true;
    try {
      const { verifier, challenge } = await pkcePair();
      sessionStorage.setItem(PKCE_KEY, verifier);
      const url = SUPA_URL + '/auth/v1/authorize?provider=google&flow_type=pkce'
        + '&code_challenge=' + challenge + '&code_challenge_method=s256'
        + '&redirect_to=' + encodeURIComponent(location.origin + location.pathname);
      location.href = url;   // browser leaves for Google; button state irrelevant after this
    } catch (e) {
      btn.disabled = false;
      toast('حصلت مشكلة، جرب تاني');
    }
  }

  async function handleRedirect() {
    const code = new URLSearchParams(location.search).get('code');
    if (!code) return false;
    const verifier = sessionStorage.getItem(PKCE_KEY);
    sessionStorage.removeItem(PKCE_KEY);
    history.replaceState(null, '', location.pathname);   // strip ?code= from the address bar
    if (!verifier) return false;
    await exchangeCode(code, verifier);
    toast('أهلًا بيك 👋');
    return true;
  }

  async function signOut() {
    const s = loadSession();
    clearSession();
    try { localStorage.removeItem('engo-guest'); } catch (e) {}   // signing out returns to the gate
    setUser(null);
    closeSheet();
    if (s && s.access_token) {
      try {
        await fetch(SUPA_URL + '/auth/v1/logout', {
          method: 'POST',
          headers: { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + s.access_token },
        });
      } catch (e) { /* local sign-out already done */ }
    }
    toast('سجلت الخروج');
  }

  /* ---------- UI ---------- */
  function photoOf(u) {
    const m = (u && u.user_metadata) || {};
    return m.avatar_url || m.picture || '';
  }
  function renderBtn() {
    const b = $('btn-home-account');
    if (!b) return;
    const photo = photoOf(user);
    if (photo) {
      b.innerHTML = '<img class="avatar" alt="" referrerpolicy="no-referrer">';
      b.querySelector('img').src = photo;
    } else {
      b.innerHTML = '<i class="ic" data-icon="user"></i>';
      b.querySelector('i').innerHTML = window.engoIcon('user');
    }
    b.classList.toggle('signed-in', !!user);
  }
  function renderSheet() {
    const out = $('account-signed-out'), inb = $('account-signed-in');
    if (!out) return;
    out.classList.toggle('hidden', !!user);
    inb.classList.toggle('hidden', !user);
    if (user) {
      const m = user.user_metadata || {};
      $('account-name').textContent = m.full_name || m.name || user.email || '';
      $('account-email').textContent = user.email || '';
      const p = photoOf(user), img = $('account-photo');
      img.classList.toggle('hidden', !p);
      if (p) img.src = p;
    }
  }
  const isGuest = () => { try { return localStorage.getItem('engo-guest') === '1'; } catch (e) { return false; } };
  function setUser(u) {
    user = u;
    const gate = $('auth-gate');
    if (gate) gate.classList.toggle('hidden', !!u || isGuest());   // the app opens when signed in OR in guest mode
    renderBtn();
    renderSheet();
  }
  function openSheet() { renderSheet(); $('account-sheet').classList.remove('hidden'); }
  function closeSheet() { $('account-sheet').classList.add('hidden'); }

  function wire() {
    $('btn-home-account').onclick = openSheet;
    $('account-close').onclick = closeSheet;
    $('account-sheet').addEventListener('click', e => { if (e.target.id === 'account-sheet') closeSheet(); });
    $('btn-google-signin').onclick = signIn;
    $('btn-gate-google').onclick = signIn;
    $('btn-gate-guest').onclick = () => {
      try { localStorage.setItem('engo-guest', '1'); } catch (e) {}
      setUser(null);
      toast('بتجرب من غير حساب · ملفاتك وتعديلاتك بتتحفظ على الجهاز بس');
    };
    $('btn-signout').onclick = signOut;
  }

  async function init() {
    wire();
    // instant restore from storage: a valid stored session opens the app without
    // waiting for the network (the gate stays up otherwise)
    const s0 = loadSession();
    if (s0 && s0.user && s0.expires_at && Date.now() / 1000 < s0.expires_at - 60) setUser(s0.user);
    else if (isGuest()) setUser(null);   // guest mode: skip the gate instantly
    try {
      if (await handleRedirect()) return;   // just came back from Google
    } catch (e) {
      toast('حصلت مشكلة في تسجيل الدخول، جرب تاني');
    }
    const s = loadSession();
    if (!s) { renderBtn(); return; }
    if (s.expires_at && Date.now() / 1000 > s.expires_at - 60) {
      if (!(await refresh(s))) { clearSession(); setUser(null); }
    } else {
      setUser(s.user);
    }
  }

  return { init, signIn, signOut, openSheet, get user() { return user; }, _setUser: setUser };
})();
window.EngoAuth = EngoAuth;
window.addEventListener('DOMContentLoaded', EngoAuth.init);
