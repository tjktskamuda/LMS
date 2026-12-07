
  /* ===========================================================================
   *  SUPABASE AUTH — verifikasi token (JWT) & panggilan ke server Auth
   * ========================================================================= */
  const SUPA_URL = str_(env.SUPABASE_URL).replace(/\/+$/, '');
  const AUTH_URL = SUPA_URL + '/auth/v1';
  const SECRET_KEY = str_(env.SUPABASE_SERVICE_ROLE_KEY || firstKey_(env.SUPABASE_SECRET_KEYS));
  const PUB_KEY = str_(env.SUPABASE_ANON_KEY || firstKey_(env.SUPABASE_PUBLISHABLE_KEYS));
  const FN_URL = str_(env.LMS_FUNCTION_URL) || (SUPA_URL ? SUPA_URL + '/functions/v1/' + (env.SUPABASE_FUNCTION_SLUG || 'lms') : '');

  function firstKey_(v) {
    if (!v) return '';
    try { const o = JSON.parse(v); if (typeof o === 'string') return o; const k = Object.keys(o); return k.length ? o[k[0]] : ''; } catch (e) { return String(v); }
  }
  function isJwt_(k) { return String(k).split('.').length === 3; }
  function adminHeaders_() {
    const h = { apikey: SECRET_KEY, 'Content-Type': 'application/json' };
    if (isJwt_(SECRET_KEY)) h.Authorization = 'Bearer ' + SECRET_KEY;
    return h;
  }
  async function gt_(method, path, body, headers) {
    let r, txt = '', j = null;
    try {
      r = await fetchFn(AUTH_URL + path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body) });
      txt = await r.text();
    } catch (e) { const er = new Error('Server login (Supabase Auth) tidak dapat dihubungi. Coba lagi.'); er.user = true; throw er; }
    try { j = txt ? JSON.parse(txt) : {}; } catch (e) { j = { raw: txt }; }
    return { status: r.status, ok: r.status >= 200 && r.status < 300, body: j || {} };
  }
  function authEmail_(u) { return str_(u.id).toLowerCase() + '@' + AUTH_DOMAIN; }
  function authPw_(pw) { return AUTH_PW_PREFIX + str_(pw); }

  async function gtCreateUser_(u, pw) {
    const r = await gt_('POST', '/admin/users', { email: authEmail_(u), password: authPw_(pw), email_confirm: true, user_metadata: { lms_id: u.id } }, adminHeaders_());
    if (r.ok && r.body.id) return r.body.id;
    if (r.status === 422 || /already|exists|registered/i.test(JSON.stringify(r.body))) {
      // akun Auth sudah ada (mis. aktivasi sebelumnya terputus) → cari & samakan passwordnya
      const id = await gtFindByEmail_(authEmail_(u));
      if (id) { await gtUpdateUser_(id, { password: authPw_(pw) }); return id; }
    }
    logErr('Auth createUser gagal', r.status, JSON.stringify(r.body).slice(0, 300));
    fail_('Gagal membuat akun login di Supabase Auth. Coba lagi.');
  }
  async function gtFindByEmail_(email) {
    for (let page = 1; page <= 50; page++) {
      const r = await gt_('GET', '/admin/users?page=' + page + '&per_page=200', undefined, adminHeaders_());
      const list = (r.body && r.body.users) || [];
      const hit = list.filter(function (x) { return str_(x.email).toLowerCase() === email; })[0];
      if (hit) return hit.id;
      if (list.length < 200) return null;
    }
    return null;
  }
  async function gtUpdateUser_(id, attrs) {
    const r = await gt_('PUT', '/admin/users/' + encodeURIComponent(id), attrs, adminHeaders_());
    if (!r.ok) { logErr('Auth updateUser gagal', r.status, JSON.stringify(r.body).slice(0, 300)); fail_('Gagal memperbarui akun login di Supabase Auth.'); }
    return true;
  }
  async function gtDeleteUser_(id) {
    if (!id) return;
    const r = await gt_('DELETE', '/admin/users/' + encodeURIComponent(id), undefined, adminHeaders_());
    if (!r.ok && r.status !== 404) logErr('Auth deleteUser gagal', r.status, JSON.stringify(r.body).slice(0, 200));
  }
  /** Login password → token. null = password salah. */
  async function gtPasswordGrant_(u, pw) {
    const r = await gt_('POST', '/token?grant_type=password', { email: authEmail_(u), password: authPw_(pw) }, { apikey: PUB_KEY || SECRET_KEY, 'Content-Type': 'application/json' });
    if (r.ok && r.body.access_token) return tokensOut_(r.body);
    if (r.status === 429) fail_('Terlalu banyak percobaan masuk dari jaringan ini. Tunggu sebentar lalu coba lagi.');
    if (r.status >= 500) fail_('Server login (Supabase Auth) sedang bermasalah. Coba lagi.');
    return null;
  }
  async function gtRefresh_(refreshToken) {
    const r = await gt_('POST', '/token?grant_type=refresh_token', { refresh_token: str_(refreshToken) }, { apikey: PUB_KEY || SECRET_KEY, 'Content-Type': 'application/json' });
    if (r.ok && r.body.access_token) return tokensOut_(r.body);
    if (r.status === 429 || r.status >= 500) fail_('Server login sibuk. Coba lagi sebentar.');
    fail_('AUTH: Sesi Anda telah berakhir. Silakan masuk kembali.');
  }
  async function gtLogout_(accessToken) {
    if (!accessToken) return;
    try { await gt_('POST', '/logout?scope=local', {}, { apikey: PUB_KEY || SECRET_KEY, Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' }); } catch (e) { /* abaikan */ }
  }
  function tokensOut_(b) {
    return { token: b.access_token, refresh_token: b.refresh_token, expires_at: b.expires_at ? b.expires_at * 1000 : Date.now() + num_(b.expires_in, 3600) * 1000 };
  }

  /* ---------- verifikasi JWT (ES256/RS256 lewat JWKS; HS256 dengan rahasia lama bila ada) ---------- */
  let jwks_ = null, jwksAt_ = 0;
  const keyCache_ = {};
  async function jwks() {
    if (jwks_ && Date.now() - jwksAt_ < 600000) return jwks_;
    let set = null;
    if (env.SUPABASE_JWKS) { try { set = JSON.parse(env.SUPABASE_JWKS); } catch (e) { set = null; } }
    if (!set || !set.keys || !set.keys.length) {
      try { const r = await fetchFn(AUTH_URL + '/.well-known/jwks.json'); set = await r.json(); } catch (e) { set = jwks_ || { keys: [] }; }
    }
    jwks_ = set && set.keys ? set : { keys: [] }; jwksAt_ = Date.now();
    return jwks_;
  }
  async function verifyKey_(alg, kid) {
    const ck = alg + '|' + kid;
    if (keyCache_[ck]) return keyCache_[ck];
    let set = await jwks(), jwk = set.keys.filter(function (k) { return k.kid === kid; })[0];
    if (!jwk) { jwksAt_ = 0; set = await jwks(); jwk = set.keys.filter(function (k) { return k.kid === kid; })[0]; }
    if (!jwk) return null;
    const algo = alg === 'ES256' ? { name: 'ECDSA', namedCurve: 'P-256' } : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const clean = Object.assign({}, jwk); delete clean.key_ops; delete clean.use; delete clean.alg; delete clean.ext;
    keyCache_[ck] = await crypto.subtle.importKey('jwk', clean, algo, false, ['verify']);
    return keyCache_[ck];
  }
  const tokCache_ = new Map();
  /** Token → { sub, sid }. Gagal → error AUTH. */
  async function verifyJwt_(token) {
    const hit = tokCache_.get(token);
    if (hit && hit.exp * 1000 > Date.now()) return hit;
    const parts = String(token).split('.');
    if (parts.length !== 3) fail_('AUTH: Sesi Anda tidak valid. Silakan masuk kembali.');
    let head, body;
    try { head = JSON.parse(new TextDecoder().decode(b64urlDecode_(parts[0]))); body = JSON.parse(new TextDecoder().decode(b64urlDecode_(parts[1]))); }
    catch (e) { fail_('AUTH: Sesi Anda tidak valid. Silakan masuk kembali.'); }
    const data = new TextEncoder().encode(parts[0] + '.' + parts[1]), sig = b64urlDecode_(parts[2]);
    let ok = false;
    if (head.alg === 'ES256' || head.alg === 'RS256') {
      const key = await verifyKey_(head.alg, head.kid);
      if (key) ok = await crypto.subtle.verify(head.alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' }, key, sig, data);
    } else if (head.alg === 'HS256' && env.SUPABASE_JWT_SECRET) {
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SUPABASE_JWT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
      ok = await crypto.subtle.verify('HMAC', key, sig, data);
    } else if (head.alg === 'HS256') {
      // proyek lama tanpa JWKS: tanyakan langsung ke server Auth
      const r = await gt_('GET', '/user', undefined, { apikey: PUB_KEY || SECRET_KEY, Authorization: 'Bearer ' + token });
      ok = r.ok && r.body && r.body.id === body.sub;
    }
    if (!ok) fail_('AUTH: Sesi Anda tidak valid. Silakan masuk kembali.');
    if (!body.exp || body.exp * 1000 < Date.now()) fail_('AUTH: Sesi Anda telah berakhir. Silakan masuk kembali.');
    if (body.role !== 'authenticated' || !body.sub) fail_('AUTH: Sesi Anda tidak valid. Silakan masuk kembali.');
    if (body.iss && SUPA_URL && body.iss.indexOf(SUPA_URL) !== 0) fail_('AUTH: Sesi berasal dari server lain. Silakan masuk kembali.');
    const out = { sub: body.sub, sid: body.session_id || '', exp: body.exp };
    if (tokCache_.size > 2000) tokCache_.clear();
    tokCache_.set(token, out);
    return out;
  }
  let sessionCheck_ = true;   // dimatikan otomatis bila tabel auth.sessions tidak bisa dibaca
  async function sessionAlive_(db, sid) {
    if (!sessionCheck_ || !sid) return true;
    try {
      const r = await db.run('select 1 from auth.sessions where id = $1::uuid', [sid]);
      return r.length > 0;
    } catch (e) {
      if (e && (e.code === '42501' || e.code === '42P01' || e.code === '3F000')) { sessionCheck_ = false; return true; }
      throw e;
    }
  }
