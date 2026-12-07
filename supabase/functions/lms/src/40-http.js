
  /* ===========================================================================
   *  PEMASANGAN OTOMATIS: skema database, pengaturan bawaan, akun admin awal
   * ========================================================================= */
  let setupDone_ = null;
  async function ensureSetup_(force) {
    if (setupDone_ && !force) return setupDone_;
    setupDone_ = (async function () {
      const root = makeDb(sql);
      let ver = null;
      try { const r = await sql.unsafe('select value from lms.settings where key = \'schema_version\''); ver = r.length ? r[0].value : null; } catch (e) { ver = null; }
      if (ver !== SCHEMA_VERSION || force) {
        await sql.begin(async function (tx) {
          await tx.unsafe('select pg_advisory_xact_lock(hashtext(\'lms:schema\'))');
          await tx.unsafe(schemaSql_());
          await tx.unsafe('insert into lms.settings (key, value) values (\'schema_version\', $1) on conflict (key) do update set value = excluded.value', [SCHEMA_VERSION]);
        });
      }
      const defaults = {
        site_name: 'LMS Sekolah', school_name: 'SMKN 1 Murung Pudak', tagline: 'Belajar di mana saja, kapan saja.',
        academic_year: '2026/2027', allow_register: '0', teacher_import: '1'
      };
      for (const k of Object.keys(defaults)) {
        await sql.unsafe('insert into lms.settings (key, value) values ($1, $2) on conflict (key) do nothing', [k, defaults[k]]);
      }
      const admins = await sql.unsafe('select 1 from lms.users where role = \'admin\' limit 1');
      if (!admins.length) {
        await sql.begin(async function (tx) {
          await tx.unsafe('select pg_advisory_xact_lock(hashtext(\'lms:global\'))');
          const again = await tx.unsafe('select 1 from lms.users where role = \'admin\' limit 1');
          if (again.length) return;
          const D = makeDb(tx), S = makeScope(D, { root: root, after: [] });
          await S.createUser_({ username: 'admin', password: 'admin123', name: 'Administrator', role: 'admin' }, { skipCheck: true });
        });
      }
      if (Math.random() < 0.5) await sql.unsafe('delete from lms.kv where exp is not null and exp < $1', [Date.now()]);
      return true;
    })();
    try { return await setupDone_; }
    catch (e) { setupDone_ = null; throw e; }
  }

  /* ===========================================================================
   *  PENANGAN PERMINTAAN
   * ========================================================================= */
  async function handle(action, token, payload, meta) {
    const after = [];
    try {
      await ensureSetup_();
      const root = makeDb(sql);
      const probe = makeScope(root, { root: root, token: token, after: after, meta: meta || {} });
      const def = probe.ACTIONS[action];
      if (!def) fail_('Aksi tidak dikenal: ' + str_(action).slice(0, 40));
      payload = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      const ctx = { token: token || '', user: null };
      if (!def.pub) ctx.user = await probe.auth_(token);
      if (def.admin && ctx.user.role !== 'admin') fail_('Hanya administrator yang dapat melakukan ini.');
      if (ctx.user) await probe.examPageLock_(ctx.user, action, payload);
      let data;
      if (def.w) {
        data = await sql.begin(async function (tx) {
          const D = makeDb(tx);
          if (def.lock === 'global') await D.lock('lms:global');
          const S = makeScope(D, { root: root, token: token, after: after, meta: meta || {} });
          return await S.ACTIONS[action].fn(ctx, payload);
        });
      } else {
        data = await def.fn(ctx, payload);
      }
      for (const f of after) { try { await f(); } catch (e) { logErr('after', e && e.message); } }
      return { ok: true, data: data === undefined ? null : data };
    } catch (err) {
      if (err && err.user) return { ok: false, error: err.message };
      const msg = pgError_(err);
      if (msg) return { ok: false, error: msg };
      logErr('LMS error [' + action + ']', err && (err.stack || err.message || err));
      const code = err && err.code ? ' (kode ' + String(err.code).slice(0, 12) + ')' : '';
      return { ok: false, error: 'Terjadi kesalahan pada server' + code + '. Coba lagi; bila berulang, hubungi admin.' };
    }
  }

  const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info',
    'Access-Control-Max-Age': '86400'
  };
  function jsonResponse_(obj, status) {
    return new Response(JSON.stringify(obj), { status: status || 200, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, CORS) });
  }
  const MAX_BODY = 25 * 1048576;

  async function handleHttp(req) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method === 'GET') {
      const u = new URL(req.url), action = u.searchParams.get('action');
      if (!action) return jsonResponse_({ ok: true, data: { app: 'LMS Sekolah API', version: CONFIG.VERSION, backend: 'supabase', message: 'Server LMS aktif. Buka aplikasi melalui alamat GitHub Pages.' } });
      if (['ping', 'settings'].indexOf(action) < 0) return jsonResponse_({ ok: false, error: 'Aksi ini harus dikirim dengan POST.' });
      return jsonResponse_(await handle(action, '', {}, {}));
    }
    if (req.method !== 'POST') return jsonResponse_({ ok: false, error: 'Metode tidak didukung.' }, 405);
    const len = Number(req.headers.get('content-length') || 0);
    if (len > MAX_BODY) return jsonResponse_({ ok: false, error: 'Kiriman terlalu besar (maks 25 MB).' });
    let body;
    try {
      const txt = await req.text();
      if (txt.length > MAX_BODY * 1.1) return jsonResponse_({ ok: false, error: 'Kiriman terlalu besar (maks 25 MB).' });
      body = JSON.parse(txt || '{}') || {};
    } catch (e) { return jsonResponse_({ ok: false, error: 'Format permintaan tidak valid.' }); }
    let token = body.token || '';
    const h = req.headers.get('authorization') || '';
    if (!token && /^Bearer\s+/i.test(h)) { const t = h.replace(/^Bearer\s+/i, ''); if (t.split('.').length === 3 && t.indexOf('sb_') !== 0) token = t; }
    return jsonResponse_(await handle(String(body.action || ''), token, body.payload, { ip: req.headers.get('x-forwarded-for') || '' }));
  }
