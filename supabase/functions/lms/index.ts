// @ts-nocheck
// LMS Sekolah — Supabase Edge Function "lms" (berkas hasil build.mjs; sunting src/, bukan berkas ini).
// Deploy: Supabase → Edge Functions → lms → Code → tempel seluruh isi berkas ini → Deploy.
// Pengaturan function: "Verify JWT" = OFF (token Supabase Auth diverifikasi di dalam kode ini).
import postgres from 'npm:postgres@3.4.5';

/**
 * ============================================================================
 *  LMS SEKOLAH — Backend API untuk Supabase (Edge Function "lms")
 * ============================================================================
 *  Arsitektur
 *    Frontend : GitHub Pages (repo LMS)  → POST JSON ke Edge Function ini
 *    Backend  : Supabase Edge Function "lms" (Deno) — semua logika & hak akses
 *    Database : Supabase PostgreSQL (skema "lms", dibuat otomatis saat pertama jalan)
 *    Login    : Supabase Auth (akun siswa/guru/admin), token JWT diverifikasi di sini
 *    Berkas   : Google Drive — lewat jembatan Apps Script (Drive.gs), dipanggil dari sini
 *
 *  Permintaan: POST (Content-Type: text/plain) {"action":"...","token":"<JWT>","payload":{...}}
 *  Jawaban   : {"ok":true,"data":...} atau {"ok":false,"error":"..."}
 *
 *  Berkas ini dibuat oleh build.mjs dari folder src/. Jangan sunting index.ts langsung.
 * ============================================================================
 */
const VERSION = '3.4.0';

function createLms(deps) {
  const sql = deps.sql;
  const env = deps.env || {};
  const fetchFn = deps.fetch || globalThis.fetch;
  const clock = deps.now || (() => Date.now());
  const logErr = deps.logError || ((...a) => console.error(...a));

  const CONFIG = {
    UPLOAD_FOLDER: 'LMS Sekolah - Unggahan',
    MAX_UPLOAD_MB: 25,                // batas ukuran per berkas (sama dengan batas jembatan Drive.gs)
    UPLOAD_PART_B64: 4 * 1048576,     // unggah bertahap: 4 MB teks base64 (= 3 MB data) per potongan
    QUIZ_HEARTBEAT_SEC: 30,           // kuis berwaktu: perangkat siswa melapor ke server tiap N detik
    QUIZ_OFFLINE_SEC: 75,             // tanpa laporan lebih dari N detik = dianggap terputus (waktu dijeda)
    VERSION: VERSION
  };
  const AUTH_DOMAIN = 'lms.local';      // email internal akun Supabase Auth: <id pengguna>@lms.local
  const AUTH_PW_PREFIX = 'LMS#';        // password Supabase Auth = "LMS#" + password LMS (memenuhi panjang minimum Auth)

  const ROLES = ['admin', 'teacher', 'student'];
  const MOD_TYPES = ['page', 'file', 'url', 'label', 'assign', 'quiz', 'forum'];
  const Q_TYPES = ['mc', 'multi', 'tf', 'short'];
  const GRADABLE = ['assign', 'quiz'];
  const COLORS = ['#007AFF', '#5856D6', '#AF52DE', '#FF2D55', '#FF9500', '#34C759', '#30B0C7', '#FF3B30', '#5AC8FA', '#A2845E'];

  /* ===========================================================================
   *  HELPER (sama dengan versi Apps Script)
   * ========================================================================= */
  function str_(v) { return v === null || v === undefined ? '' : String(v); }
  function num_(v, d) {
    if (v === '' || v === null || v === undefined) return d === undefined ? 0 : d;
    const n = Number(v);
    return isNaN(n) ? (d === undefined ? 0 : d) : n;
  }
  function bool_(v) { return v === true || v === 1 || v === '1' || v === 'true' || v === 'TRUE'; }
  function json_(s, d) {
    if (s === '' || s === null || s === undefined) return d;
    if (typeof s === 'object') return s;
    try { return JSON.parse(s); } catch (e) { return d; }
  }
  function now_() { return clock(); }
  function uid_(p) { return (p || '') + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function round2_(n) { return Math.round(Number(n) * 100) / 100; }
  function fail_(msg) { const e = new Error(msg); e.user = true; throw e; }
  function plain_(h) {
    return str_(h).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
  }
  function hasContent_(h) { return !!plain_(h) || /<(img|iframe)/i.test(str_(h)); }
  function mapBy_(arr, k) { const o = {}; arr.forEach(function (x) { o[x[k]] = x; }); return o; }
  function idSet_(arr) { const o = {}; arr.forEach(function (x) { o[x.id] = 1; }); return o; }
  function bySort_(a, b) { return num_(a.sort) - num_(b.sort); }
  function byName_(a, b) { return str_(a.name).localeCompare(str_(b.name)); }
  function shuffle_(a) {
    a = a.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }
  function limit_(v, max, label) {
    const s = str_(v);
    if (s.length > max) fail_((label || 'Teks') + ' terlalu panjang (maks ' + max + ' karakter).');
    return s;
  }
  function pick_(o, keys) { const r = {}; keys.forEach(function (k) { if (o[k] !== undefined) r[k] = o[k]; }); return r; }
  function durTxt_(ms) {
    const s = Math.round(ms / 1000), m = Math.floor(s / 60);
    return m >= 60 ? Math.floor(m / 60) + ' jam ' + (m % 60) + ' menit' : m ? m + ' menit' + (s % 60 ? ' ' + (s % 60) + ' detik' : '') : s + ' detik';
  }
  function hex_(buf) { return Array.from(new Uint8Array(buf)).map(function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
  /** Hash password lama (Apps Script): SHA-256( salt + '::' + password ) dalam hex. */
  async function hash_(pw, salt) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str_(salt) + '::' + str_(pw)));
    return hex_(d);
  }
  function newSalt_() { return crypto.randomUUID().replace(/-/g, '').slice(0, 16); }
  function randomSecret_(n) {
    const a = new Uint8Array(n || 24);
    crypto.getRandomValues(a);
    return hex_(a.buffer);
  }
  function b64urlDecode_(s) {
    s = String(s).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function timingSafeEq_(a, b) {
    a = str_(a); b = str_(b);
    if (!a || a.length !== b.length) return false;
    let r = 0;
    for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return r === 0;
  }


  /* ===========================================================================
   *  SKEMA DATABASE (PostgreSQL, skema "lms") — dibuat/diperbarui otomatis.
   *  Tipe: t = text, n = angka (double precision; waktu dalam milidetik), b = boolean, j = jsonb
   * ========================================================================= */
  const TABLES = {
    Settings: { t: 'settings', key: 'key', cols: { key: 't', value: 't' } },
    Users: { t: 'users', key: 'id', cols: { id: 't', username: 't', password_hash: 't', salt: 't', name: 't', email: 't', role: 't', kelas: 't', nisn: 't', color: 't', status: 't', created_at: 'n', last_login: 'n', auth_uid: 't' } },
    Categories: { t: 'categories', key: 'id', cols: { id: 't', name: 't', description: 't', sort: 'n' } },
    Courses: { t: 'courses', key: 'id', cols: { id: 't', category_id: 't', fullname: 't', shortname: 't', summary: 't', enrol_key: 't', cover: 'n', visible: 'b', start_date: 'n', end_date: 'n', created_by: 't', created_at: 'n' } },
    Enrolments: { t: 'enrolments', key: 'id', cols: { id: 't', course_id: 't', user_id: 't', role: 't', created_at: 'n' } },
    Sections: { t: 'sections', key: 'id', cols: { id: 't', course_id: 't', title: 't', summary: 't', sort: 'n', visible: 'b', access: 'j' } },
    Modules: { t: 'modules', key: 'id', cols: { id: 't', course_id: 't', section_id: 't', type: 't', title: 't', intro: 't', config: 'j', sort: 'n', visible: 'b', open_date: 'n', due_date: 'n', max_grade: 'n', created_at: 'n', access: 'j' } },
    Questions: { t: 'questions', key: 'id', cols: { id: 't', module_id: 't', type: 't', text: 't', options: 'j', answer: 'j', points: 'n', sort: 'n' } },
    Attempts: {
      t: 'attempts', key: 'id', cols: {
        id: 't', module_id: 't', user_id: 't', started_at: 'n', finished_at: 'n', layout: 'j', answers: 'j', score: 'n', max_score: 'n', grade: 'n', status: 't', preview: 'b',
        time_used: 'n', last_seen: 'n', saved_at: 'n', pause_count: 'n', pause_ms: 'n', left_at: 'n', violations: 'n', strikes: 'n', vlog: 'j', locked: 'b', session: 't'
      }
    },
    Submissions: { t: 'submissions', key: 'id', cols: { id: 't', module_id: 't', user_id: 't', text: 't', files: 'j', status: 't', submitted_at: 'n', grade: 'n', feedback: 't', graded_by: 't', graded_at: 'n' } },
    Posts: { t: 'posts', key: 'id', cols: { id: 't', module_id: 't', discussion_id: 't', parent_id: 't', user_id: 't', subject: 't', message: 't', created_at: 'n' } },
    Completions: { t: 'completions', key: 'id', cols: { id: 't', module_id: 't', user_id: 't', completed_at: 'n' } },
    Announcements: { t: 'announcements', key: 'id', cols: { id: 't', course_id: 't', user_id: 't', title: 't', message: 't', created_at: 'n' } }
  };
  const PGTYPE = { t: 'text', n: 'double precision', b: 'boolean', j: 'jsonb' };
  const CAST = { t: 'text', n: 'float8', b: 'boolean', j: 'text::jsonb' };   // jsonb dikirim sebagai teks JSON
  const SCHEMA_VERSION = '3.3';

  function schemaSql_() {
    const out = ['create schema if not exists lms;'];
    Object.keys(TABLES).forEach(function (name) {
      const m = TABLES[name];
      const cols = Object.keys(m.cols).map(function (c) {
        return '"' + c + '" ' + PGTYPE[m.cols[c]] + (c === m.key ? ' primary key' : '');
      });
      // _n: nomor urut baris (urutan masuk), seperti urutan baris di Google Sheets
      out.push('create table if not exists lms.' + m.t + ' (' + cols.join(', ') + ', "_n" bigserial);');
      out.push('alter table lms.' + m.t + ' add column if not exists "_n" bigserial;');
      Object.keys(m.cols).forEach(function (c) {
        if (c !== m.key) out.push('alter table lms.' + m.t + ' add column if not exists "' + c + '" ' + PGTYPE[m.cols[c]] + ';');
      });
      out.push('alter table lms.' + m.t + ' enable row level security;');
    });
    out.push(
      'create unique index if not exists users_username_uq on lms.users (lower(username));',
      'create unique index if not exists users_auth_uid_uq on lms.users (auth_uid) where auth_uid is not null and auth_uid <> \'\';',
      'create index if not exists users_nisn_ix on lms.users (nisn);',
      'create unique index if not exists enrol_course_user_uq on lms.enrolments (course_id, user_id);',
      'create index if not exists enrol_user_ix on lms.enrolments (user_id);',
      'create index if not exists sections_course_ix on lms.sections (course_id);',
      'create index if not exists modules_course_ix on lms.modules (course_id);',
      'create index if not exists modules_section_ix on lms.modules (section_id);',
      'create index if not exists questions_module_ix on lms.questions (module_id);',
      'create index if not exists attempts_module_user_ix on lms.attempts (module_id, user_id);',
      'create index if not exists attempts_user_ix on lms.attempts (user_id, status);',
      'create index if not exists submissions_module_ix on lms.submissions (module_id, user_id);',
      'create index if not exists submissions_user_ix on lms.submissions (user_id);',
      'create index if not exists posts_module_ix on lms.posts (module_id);',
      'create index if not exists posts_disc_ix on lms.posts (discussion_id);',
      'create unique index if not exists completions_mod_user_uq on lms.completions (module_id, user_id);',
      'create index if not exists completions_user_ix on lms.completions (user_id);',
      'create index if not exists announcements_course_ix on lms.announcements (course_id);',
      // cache sementara (pengganti CacheService): kunci → nilai dengan masa berlaku
      // unggah bertahap: berkas besar dikirim per potongan, lalu digabung & disimpan ke Google Drive
      'create table if not exists lms.uploads (id text primary key, user_id text not null, name text, mime text, size bigint, purpose text, parts int, file jsonb, created_at double precision);',
      'create index if not exists uploads_user_ix on lms.uploads (user_id, created_at);',
      'alter table lms.uploads enable row level security;',
      'create table if not exists lms.upload_parts (upload_id text not null, idx int not null, data text not null, primary key (upload_id, idx));',
      'alter table lms.upload_parts enable row level security;',
      'create table if not exists lms.kv (k text primary key, v text, exp double precision);',
      'alter table lms.kv enable row level security;',
      // laporan "masih online" peserta ujian (untuk membedakan terputus sendirian vs gangguan bersama)
      'create table if not exists lms.exam_seen (module_id text not null, user_id text not null, ts double precision not null);',
      'create index if not exists exam_seen_ix on lms.exam_seen (module_id, ts);',
      'alter table lms.exam_seen enable row level security;',
      // skema lms hanya untuk backend (Edge Function); tidak dibuka ke Data API / anon
      'revoke all on schema lms from public;',
      'do $$ begin if exists (select 1 from pg_roles where rolname = \'anon\') then execute \'revoke all on schema lms from anon\'; end if; if exists (select 1 from pg_roles where rolname = \'authenticated\') then execute \'revoke all on schema lms from authenticated\'; end if; end $$;'
    );
    return out.join('\n');
  }

  /* ---------- konversi nilai: JS (gaya Apps Script, semua teks) ⇄ PostgreSQL ---------- */
  function cleanStr_(s) { return String(s).indexOf('\u0000') >= 0 ? String(s).replace(/\u0000/g, '') : String(s); }
  function cleanJson_(v) {
    if (typeof v === 'string') return cleanStr_(v);
    if (Array.isArray(v)) return v.map(cleanJson_);
    if (v && typeof v === 'object') { const o = {}; Object.keys(v).forEach(function (k) { o[cleanStr_(k)] = cleanJson_(v[k]); }); return o; }
    if (typeof v === 'number' && !isFinite(v)) return null;
    return v;
  }
  function toDb_(type, v) {
    if (type === 'n') { if (v === '' || v === null || v === undefined) return null; const n = Number(v); return isFinite(n) ? n : null; }
    if (type === 'b') return bool_(v);
    if (type === 'j') {
      if (v === '' || v === null || v === undefined) return null;
      let o = v;
      if (typeof v === 'string') { try { o = JSON.parse(v); } catch (e) { o = v; } }
      return JSON.stringify(cleanJson_(o));
    }
    return v === null || v === undefined ? '' : cleanStr_(v);
  }
  /** Baris dari PostgreSQL → objek bergaya Apps Script (semua nilai teks; kosong = ''). */
  function fromDb_(meta, r) {
    const o = {};
    Object.keys(meta.cols).forEach(function (c) {
      const v = r[c], ty = meta.cols[c];
      if (v === null || v === undefined) o[c] = '';
      else if (ty === 'n') o[c] = String(v);
      else if (ty === 'b') o[c] = v ? '1' : '';
      else if (ty === 'j') o[c] = typeof v === 'string' ? v : JSON.stringify(v);
      else o[c] = String(v);
    });
    return o;
  }

  function pgError_(e) {
    const code = e && e.code;
    if (code === '23505') {
      const c = String(e.constraint_name || e.constraint || e.message || '');
      if (/username/.test(c)) return 'Username sudah digunakan.';
      if (/enrol/.test(c)) return 'Pengguna sudah terdaftar di mata pelajaran ini.';
      return 'Data yang sama sudah ada.';
    }
    if (code === '22P02' || code === '22003') return 'Format data tidak valid.';
    if (code === '54000') return 'Data terlalu besar.';
    return null;
  }

  /** Lapisan database per permintaan. q = koneksi postgres.js (atau transaksi). */
  function makeDb(q) {
    let cache = {};
    function meta(name) { const m = TABLES[name]; if (!m) throw new Error('Tabel tidak dikenal: ' + name); return m; }
    function colOk(m, c) { if (!m.cols[c]) throw new Error('Kolom tidak dikenal: ' + c); return '"' + c + '"'; }
    async function run(text, params) {
      try { return await q.unsafe(text, params || []); }
      catch (e) { const msg = pgError_(e); if (msg) fail_(msg); throw e; }
    }
    function selectList(m, light) {
      if (!light || m.t !== 'modules') return '*';
      // daftar aktivitas ringan: isi halaman & deskripsi panjang tidak dimuat
      return Object.keys(m.cols).map(function (c) {
        if (c === 'config') return 'case when type = \'page\' then config - \'body\' else config end as config';
        if (c === 'intro') return 'case when type = \'label\' then intro else \'\' end as intro';
        return '"' + c + '"';
      }).join(', ');
    }
    function whereSql(m, filter, params) {
      const parts = [];
      Object.keys(filter || {}).forEach(function (c) {
        const v = filter[c], col = colOk(m, c), ty = CAST[m.cols[c]];
        if (Array.isArray(v)) { params.push(v.map(function (x) { return toDb_(m.cols[c], x); })); parts.push(col + ' = any($' + params.length + '::' + ty + '[])'); }
        else if (v === null) parts.push('(' + col + ' is null' + (m.cols[c] === 't' ? ' or ' + col + ' = \'\'' : '') + ')');
        else { params.push(toDb_(m.cols[c], v)); parts.push(col + ' = $' + params.length + '::' + ty); }
      });
      return parts.length ? ' where ' + parts.join(' and ') : '';
    }
    function emptyIn(filter) { return Object.keys(filter || {}).some(function (c) { return Array.isArray(filter[c]) && !filter[c].length; }); }
    function matches(row, filter) {
      return Object.keys(filter || {}).every(function (c) {
        const v = filter[c];
        if (Array.isArray(v)) return v.map(String).indexOf(row[c]) >= 0;
        if (v === null) return row[c] === '';
        return row[c] === str_(v === true ? '1' : v === false ? '' : v);
      });
    }

    async function all(name) {
      if (cache[name]) return cache[name];
      const m = meta(name);
      const rows = await run('select * from lms.' + m.t + ' order by "_n"');
      cache[name] = rows.map(function (r) { return fromDb_(m, r); });
      return cache[name];
    }
    async function where(name, filter, pred, opts) {
      if (emptyIn(filter)) return [];
      let rows;
      if (cache[name]) rows = cache[name].filter(function (r) { return matches(r, filter); });
      else {
        const m = meta(name), params = [];
        const res = await run('select ' + selectList(m, opts && opts.light) + ' from lms.' + m.t + whereSql(m, filter, params) + ' order by "_n"', params);
        rows = res.map(function (r) { return fromDb_(m, r); });
      }
      return pred ? rows.filter(pred) : rows;
    }
    async function find(name, filter, pred) { const r = await where(name, filter, pred); return r[0] || null; }
    async function get(name, id) {
      if (id === undefined || id === null || id === '') return null;
      const m = meta(name), sid = String(id);
      if (cache[name]) { const r = cache[name]; for (let i = 0; i < r.length; i++) if (r[i][m.key] === sid) return r[i]; return null; }
      const f = {}; f[m.key] = sid;
      return find(name, f);
    }
    async function count(name, filter) {
      if (emptyIn(filter)) return 0;
      const m = meta(name), params = [];
      const r = await run('select count(*)::int as n from lms.' + m.t + whereSql(m, filter, params), params);
      return r[0].n;
    }
    async function insertMany(name, objs, opts) {
      if (!objs || !objs.length) return objs;
      const m = meta(name), cols = Object.keys(m.cols);
      const per = Math.max(1, Math.floor(30000 / cols.length));
      for (let s = 0; s < objs.length; s += per) {
        const chunk = objs.slice(s, s + per), params = [], rowsSql = [];
        chunk.forEach(function (o) {
          rowsSql.push('(' + cols.map(function (c) {
            params.push(toDb_(m.cols[c], o[c] === undefined ? (c === 'auth_uid' ? null : '') : o[c]));
            return '$' + params.length + '::' + CAST[m.cols[c]];
          }).join(', ') + ')');
        });
        let text = 'insert into lms.' + m.t + ' (' + cols.map(function (c) { return '"' + c + '"'; }).join(', ') + ') values ' + rowsSql.join(', ');
        if (opts && opts.ignoreDup) text += ' on conflict do nothing';
        if (opts && opts.upsert) text += ' on conflict ("' + m.key + '") do update set ' + cols.filter(function (c) { return c !== m.key; }).map(function (c) { return '"' + c + '" = excluded."' + c + '"'; }).join(', ');
        await run(text, params);
      }
      delete cache[name];
      return objs;
    }
    async function insert(name, obj, opts) { await insertMany(name, [obj], opts); return obj; }
    async function update(name, id, patch) {
      const m = meta(name), params = [], sets = [];
      Object.keys(patch).forEach(function (c) {
        if (!m.cols[c] || c === m.key) return;
        params.push(toDb_(m.cols[c], patch[c]));
        sets.push('"' + c + '" = $' + params.length + '::' + CAST[m.cols[c]]);
      });
      let res;
      params.push(String(id));
      if (!sets.length) res = await run('select * from lms.' + m.t + ' where "' + m.key + '" = $' + params.length + '::text', params);
      else res = await run('update lms.' + m.t + ' set ' + sets.join(', ') + ' where "' + m.key + '" = $' + params.length + '::text returning *', params);
      if (!res.length) fail_('Data tidak ditemukan.');
      delete cache[name];
      return fromDb_(m, res[0]);
    }
    async function remove(name, id) {
      const m = meta(name);
      const res = await run('delete from lms.' + m.t + ' where "' + m.key + '" = $1::text returning "' + m.key + '"', [String(id)]);
      delete cache[name];
      return res.length > 0;
    }
    async function removeWhere(name, filter, pred) {
      if (emptyIn(filter)) return 0;
      const m = meta(name);
      if (!Object.keys(filter || {}).length && !pred) throw new Error('removeWhere tanpa filter ditolak.');
      let n;
      if (pred) {
        const ids = (await where(name, filter, pred)).map(function (r) { return r[m.key]; });
        if (!ids.length) return 0;
        const res = await run('delete from lms.' + m.t + ' where "' + m.key + '" = any($1::text[]) returning 1', [ids]);
        n = res.length;
      } else {
        const params = [];
        const res = await run('delete from lms.' + m.t + whereSql(m, filter, params) + ' returning 1', params);
        n = res.length;
      }
      delete cache[name];
      return n;
    }
    async function lock(key) { await run('select pg_advisory_xact_lock(hashtext($1::text))', [String(key)]); }

    /* --- cache sementara (pengganti CacheService) --- */
    async function kvGet(k) {
      const r = await run('select v from lms.kv where k = $1::text and (exp is null or exp > $2::float8)', [k, Date.now()]);
      return r.length ? r[0].v : null;
    }
    async function kvPut(k, v, ttlSec) {
      await run('insert into lms.kv (k, v, exp) values ($1::text, $2::text, $3::float8) on conflict (k) do update set v = excluded.v, exp = excluded.exp',
        [k, String(v), ttlSec ? Date.now() + ttlSec * 1000 : null]);
    }
    async function kvDel(k) { await run('delete from lms.kv where k = $1::text', [k]); }

    return {
      run: run, all: all, where: where, find: find, get: get, count: count, insert: insert, insertMany: insertMany,
      update: update, remove: remove, removeWhere: removeWhere, lock: lock, kvGet: kvGet, kvPut: kvPut, kvDel: kvDel,
      forget: function (name) { if (name) delete cache[name]; else cache = {}; }
    };
  }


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


  /* ===========================================================================
   *  LOGIKA LMS — dibuat per permintaan (DB = koneksi/transaksi permintaan itu)
   * ========================================================================= */
  function makeScope(DB, R) {
    // R = { root: makeDb(sql) di luar transaksi, token, meta }

    /* ---------- pengaturan & bentuk keluaran ---------- */
    async function getSettings_() { const o = {}; (await DB.all('Settings')).forEach(function (r) { o[r.key] = r.value; }); return o; }
    async function setSetting_(k, v) {
      if (await DB.get('Settings', k)) await DB.update('Settings', k, { value: v });
      else await DB.insert('Settings', { key: k, value: v });
    }
    function publicSettings_(s) {
      return {
        site_name: s.site_name || 'LMS Sekolah', school_name: s.school_name || '', tagline: s.tagline || '',
        academic_year: s.academic_year || '', allow_register: s.allow_register === '1', teacher_import: s.teacher_import !== '0', version: CONFIG.VERSION,
        backend: 'supabase', drive: !!s.drive_url
      };
    }
    function briefUser_(u) { return { id: u.id, name: u.name, color: u.color, kelas: u.kelas, role: u.role }; }
    function publicUser_(u) {
      return {
        id: u.id, username: u.username, name: u.name, email: u.email, role: u.role, kelas: u.kelas, nisn: u.nisn,
        color: u.color, status: u.status || 'active', created_at: num_(u.created_at), last_login: num_(u.last_login)
      };
    }
    function catOut_(c) { return { id: c.id, name: c.name, description: c.description, sort: num_(c.sort) }; }
    function secOut_(s, isT) {
      const o = { id: s.id, title: s.title, summary: s.summary, sort: num_(s.sort), visible: bool_(s.visible) };
      if (isT) o.access = access_(s.access);   // daftar siswa hanya untuk guru
      return o;
    }
    function modOut_(m, full, isT) {
      const cfg = json_(m.config, {});
      if (!full && m.type === 'page') delete cfg.body;
      if (cfg.exam_token) { cfg.has_token = true; if (!isT) delete cfg.exam_token; }   // token ujian tidak pernah dikirim ke siswa
      const o = {
        id: m.id, course_id: m.course_id, section_id: m.section_id, type: m.type, title: m.title,
        intro: (full || m.type === 'label') ? m.intro : '', config: cfg, sort: num_(m.sort), visible: bool_(m.visible),
        open_date: num_(m.open_date), due_date: num_(m.due_date), max_grade: num_(m.max_grade, 100), created_at: num_(m.created_at)
      };
      if (isT) o.access = access_(m.access);   // daftar siswa hanya untuk guru
      return o;
    }
    function courseOut_(c, isTeacher) {
      const o = {
        id: c.id, fullname: c.fullname, shortname: c.shortname, summary: c.summary, category_id: c.category_id,
        cover: num_(c.cover), visible: bool_(c.visible), start_date: num_(c.start_date), end_date: num_(c.end_date), hasKey: !!c.enrol_key
      };
      if (isTeacher) o.enrol_key = c.enrol_key;
      return o;
    }
    async function usersMap_() { return mapBy_(await DB.all('Users'), 'id'); }

    /* ===========================================================================
     *  AUTENTIKASI & HAK AKSES
     * ========================================================================= */
    async function auth_(token) {
      if (!token) fail_('AUTH: Silakan masuk terlebih dahulu.');
      const t = await verifyJwt_(token);
      const u = await R.root.find('Users', { auth_uid: t.sub });
      if (!u) fail_('AUTH: Akun tidak ditemukan.');
      if (!(await sessionAlive_(R.root, t.sid))) fail_('AUTH: Sesi Anda telah berakhir. Silakan masuk kembali.');
      if (u.status === 'suspended') fail_('AUTH: Akun Anda dinonaktifkan.');
      return u;
    }

    /** Akun baru. Password disimpan sebagai hash sementara; akun Supabase Auth dibuat saat login pertama. */
    async function createUser_(d, opts) {
      opts = opts || {};
      const username = str_(d.username).trim().toLowerCase();
      if (!/^[a-z0-9._-]{3,40}$/.test(username)) fail_('Username "' + username + '" tidak valid (3–40 karakter: huruf kecil, angka, titik, minus, garis bawah).');
      if (!opts.skipCheck && await DB.find('Users', { username: username })) fail_('Username "' + username + '" sudah digunakan.');
      const pw = str_(d.password);
      if (pw.length < 4) fail_('Password minimal 4 karakter.');
      if (pw.length > 64) fail_('Password maksimal 64 karakter.');
      const name = str_(d.name).trim();
      if (!name) fail_('Nama lengkap wajib diisi.');
      if (!opts.skipCheck && await nisnOwner_(d.nisn)) fail_('NISN ' + str_(d.nisn).trim() + ' sudah terdaftar pada akun lain.');
      const salt = newSalt_();
      const u = {
        id: uid_('u'), username: username, password_hash: await hash_(pw, salt), salt: salt, name: name.slice(0, 100),
        email: str_(d.email).trim().slice(0, 120), role: ROLES.indexOf(d.role) >= 0 ? d.role : 'student',
        kelas: str_(d.kelas).trim().slice(0, 40), nisn: str_(d.nisn).trim().slice(0, 30),
        color: d.color || COLORS[Math.floor(Math.random() * COLORS.length)], status: 'active', created_at: now_(), last_login: '', auth_uid: null
      };
      if (!opts.noInsert) await DB.insert('Users', u);
      return u;
    }

    /** Akun pemilik NISN (NISN unik per siswa). */
    async function nisnOwner_(nisn, exceptId) {
      const n = str_(nisn).trim();
      if (!n) return null;
      return DB.find('Users', { nisn: n }, function (u) { return u.id !== exceptId; });
    }
    /** Password LMS cocok? (akun aktif di Supabase Auth: dicek ke Auth; akun lama: hash). Mengembalikan token bila login Auth. */
    async function checkPassword_(u, pw) {
      if (u.auth_uid) return await gtPasswordGrant_(u, pw);
      if (!u.password_hash) return null;
      return (await hash_(pw, u.salt)) === u.password_hash ? { legacy: true } : null;
    }
    /** Ganti password: akun Auth → diperbarui di Supabase Auth; akun yang belum pernah login → hash sementara. */
    async function setPassword_(u, pw) {
      pw = str_(pw);
      if (pw.length < 4) fail_('Password minimal 4 karakter.');
      if (pw.length > 64) fail_('Password maksimal 64 karakter.');
      if (u.auth_uid) { await gtUpdateUser_(u.auth_uid, { password: authPw_(pw) }); return { password_hash: '', salt: '' }; }
      const salt = newSalt_();
      return { salt: salt, password_hash: await hash_(pw, salt) };
    }
    /** Aktifkan akun di Supabase Auth (login pertama akun hasil impor/migrasi). */
    async function activateAuth_(u, pw) {
      const authId = await gtCreateUser_(u, pw);
      await DB.update('Users', u.id, { auth_uid: authId, password_hash: '', salt: '' });
      u.auth_uid = authId;
      return authId;
    }

    async function userCourseRoles_(u) {
      const m = {};
      if (u.role === 'admin') { (await DB.all('Courses')).forEach(function (c) { m[c.id] = 'teacher'; }); return m; }
      (await DB.where('Enrolments', { user_id: u.id })).forEach(function (e) { m[e.course_id] = e.role === 'teacher' ? 'teacher' : 'student'; });
      return m;
    }
    async function courseAccess_(u, courseId) {
      const c = await DB.get('Courses', courseId);
      if (!c) fail_('Mapel tidak ditemukan.');
      if (u.role === 'admin') return { course: c, role: 'teacher' };
      const e = await DB.find('Enrolments', { course_id: c.id, user_id: u.id });
      if (!e) return { course: c, role: null };
      const role = e.role === 'teacher' ? 'teacher' : 'student';
      if (role === 'student' && !bool_(c.visible)) fail_('Mapel ini sedang disembunyikan oleh guru.');
      return { course: c, role: role };
    }
    async function requireCourse_(u, courseId, needTeacher) {
      const a = await courseAccess_(u, courseId);
      if (!a.role) fail_('Anda belum terdaftar di mata pelajaran ini.');
      if (needTeacher && a.role !== 'teacher') fail_('Hanya guru mata pelajaran yang dapat melakukan ini.');
      return a;
    }
    /* Visibilitas per siswa. access: null (= mengikuti "visible") atau
       { mode: 'only',   users: [...] } → hanya siswa terpilih yang melihat
       { mode: 'except', users: [...] } → semua siswa kecuali yang terpilih */
    function access_(v) {
      const a = json_(v, null);
      if (!a || (a.mode !== 'only' && a.mode !== 'except') || !Array.isArray(a.users)) return null;
      return { mode: a.mode, users: a.users.map(String) };
    }
    function accessOk_(v, uid) {
      const a = access_(v);
      if (!a) return true;
      const inList = a.users.indexOf(String(uid)) >= 0;
      return a.mode === 'only' ? inList : !inList;
    }
    function secVisible_(s, uid) { return bool_(s.visible) && accessOk_(s.access, uid); }
    async function sectionVis_(courseIds, uid) {
      const o = {};
      const rows = courseIds ? await DB.where('Sections', { course_id: courseIds }) : await DB.all('Sections');
      rows.forEach(function (s) { o[s.id] = secVisible_(s, uid); });
      return o;
    }
    function visibleForStudent_(m, secVis, uid) { return bool_(m.visible) && accessOk_(m.access, uid) && secVis[m.section_id] !== false; }
    /** Siswa yang dituju aktivitas (pembatasan siswa pada aktivitas & topiknya), untuk daftar di sisi guru. */
    async function audience_(m, sec) {
      sec = sec || await DB.get('Sections', m.section_id);
      return function (uid) { return accessOk_(m.access, uid) && (!sec || accessOk_(sec.access, uid)); };
    }
    async function moduleAccess_(u, moduleId, needTeacher) {
      const m = await DB.get('Modules', moduleId);
      if (!m) fail_('Aktivitas tidak ditemukan.');
      const a = await requireCourse_(u, m.course_id, needTeacher);
      if (a.role !== 'teacher' && !visibleForStudent_(m, await sectionVis_([m.course_id], u.id), u.id)) fail_('Aktivitas ini sedang tidak tersedia.');
      a.module = m;
      return a;
    }
    async function markComplete_(mid, uid) {
      if (!(await DB.find('Completions', { module_id: mid, user_id: uid }))) {
        await DB.insert('Completions', { id: uid_('cp'), module_id: mid, user_id: uid, completed_at: now_() }, { ignoreDup: true });
      }
    }
    async function completionSet_(uid) { const o = {}; (await DB.where('Completions', { user_id: uid })).forEach(function (c) { o[c.module_id] = num_(c.completed_at); }); return o; }

    /* ===========================================================================
     *  AKSI: SESI & PROFIL
     * ========================================================================= */
    async function actLogin_(ctx, p) {
      const username = str_(p.username).trim().toLowerCase(), pw = str_(p.password);
      if (!username || !pw) fail_('Masukkan username dan password.');
      if (pw.length > 200) fail_('Username atau password salah.');
      // penghitung salah password dicatat di luar transaksi (R.root) agar tidak ikut dibatalkan saat login gagal
      const fk = 'fail_' + username, fails = num_(await R.root.kvGet(fk));
      if (fails >= 8) fail_('Terlalu banyak percobaan gagal. Coba lagi dalam 5 menit.');
      const u = await DB.find('Users', { username: username });
      const res = u ? await checkPassword_(u, pw) : null;
      if (!u || !res) {
        await R.root.kvPut(fk, String(fails + 1), 300);
        fail_('Username atau password salah.');
      }
      if (u.status === 'suspended') { if (res.token) await gtLogout_(res.token); fail_('Akun Anda dinonaktifkan. Hubungi administrator.'); }
      let tok = res;
      if (res.legacy) {
        await activateAuth_(u, pw);
        tok = await gtPasswordGrant_(u, pw);
        if (!tok) fail_('Akun berhasil diaktifkan, tetapi login ke Supabase Auth gagal. Coba masuk sekali lagi.');
      }
      await R.root.kvDel(fk);
      const fresh = await DB.update('Users', u.id, { last_login: now_() });
      return Object.assign(tok, { boot: await bootData_(fresh) });
    }

    async function actRegister_(ctx, p) {
      if ((await getSettings_()).allow_register !== '1') fail_('Pendaftaran mandiri tidak diaktifkan. Hubungi administrator.');
      const u = await createUser_({ username: p.username, password: p.password, name: p.name, email: p.email, kelas: p.kelas, nisn: p.nisn, role: 'student' });
      await activateAuth_(u, p.password);
      const tok = await gtPasswordGrant_(u, p.password);
      if (!tok) fail_('Akun dibuat. Silakan masuk dengan username dan password Anda.');
      const fresh = await DB.update('Users', u.id, { last_login: now_() });
      return Object.assign(tok, { boot: await bootData_(fresh) });
    }

    async function actRefresh_(ctx, p) {
      if (!p.refresh_token) fail_('AUTH: Sesi Anda telah berakhir. Silakan masuk kembali.');
      return await gtRefresh_(p.refresh_token);
    }

    async function actLogout_(ctx) { await gtLogout_(ctx.token); return true; }

    async function bootData_(u) {
      return {
        user: publicUser_(u), settings: publicSettings_(await getSettings_()), courses: await myCourses_(u),
        categories: (await DB.all('Categories')).map(catOut_).sort(bySort_),
        openQuizzes: await openQuizzes_(u)          // kuis yang belum selesai → langsung dilanjutkan setelah login
      };
    }
    async function actBoot_(ctx) { return bootData_(ctx.user); }

    async function actSaveProfile_(ctx, p) {
      const name = str_(p.name).trim();
      if (!name) fail_('Nama wajib diisi.');
      const patch = { name: name.slice(0, 100), email: str_(p.email).trim().slice(0, 120) };
      if (p.color && /^#[0-9a-f]{6}$/i.test(p.color)) patch.color = p.color;
      return publicUser_(await DB.update('Users', ctx.user.id, patch));
    }

    async function actChangePassword_(ctx, p) {
      const u = ctx.user;
      const res = await checkPassword_(u, str_(p.old));
      if (!res) fail_('Password lama salah.');
      if (res.token) await gtLogout_(res.token);       // sesi uji password lama tidak dipakai
      if (str_(p.password).length < 4) fail_('Password baru minimal 4 karakter.');
      await DB.update('Users', u.id, await setPassword_(u, p.password));
      return true;
    }

    /* ===========================================================================
     *  AKSI: DASBOR, MAPEL SAYA, KATALOG
     * ========================================================================= */
    async function courseStatsCtx_(u, roles) {
      const cids = Object.keys(roles);
      const users = await usersMap_(), teachers = {}, studentCount = {};
      (await DB.where('Enrolments', { course_id: cids })).forEach(function (e) {
        if (e.role === 'teacher') {
          const t = users[e.user_id];
          if (t) (teachers[e.course_id] = teachers[e.course_id] || []).push({ id: t.id, name: t.name, color: t.color });
        } else if (users[e.user_id]) studentCount[e.course_id] = (studentCount[e.course_id] || 0) + 1;
      });
      const secVis = await sectionVis_(cids, u.id);
      const mods = await DB.where('Modules', { course_id: cids }, null, { light: true });
      const compl = await completionSet_(u.id);
      const toGrade = {};
      const tMods = mods.filter(function (m) { return roles[m.course_id] === 'teacher' && m.type === 'assign'; });
      const modById = mapBy_(mods, 'id');
      (await DB.where('Submissions', { module_id: tMods.map(function (m) { return m.id; }), status: 'submitted' })).forEach(function (s) {
        const m = modById[s.module_id];
        if (m && s.grade === '') toGrade[m.course_id] = (toGrade[m.course_id] || 0) + 1;
      });
      return { uid: u.id, teachers: teachers, studentCount: studentCount, secVis: secVis, mods: mods, compl: compl, toGrade: toGrade, users: users };
    }

    function progressFor_(courseId, x) {
      const list = x.mods.filter(function (m) { return m.course_id === courseId && m.type !== 'label' && visibleForStudent_(m, x.secVis, x.uid); });
      const done = list.filter(function (m) { return x.compl[m.id]; }).length;
      return { done: done, total: list.length, pct: list.length ? Math.round(done / list.length * 100) : 0 };
    }

    function courseCard_(c, role, cats, x) {
      const o = {
        id: c.id, fullname: c.fullname, shortname: c.shortname, category: (cats[c.category_id] || {}).name || '',
        category_id: c.category_id, cover: num_(c.cover), visible: bool_(c.visible), start_date: num_(c.start_date),
        end_date: num_(c.end_date), role: role || null
      };
      if (x) {
        o.summary = plain_(c.summary).slice(0, 220);
        o.teachers = x.teachers[c.id] || [];
        o.students = x.studentCount[c.id] || 0;
        if (role === 'student') o.progress = progressFor_(c.id, x);
        if (role === 'teacher') o.toGrade = x.toGrade[c.id] || 0;
      }
      return o;
    }

    async function myCourses_(u, detail) {
      const roles = await userCourseRoles_(u), cats = mapBy_(await DB.all('Categories'), 'id');
      const x = detail ? await courseStatsCtx_(u, roles) : null;
      return (await DB.all('Courses'))
        .filter(function (c) { return roles[c.id] && (roles[c.id] === 'teacher' || bool_(c.visible)); })
        .map(function (c) { return courseCard_(c, roles[c.id], cats, x); })
        .sort(function (a, b) { return a.fullname.localeCompare(b.fullname); });
    }
    async function actMyCourses_(ctx) { return myCourses_(ctx.user, true); }

    async function announcementsFor_(u, roles, courseId, limit) {
      roles = roles || await userCourseRoles_(u);
      const users = await usersMap_(), courses = mapBy_(await DB.all('Courses'), 'id');
      const rows = courseId ? await DB.where('Announcements', { course_id: courseId })
        : await DB.where('Announcements', { course_id: [''].concat(Object.keys(roles)) });
      return rows
        .filter(function (a) { return courseId ? a.course_id === courseId : (!a.course_id || roles[a.course_id]); })
        .map(function (a) {
          const au = users[a.user_id];
          return {
            id: a.id, course_id: a.course_id, course: a.course_id && courses[a.course_id] ? courses[a.course_id].fullname : '',
            title: a.title, message: a.message, created_at: num_(a.created_at), author: au ? briefUser_(au) : { name: 'Admin' }
          };
        })
        .sort(function (a, b) { return b.created_at - a.created_at; })
        .slice(0, limit || 50);
    }

    /** Kuis yang belum selesai milik siswa (mis. setelah PC mati listrik / internet putus) untuk tombol "Lanjutkan" di dasbor. */
    async function openQuizzes_(u, roles, x, cById) {
      const open = await DB.where('Attempts', { user_id: u.id, status: 'inprogress' }, function (t) { return !bool_(t.preview); });
      if (!open.length) return [];
      roles = roles || await userCourseRoles_(u);
      x = x || await courseStatsCtx_(u, roles);
      cById = cById || mapBy_((await DB.all('Courses')).filter(function (c) { return roles[c.id] && (roles[c.id] === 'teacher' || bool_(c.visible)); }), 'id');
      const now = now_(), modById = mapBy_(x.mods, 'id'), out = [];
      open.forEach(function (t) {
        const m = modById[t.module_id], c = m && cById[m.course_id];
        if (!m || !c || roles[m.course_id] !== 'student' || !visibleForStudent_(m, x.secVis, x.uid)) return;
        const cfg = json_(m.config, {}), o = {
          id: m.id, title: m.title, course: c.fullname, pause: pauseMode_(cfg), exam: !!cfg.exam,
          answered: Object.keys(json_(t.answers, {})).length, total: json_(t.layout, []).length,
          last_seen: num_(t.last_seen) || num_(t.started_at)
        };
        if (o.pause) o.remaining = Math.max(0, attemptRemaining_(cfg, attemptClock_(t, now).time_used));
        else {
          const dl = attemptDeadline_(t, m, cfg);
          if (dl && now > dl + 90000) return;        // waktu sudah habis; akan dinilai otomatis saat dibuka
          if (dl) o.remaining = Math.max(0, dl - now);
        }
        out.push(o);
      });
      return out.sort(function (a, b) { return b.last_seen - a.last_seen; });   // yang terakhir dikerjakan lebih dulu
    }

    async function actDashboard_(ctx) {
      const u = ctx.user, roles = await userCourseRoles_(u), x = await courseStatsCtx_(u, roles), cats = mapBy_(await DB.all('Categories'), 'id');
      const courses = (await DB.all('Courses'))
        .filter(function (c) { return roles[c.id] && (roles[c.id] === 'teacher' || bool_(c.visible)); })
        .map(function (c) { return courseCard_(c, roles[c.id], cats, x); })
        .sort(function (a, b) { return a.fullname.localeCompare(b.fullname); });
      const cById = mapBy_(courses, 'id'), now = now_();
      const gradableIds = x.mods.filter(function (m) { return GRADABLE.indexOf(m.type) >= 0; }).map(function (m) { return m.id; });
      const tModIds = x.mods.filter(function (m) { return roles[m.course_id] === 'teacher' && m.type === 'assign'; }).map(function (m) { return m.id; });
      const subs = (await DB.where('Submissions', { module_id: tModIds, status: 'submitted' }))
        .concat((await DB.where('Submissions', { user_id: u.id, module_id: gradableIds })).filter(function (s) { return tModIds.indexOf(s.module_id) < 0; }));
      const subCount = {}, need = {};
      subs.forEach(function (s) {
        if (s.status !== 'submitted') return;
        subCount[s.module_id] = (subCount[s.module_id] || 0) + 1;
        if (s.grade === '') need[s.module_id] = (need[s.module_id] || 0) + 1;
      });
      const timeline = [];
      x.mods.forEach(function (m) {
        if (GRADABLE.indexOf(m.type) < 0) return;
        const c = cById[m.course_id], due = num_(m.due_date);
        if (!c || !due) return;
        const role = roles[m.course_id];
        if (role === 'student') {
          if (!visibleForStudent_(m, x.secVis, x.uid) || x.compl[m.id] || due < now - 60 * 864e5) return;
        } else if (due < now - 7 * 864e5) return;
        timeline.push({
          id: m.id, type: m.type, exam: isExam_(m), title: m.title, course_id: c.id, course: c.fullname, due: due, overdue: due < now, role: role,
          need: need[m.id] || 0, submitted: subCount[m.id] || 0, students: x.studentCount[m.course_id] || 0
        });
      });
      timeline.sort(function (a, b) { return a.due - b.due; });

      const stats = {}, recent = [];
      const teacherCourses = courses.filter(function (c) { return c.role === 'teacher'; });
      const studentCourses = courses.filter(function (c) { return c.role === 'student'; });
      const modById = mapBy_(x.mods, 'id');
      if (u.role === 'admin') {
        const all = await DB.all('Users');
        stats.users = all.length;
        stats.teachers = all.filter(function (v) { return v.role === 'teacher'; }).length;
        stats.students = all.filter(function (v) { return v.role === 'student'; }).length;
        stats.courses = courses.length;
        stats.toGrade = teacherCourses.reduce(function (s, c) { return s + (c.toGrade || 0); }, 0);
      } else if (u.role === 'teacher' || teacherCourses.length) {
        const uniq = {};
        const tcids = Object.keys(roles).filter(function (k) { return roles[k] === 'teacher'; });
        (await DB.where('Enrolments', { course_id: tcids, role: 'student' })).forEach(function (e) { uniq[e.user_id] = 1; });
        stats.courses = teacherCourses.length;
        stats.students = Object.keys(uniq).length;
        stats.toGrade = teacherCourses.reduce(function (s, c) { return s + (c.toGrade || 0); }, 0);
        stats.activities = x.mods.filter(function (m) { return roles[m.course_id] === 'teacher' && m.type !== 'label'; }).length;
      }
      if (studentCourses.length) {
        stats.myCourses = studentCourses.length;
        stats.progress = studentCourses.length ? Math.round(studentCourses.reduce(function (s, c) { return s + c.progress.pct; }, 0) / studentCourses.length) : 0;
        stats.pending = timeline.filter(function (t) { return t.role === 'student' && !t.overdue; }).length;
        stats.overdue = timeline.filter(function (t) { return t.role === 'student' && t.overdue; }).length;
      }
      // Aktivitas terbaru
      if (teacherCourses.length) {
        subs.filter(function (s) { const m = modById[s.module_id]; return m && roles[m.course_id] === 'teacher' && s.status === 'submitted'; })
          .sort(function (a, b) { return num_(b.submitted_at) - num_(a.submitted_at); }).slice(0, 6)
          .forEach(function (s) {
            const m = modById[s.module_id], st = x.users[s.user_id];
            recent.push({ kind: 'submission', module_id: m.id, title: m.title, course: (cById[m.course_id] || {}).fullname, who: st ? st.name : '(dihapus)', color: st ? st.color : '#999', time: num_(s.submitted_at), graded: s.grade !== '' });
          });
      } else {
        subs.filter(function (s) { return s.user_id === u.id && s.grade !== '' && modById[s.module_id]; }).forEach(function (s) {
          const m = modById[s.module_id];
          recent.push({ kind: 'grade', module_id: m.id, title: m.title, course: (cById[m.course_id] || {}).fullname, grade: num_(s.grade), max: num_(m.max_grade, 100), time: num_(s.graded_at) });
        });
        (await DB.where('Attempts', { user_id: u.id, status: 'finished' })).filter(function (t) { return !bool_(t.preview) && modById[t.module_id]; }).forEach(function (t) {
          const m = modById[t.module_id];
          recent.push({ kind: 'quiz', module_id: m.id, attempt_id: t.id, title: m.title, course: (cById[m.course_id] || {}).fullname, grade: num_(t.grade), max: num_(m.max_grade, 100), time: num_(t.finished_at) });
        });
        recent.sort(function (a, b) { return b.time - a.time; });
        recent.splice(6);
      }
      return { courses: courses, timeline: timeline, announcements: await announcementsFor_(u, roles, null, 5), stats: stats, recent: recent, openQuizzes: await openQuizzes_(u, roles, x, cById) };
    }

    async function actCatalog_(ctx) {
      const u = ctx.user, roles = await userCourseRoles_(u), users = await usersMap_(), teachers = {}, count = {};
      (await DB.all('Enrolments')).forEach(function (e) {
        if (e.role === 'teacher' && users[e.user_id]) (teachers[e.course_id] = teachers[e.course_id] || []).push(users[e.user_id].name);
        if (e.role === 'student') count[e.course_id] = (count[e.course_id] || 0) + 1;
      });
      const courses = (await DB.all('Courses'))
        .filter(function (c) { return bool_(c.visible) || roles[c.id] === 'teacher'; })
        .map(function (c) {
          return {
            id: c.id, fullname: c.fullname, shortname: c.shortname, category_id: c.category_id, cover: num_(c.cover),
            summary: plain_(c.summary).slice(0, 220), teachers: teachers[c.id] || [], students: count[c.id] || 0,
            enrolled: !!roles[c.id], role: roles[c.id] || null, selfEnrol: !!c.enrol_key, visible: bool_(c.visible)
          };
        })
        .sort(function (a, b) { return a.fullname.localeCompare(b.fullname); });
      return { categories: (await DB.all('Categories')).map(catOut_).sort(bySort_), courses: courses };
    }

    /* ===========================================================================
     *  AKSI: HALAMAN MAPEL
     * ========================================================================= */
    function quizGrade_(atts, method) {
      if (!atts || !atts.length) return null;
      const sorted = atts.slice().sort(function (a, b) { return num_(a.started_at) - num_(b.started_at); });
      const g = sorted.map(function (t) { return num_(t.grade); });
      if (method === 'first') return g[0];
      if (method === 'last') return g[g.length - 1];
      if (method === 'average') return round2_(g.reduce(function (s, v) { return s + v; }, 0) / g.length);
      return Math.max.apply(null, g);
    }

    async function actCourse_(ctx, p) {
      const u = ctx.user, a = await courseAccess_(u, p.id), c = a.course;
      const users = await usersMap_();
      const enrols = await DB.where('Enrolments', { course_id: c.id });
      const teachers = enrols.filter(function (e) { return e.role === 'teacher'; }).map(function (e) { return users[e.user_id]; })
        .filter(Boolean).map(function (t) { return { id: t.id, name: t.name, color: t.color }; });
      const cat = await DB.get('Categories', c.category_id);
      const isT = a.role === 'teacher';
      const out = { course: courseOut_(c, isT), category: cat ? cat.name : '', teachers: teachers, role: a.role };
      if (!a.role) {
        if (!bool_(c.visible)) fail_('Mapel tidak tersedia.');
        out.needEnrol = true;
        out.selfEnrol = !!c.enrol_key;
        return out;
      }
      let sections = (await DB.where('Sections', { course_id: c.id })).sort(bySort_);
      const secVis = {};
      sections.forEach(function (s) { secVis[s.id] = isT ? bool_(s.visible) : secVisible_(s, u.id); });
      if (!isT) sections = sections.filter(function (s) { return secVis[s.id]; });
      let mods = (await DB.where('Modules', { course_id: c.id }, null, { light: true })).sort(bySort_);
      if (!isT) mods = mods.filter(function (m) { return visibleForStudent_(m, secVis, u.id); });
      const modIdList = mods.map(function (m) { return m.id; }), info = {}, compl = {};
      (await DB.where('Completions', { user_id: u.id, module_id: modIdList })).forEach(function (x) { compl[x.module_id] = 1; });
      const modType = {};
      mods.forEach(function (m) { modType[m.id] = m; });
      if (isT) {
        (await DB.where('Submissions', { module_id: modIdList, status: 'submitted' })).forEach(function (s) {
          const i = info[s.module_id] = info[s.module_id] || { submitted: 0, need: 0 };
          i.submitted++;
          if (s.grade === '') i.need++;
        });
        (await DB.where('Attempts', { module_id: modIdList, status: 'finished' })).forEach(function (t) {
          if (bool_(t.preview)) return;
          const i = info[t.module_id] = info[t.module_id] || {};
          i.attempts = (i.attempts || 0) + 1;
        });
        (await DB.where('Posts', { module_id: modIdList, parent_id: null })).forEach(function (t) {
          const i = info[t.module_id] = info[t.module_id] || {};
          i.discussions = (i.discussions || 0) + 1;
        });
        out.studentCount = enrols.filter(function (e) { return e.role === 'student' && users[e.user_id]; }).length;
      } else {
        (await DB.where('Submissions', { user_id: u.id, module_id: modIdList })).forEach(function (s) {
          info[s.module_id] = { status: s.status, grade: s.grade === '' ? null : num_(s.grade) };
        });
        const at = {};
        (await DB.where('Attempts', { user_id: u.id, module_id: modIdList, status: 'finished' })).forEach(function (t) {
          if (!bool_(t.preview)) (at[t.module_id] = at[t.module_id] || []).push(t);
        });
        Object.keys(at).forEach(function (mid) {
          info[mid] = { attempts: at[mid].length, grade: quizGrade_(at[mid], json_(modType[mid].config, {}).grade_method) };
        });
      }
      const outMods = mods.map(function (m) { const o = modOut_(m, false, isT); o.done = !!compl[m.id]; o.info = info[m.id] || null; return o; });
      out.sections = sections.map(function (s) {
        const so = secOut_(s, isT);
        so.modules = outMods.filter(function (m) { return m.section_id === s.id; });
        return so;
      });
      if (!isT) {
        const track = outMods.filter(function (m) { return m.type !== 'label'; });
        const done = track.filter(function (m) { return m.done; }).length;
        out.progress = { done: done, total: track.length, pct: track.length ? Math.round(done / track.length * 100) : 0 };
      }
      out.announcements = await announcementsFor_(u, null, c.id, 3);
      return out;
    }

    async function actEnrolSelf_(ctx, p) {
      const u = ctx.user, c = await DB.get('Courses', p.id);
      if (!c || !bool_(c.visible)) fail_('Mapel tidak tersedia.');
      if (await DB.find('Enrolments', { course_id: c.id, user_id: u.id })) return true;
      if (!c.enrol_key) fail_('Mapel ini tidak membuka pendaftaran mandiri. Hubungi guru pengampu.');
      if (str_(p.key).trim() !== str_(c.enrol_key).trim()) fail_('Kunci pendaftaran salah.');
      await DB.insert('Enrolments', { id: uid_('e'), course_id: c.id, user_id: u.id, role: 'student', created_at: now_() }, { ignoreDup: true });
      return true;
    }

    async function actSaveCourse_(ctx, p) {
      const u = ctx.user;
      const fullname = str_(p.fullname).trim().slice(0, 150), shortname = str_(p.shortname).trim().slice(0, 40);
      if (!fullname) fail_('Nama lengkap mata pelajaran wajib diisi.');
      if (!shortname) fail_('Nama singkat mata pelajaran wajib diisi.');
      if ((await DB.all('Courses')).some(function (c) { return c.shortname.toLowerCase() === shortname.toLowerCase() && c.id !== p.id; })) fail_('Nama singkat "' + shortname + '" sudah dipakai mata pelajaran lain.');
      const rec = {
        category_id: str_(p.category_id), fullname: fullname, shortname: shortname, summary: limit_(p.summary, 40000, 'Ringkasan'),
        enrol_key: str_(p.enrol_key).trim().slice(0, 60), cover: num_(p.cover), visible: p.visible === false ? '0' : '1',
        start_date: num_(p.start_date) || '', end_date: num_(p.end_date) || ''
      };
      if (p.id) {
        await requireCourse_(u, p.id, true);
        await DB.update('Courses', p.id, rec);
        return { id: p.id };
      }
      if (u.role === 'student') fail_('Hanya guru atau admin yang dapat membuat mata pelajaran.');
      const id = uid_('c');
      rec.id = id; rec.created_by = u.id; rec.created_at = now_();
      await DB.insert('Courses', rec);
      const n = Math.max(0, Math.min(52, num_(p.sections, 4)));
      const secs = [{ id: uid_('s'), course_id: id, title: 'Umum', summary: '', sort: 0, visible: '1' }];
      for (let i = 1; i <= n; i++) secs.push({ id: uid_('s') + i, course_id: id, title: 'Topik ' + i, summary: '', sort: i, visible: '1' });
      await DB.insertMany('Sections', secs);
      if (u.role === 'teacher') await DB.insert('Enrolments', { id: uid_('e'), course_id: id, user_id: u.id, role: 'teacher', created_at: now_() });
      return { id: id };
    }

    async function deleteModulesData_(ids) {
      const list = Object.keys(ids);
      if (!list.length) return;
      for (const t of ['Questions', 'Attempts', 'Submissions', 'Posts', 'Completions']) {
        await DB.removeWhere(t, { module_id: list });
      }
      await DB.run('delete from lms.exam_seen where module_id = any($1::text[])', [list]);
    }

    async function actDeleteCourse_(ctx, p) {
      await requireCourse_(ctx.user, p.id, true);
      const ids = idSet_(await DB.where('Modules', { course_id: p.id }, null, { light: true }));
      await deleteModulesData_(ids);
      await DB.removeWhere('Modules', { course_id: p.id });
      await DB.removeWhere('Sections', { course_id: p.id });
      await DB.removeWhere('Enrolments', { course_id: p.id });
      await DB.removeWhere('Announcements', { course_id: p.id });
      await DB.remove('Courses', p.id);
      return true;
    }

    /* ---------- Topik (Section) ---------- */
    async function actSaveSection_(ctx, p) {
      const u = ctx.user, title = str_(p.title).trim().slice(0, 150), summary = limit_(p.summary, 40000, 'Ringkasan');
      if (p.id) {
        const s = await DB.get('Sections', p.id);
        if (!s) fail_('Topik tidak ditemukan.');
        await requireCourse_(u, s.course_id, true);
        await DB.update('Sections', p.id, { title: title || s.title, summary: summary, visible: p.visible === false ? '0' : '1' });
        return { id: p.id };
      }
      await requireCourse_(u, p.course_id, true);
      const sort = (await DB.where('Sections', { course_id: p.course_id })).reduce(function (mx, s) { return Math.max(mx, num_(s.sort)); }, -1) + 1;
      const id = uid_('s');
      await DB.insert('Sections', { id: id, course_id: p.course_id, title: title || ('Topik ' + sort), summary: summary, sort: sort, visible: p.visible === false ? '0' : '1' });
      return { id: id };
    }

    async function actDeleteSection_(ctx, p) {
      const s = await DB.get('Sections', p.id);
      if (!s) fail_('Topik tidak ditemukan.');
      await requireCourse_(ctx.user, s.course_id, true);
      const secs = (await DB.where('Sections', { course_id: s.course_id })).sort(bySort_);
      if (secs[0] && secs[0].id === s.id) fail_('Topik pertama ("Umum") tidak dapat dihapus.');
      const ids = idSet_(await DB.where('Modules', { section_id: s.id }, null, { light: true }));
      await deleteModulesData_(ids);
      await DB.removeWhere('Modules', { section_id: s.id });
      await DB.remove('Sections', s.id);
      return true;
    }

    async function actMoveSection_(ctx, p) {
      const s = await DB.get('Sections', p.id);
      if (!s) fail_('Topik tidak ditemukan.');
      await requireCourse_(ctx.user, s.course_id, true);
      const secs = (await DB.where('Sections', { course_id: s.course_id })).sort(bySort_);
      const i = secs.findIndex(function (x) { return x.id === s.id; }), j = i + (num_(p.dir) < 0 ? -1 : 1);
      if (i <= 0 || j <= 0 || j >= secs.length) return false;
      const t = secs[i]; secs[i] = secs[j]; secs[j] = t;
      for (let k = 0; k < secs.length; k++) if (num_(secs[k].sort) !== k) await DB.update('Sections', secs[k].id, { sort: k });
      return true;
    }

    async function actToggleSection_(ctx, p) {
      const s = await DB.get('Sections', p.id);
      if (!s) fail_('Topik tidak ditemukan.');
      await requireCourse_(ctx.user, s.course_id, true);
      const r = await DB.update('Sections', s.id, { visible: bool_(s.visible) ? '0' : '1' });
      return { visible: bool_(r.visible) };
    }

    /* ---------- Aktivitas & Sumber Daya (Module) ---------- */
    async function nextModSort_(secId) {
      return (await DB.where('Modules', { section_id: secId }, null, { light: true })).reduce(function (mx, m) { return Math.max(mx, num_(m.sort)); }, -1) + 1;
    }

    function buildConfig_(t, c) {
      c = c || {};
      switch (t) {
        case 'page': return { body: str_(c.body) };
        case 'url': {
          let url = str_(c.url).trim();
          if (!url) fail_('URL wajib diisi.');
          if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
          return { url: url };
        }
        case 'assign': {
          const types = (Array.isArray(c.types) ? c.types : ['text', 'file']).filter(function (x) { return x === 'text' || x === 'file'; });
          if (!types.length) fail_('Pilih minimal satu jenis kiriman (teks daring atau unggah berkas).');
          return { types: types, max_files: Math.max(1, Math.min(10, num_(c.max_files, 3))), allow_late: c.allow_late !== false };
        }
        case 'quiz': return {
          time_limit: Math.max(0, Math.min(600, num_(c.time_limit))), attempts: Math.max(0, Math.min(50, num_(c.attempts, 1))),
          grade_method: ['highest', 'average', 'first', 'last'].indexOf(c.grade_method) >= 0 ? c.grade_method : 'highest',
          shuffle: !!c.shuffle, shuffle_options: !!c.shuffle_options, review: c.review !== false,
          pick: Math.max(0, Math.min(500, Math.floor(num_(c.pick)))),  // 0 = semua soal; N = ambil N soal acak dari bank per percobaan
          pause_offline: c.pause_offline !== false,                      // waktu dijeda saat koneksi siswa terputus
          // --- Mode ujian (anti-curang) ---
          exam: !!c.exam,
          exam_token: str_(c.exam_token).replace(/\s+/g, '').toUpperCase().slice(0, 20),
          exam_max: Math.max(1, Math.min(50, Math.floor(num_(c.exam_max, 3)))),          // batas pelanggaran
          exam_action: ['lock', 'submit', 'log'].indexOf(c.exam_action) >= 0 ? c.exam_action : 'lock',
          exam_fullscreen: c.exam_fullscreen !== false,
          exam_copy: c.exam_copy !== false,          // blokir salin/tempel/cetak
          exam_watermark: c.exam_watermark !== false,
          exam_single: c.exam_single !== false,      // satu perangkat/tab
          exam_lockpages: c.exam_lockpages !== false, // halaman lain LMS terkunci selama ujian
          grade_only: !!c.grade_only                   // setelah selesai siswa hanya melihat nilai (tanpa soal/jawaban/kunci)
        };
        case 'forum': return { teacher_only: !!c.teacher_only };
      }
      return {};
    }

    async function actSaveModule_(ctx, p) {
      const u = ctx.user;
      let m = null, courseId, type;
      if (p.id) {
        m = await DB.get('Modules', p.id);
        if (!m) fail_('Aktivitas tidak ditemukan.');
        courseId = m.course_id; type = m.type;
      } else {
        type = str_(p.type);
        if (MOD_TYPES.indexOf(type) < 0) fail_('Jenis aktivitas tidak dikenal.');
        courseId = str_(p.course_id);
      }
      await requireCourse_(u, courseId, true);
      const sec = await DB.get('Sections', p.section_id || (m && m.section_id));
      if (!sec || sec.course_id !== courseId) fail_('Topik tujuan tidak valid.');
      const title = str_(p.title).trim().slice(0, 200);
      if (!title && type !== 'label') fail_('Judul wajib diisi.');
      const old = m ? json_(m.config, {}) : {};
      const cfg = buildConfig_(type, p.config);
      if (type === 'file') {
        if (p.upload && p.upload.ref) cfg.file = await takeUpload_(u, p.upload.ref, 'material');
        else if (p.upload && p.upload.data) cfg.file = await saveUpload_(p.upload, 'Materi');
        else if (old.file) cfg.file = old.file;
        if (!cfg.file) fail_('Pilih berkas untuk diunggah.');
      }
      const rec = {
        section_id: sec.id, title: title || 'Teks & Media', intro: limit_(p.intro, 45000, 'Deskripsi/isi'),
        config: JSON.stringify(cfg), visible: p.visible === false ? '0' : '1',
        open_date: num_(p.open_date) || '', due_date: num_(p.due_date) || '',
        max_grade: GRADABLE.indexOf(type) >= 0 ? Math.max(1, Math.min(1000, num_(p.max_grade, 100))) : ''
      };
      if (rec.config.length > 45000) fail_('Isi materi terlalu panjang (maks ±45.000 karakter). Bagi menjadi beberapa halaman.');
      if (rec.open_date && rec.due_date && rec.due_date < rec.open_date) fail_('Batas waktu harus setelah tanggal dibuka.');
      if (m) {
        if (m.section_id !== sec.id) rec.sort = await nextModSort_(sec.id);
        await DB.update('Modules', m.id, rec);
        return { id: m.id };
      }
      rec.id = uid_('m'); rec.course_id = courseId; rec.type = type; rec.sort = await nextModSort_(sec.id); rec.created_at = now_();
      await DB.insert('Modules', rec);
      return { id: rec.id };
    }

    async function actDeleteModule_(ctx, p) {
      const m = await DB.get('Modules', p.id);
      if (!m) fail_('Aktivitas tidak ditemukan.');
      await requireCourse_(ctx.user, m.course_id, true);
      const ids = {}; ids[m.id] = 1;
      await deleteModulesData_(ids);
      await DB.remove('Modules', m.id);
      return true;
    }

    async function actMoveModule_(ctx, p) {
      const m = await DB.get('Modules', p.id);
      if (!m) fail_('Aktivitas tidak ditemukan.');
      await requireCourse_(ctx.user, m.course_id, true);
      const list = (await DB.where('Modules', { section_id: m.section_id }, null, { light: true })).sort(bySort_);
      const i = list.findIndex(function (x) { return x.id === m.id; }), j = i + (num_(p.dir) < 0 ? -1 : 1);
      if (j < 0 || j >= list.length) return false;
      const t = list[i]; list[i] = list[j]; list[j] = t;
      for (let k = 0; k < list.length; k++) if (num_(list[k].sort) !== k) await DB.update('Modules', list[k].id, { sort: k });
      return true;
    }

    /** "Sembunyikan…": semua siswa / tidak ada siswa / hanya siswa terpilih / semua kecuali siswa terpilih. */
    async function actSetAccess_(ctx, p) {
      const isSec = p.kind === 'section', table = isSec ? 'Sections' : 'Modules';
      const row = await DB.get(table, p.id);
      if (!row) fail_(isSec ? 'Topik tidak ditemukan.' : 'Aktivitas tidak ditemukan.');
      await requireCourse_(ctx.user, row.course_id, true);
      const mode = ['all', 'none', 'only', 'except'].indexOf(p.mode) >= 0 ? p.mode : fail_('Pilihan visibilitas tidak valid.');
      let access = '';
      if (mode === 'only' || mode === 'except') {
        const enrolled = {};
        (await DB.where('Enrolments', { course_id: row.course_id, role: 'student' })).forEach(function (e) { enrolled[e.user_id] = 1; });
        const seen = {}, users = (Array.isArray(p.users) ? p.users : []).map(String).filter(function (id) {
          if (!enrolled[id] || seen[id]) return false;
          seen[id] = 1; return true;
        }).slice(0, 5000);
        if (!users.length) fail_('Pilih minimal satu siswa.');
        access = JSON.stringify({ mode: mode, users: users });
      }
      const r = await DB.update(table, row.id, { visible: mode === 'none' ? '0' : '1', access: access });
      return { visible: bool_(r.visible), access: access_(r.access) };
    }

    async function actToggleModule_(ctx, p) {
      const m = await DB.get('Modules', p.id);
      if (!m) fail_('Aktivitas tidak ditemukan.');
      await requireCourse_(ctx.user, m.course_id, true);
      const r = await DB.update('Modules', m.id, { visible: bool_(m.visible) ? '0' : '1' });
      return { visible: bool_(r.visible) };
    }

    async function actDuplicateModule_(ctx, p) {
      const m = await DB.get('Modules', p.id);
      if (!m) fail_('Aktivitas tidak ditemukan.');
      await requireCourse_(ctx.user, m.course_id, true);
      const id = uid_('m');
      const copy = Object.assign({}, m, { id: id, title: (m.title + ' (salinan)').slice(0, 200), sort: num_(m.sort) + 0.5, created_at: now_() });
      await DB.insert('Modules', copy);
      const list = (await DB.where('Modules', { section_id: m.section_id }, null, { light: true })).sort(bySort_);
      for (let k = 0; k < list.length; k++) if (num_(list[k].sort) !== k) await DB.update('Modules', list[k].id, { sort: k });
      if (m.type === 'quiz') {
        await DB.insertMany('Questions', (await DB.where('Questions', { module_id: m.id })).sort(bySort_).map(function (q, k) {
          return Object.assign({}, q, { id: uid_('q') + k, module_id: id });
        }));
      }
      return { id: id };
    }

    async function actToggleCompletion_(ctx, p) {
      const u = ctx.user, a = await moduleAccess_(u, p.id);
      if (a.role !== 'student') fail_('Penanda selesai hanya untuk siswa.');
      if (GRADABLE.indexOf(a.module.type) >= 0) fail_('Aktivitas ini selesai otomatis setelah dikerjakan.');
      const c = await DB.find('Completions', { module_id: p.id, user_id: u.id });
      if (c) { await DB.remove('Completions', c.id); return { done: false }; }
      await markComplete_(p.id, u.id);
      return { done: true };
    }

    /* ---------- Halaman aktivitas ---------- */
    async function actModule_(ctx, p) {
      const u = ctx.user, a = await moduleAccess_(u, p.id), m = a.module, c = a.course, isT = a.role === 'teacher';
      const cfg = json_(m.config, {}), sec = await DB.get('Sections', m.section_id);
      const out = {
        module: modOut_(m, true, isT), course: { id: c.id, fullname: c.fullname, shortname: c.shortname, cover: num_(c.cover) },
        section: sec ? { id: sec.id, title: sec.title } : null, role: a.role
      };
      const secs = (await DB.where('Sections', { course_id: c.id })).sort(bySort_);
      const secOrder = {}, secVis = {};
      secs.forEach(function (s, i) { secOrder[s.id] = i; secVis[s.id] = secVisible_(s, u.id); });
      let list = (await DB.where('Modules', { course_id: c.id }, null, { light: true })).filter(function (x) { return x.type !== 'label' && secOrder[x.section_id] !== undefined; });
      if (!isT) list = list.filter(function (x) { return visibleForStudent_(x, secVis, u.id); });
      list.sort(function (x, y) { return (secOrder[x.section_id] - secOrder[y.section_id]) || (num_(x.sort) - num_(y.sort)); });
      const i = list.findIndex(function (x) { return x.id === m.id; });
      const nav = function (x) { return x ? { id: x.id, title: x.title, type: x.type, exam: isExam_(x) } : null; };
      out.prev = nav(list[i - 1]);
      out.next = nav(list[i + 1]);
      out.jump = list.map(nav);
      out.done = !!(await DB.find('Completions', { module_id: m.id, user_id: u.id }));
      if (!isT && ['page', 'url', 'file'].indexOf(m.type) >= 0 && !out.done) { await markComplete_(m.id, u.id); out.done = true; }
      if (m.type === 'assign') Object.assign(out, await assignView_(u, m, cfg, isT, c, sec));
      if (m.type === 'quiz') Object.assign(out, await quizView_(u, m, cfg, isT, c, sec));
      if (m.type === 'forum') Object.assign(out, await forumView_(u, m, cfg, isT));
      return out;
    }


    /* ===========================================================================
     *  AKSI: TUGAS (ASSIGNMENT)
     * ========================================================================= */
    function subOut_(s, users) {
      const g = users && users[s.graded_by];
      return {
        id: s.id, user_id: s.user_id, text: s.text, files: json_(s.files, []), status: s.status,
        submitted_at: num_(s.submitted_at), grade: s.grade === '' || s.grade === undefined ? null : num_(s.grade),
        feedback: s.feedback || '', graded_at: num_(s.graded_at), graded_by: g ? g.name : ''
      };
    }

    function assignState_(m, cfg, s) {
      const now = now_(), open = num_(m.open_date), due = num_(m.due_date);
      if (open && now < open) return { can: false, reason: 'Tugas belum dibuka.' };
      if (s && s.grade !== '') return { can: false, reason: 'Kiriman sudah dinilai sehingga tidak dapat diubah lagi.' };
      if (due && now > due && cfg.allow_late === false) return { can: false, reason: 'Batas waktu pengiriman telah berakhir.' };
      return { can: true, reason: '' };
    }

    async function assignView_(u, m, cfg, isT, c, sec) {
      const users = await usersMap_();
      const subs = await DB.where('Submissions', { module_id: m.id });
      if (!isT) {
        const s = subs.filter(function (x) { return x.user_id === u.id; })[0];
        const st = assignState_(m, cfg, s);
        return { submission: s ? subOut_(s, users) : null, canSubmit: st.can, reason: st.reason };
      }
      const byUser = mapBy_(subs, 'user_id'), aud = await audience_(m, sec);
      const rows = (await DB.where('Enrolments', { course_id: c.id, role: 'student' }))
        .map(function (e) { return users[e.user_id]; }).filter(function (st) { return st && (aud(st.id) || byUser[st.id]); }).sort(byName_)
        .map(function (st) { return { user: briefUser_(st), sub: byUser[st.id] ? subOut_(byUser[st.id], users) : null }; });
      return {
        rows: rows,
        summary: {
          participants: rows.length,
          submitted: rows.filter(function (r) { return r.sub && r.sub.status === 'submitted'; }).length,
          need: rows.filter(function (r) { return r.sub && r.sub.status === 'submitted' && r.sub.grade === null; }).length
        }
      };
    }

    async function actSubmitAssign_(ctx, p) {
      const u = ctx.user, a = await moduleAccess_(u, p.id), m = a.module;
      if (a.role !== 'student') fail_('Hanya siswa yang dapat mengirim tugas.');
      if (m.type !== 'assign') fail_('Bukan aktivitas tugas.');
      const cfg = json_(m.config, {});
      await DB.lock('sub:' + m.id + ':' + u.id);
      const s = await DB.find('Submissions', { module_id: m.id, user_id: u.id });
      const st = assignState_(m, cfg, s);
      if (!st.can) fail_(st.reason);
      const types = cfg.types || ['text', 'file'], maxFiles = cfg.max_files || 3;
      const text = types.indexOf('text') >= 0 ? limit_(p.text, 45000, 'Teks jawaban') : '';
      let files = s ? json_(s.files, []) : [];
      const keep = Array.isArray(p.keep) ? p.keep : files.map(function (f) { return f.id; });
      const removed = files.filter(function (f) { return keep.indexOf(f.id) < 0; });
      files = files.filter(function (f) { return keep.indexOf(f.id) >= 0; });
      const uploads = Array.isArray(p.files) ? p.files : [];
      if (uploads.length && types.indexOf('file') < 0) fail_('Tugas ini tidak menerima unggahan berkas.');
      if (files.length + uploads.length > maxFiles) fail_('Maksimal ' + maxFiles + ' berkas per kiriman.');
      if (!hasContent_(text) && !files.length && !uploads.length) fail_('Kiriman masih kosong. Tulis jawaban atau unggah berkas.');
      uploads.forEach(function (f) { if (!(f && f.ref)) checkUpload_(f); });
      for (const f of uploads) files.push(f && f.ref ? await takeUpload_(u, f.ref, 'assign') : await saveUpload_(f, 'Tugas'));
      for (const f of removed) await trashFile_(f.id);
      const rec = { text: text, files: JSON.stringify(files), status: 'submitted', submitted_at: now_() };
      const out = s ? await DB.update('Submissions', s.id, rec)
        : await DB.insert('Submissions', Object.assign({ id: uid_('sb'), module_id: m.id, user_id: u.id, grade: '', feedback: '', graded_by: '', graded_at: '' }, rec));
      await markComplete_(m.id, u.id);
      return subOut_(out, null);
    }

    async function actGrade_(ctx, p) {
      const u = ctx.user, a = await moduleAccess_(u, p.module_id, true), m = a.module;
      if (m.type !== 'assign') fail_('Bukan aktivitas tugas.');
      const target = await DB.get('Users', p.user_id);
      if (!target) fail_('Siswa tidak ditemukan.');
      const max = num_(m.max_grade, 100);
      let grade = '';
      if (p.grade !== '' && p.grade !== null && p.grade !== undefined) {
        grade = Number(p.grade);
        if (isNaN(grade) || grade < 0 || grade > max) fail_('Nilai harus antara 0 dan ' + max + '.');
        grade = round2_(grade);
      }
      await DB.lock('sub:' + m.id + ':' + target.id);
      const rec = { grade: grade, feedback: limit_(p.feedback, 20000, 'Umpan balik'), graded_by: u.id, graded_at: now_() };
      const s = await DB.find('Submissions', { module_id: m.id, user_id: target.id });
      const out = s ? await DB.update('Submissions', s.id, rec)
        : await DB.insert('Submissions', Object.assign({ id: uid_('sb'), module_id: m.id, user_id: target.id, text: '', files: '[]', status: '', submitted_at: '' }, rec));
      const users = {}; users[u.id] = u;
      return subOut_(Object.assign({}, out, { grade: str_(out.grade) }), users);
    }

    /* ===========================================================================
     *  AKSI: KUIS
     * ========================================================================= */
    function qOut_(q) {
      return { id: q.id, type: q.type, text: q.text, options: json_(q.options, []), answer: json_(q.answer, null), points: num_(q.points, 1), sort: num_(q.sort) };
    }

    function attOut_(t, users, cfg) {
      const o = {
        id: t.id, user_id: t.user_id, started_at: num_(t.started_at), finished_at: num_(t.finished_at), status: t.status,
        score: num_(t.score), max_score: num_(t.max_score), grade: num_(t.grade), preview: bool_(t.preview),
        time_used: num_(t.time_used), pause_count: num_(t.pause_count), pause_ms: num_(t.pause_ms),
        violations: num_(t.violations), strikes: num_(t.strikes), locked: bool_(t.locked)
      };
      if (users) o.qn = json_(t.layout, []).length;      // jumlah soal (untuk guru: rata-rata detik per soal)
      if (users) o.vlog = json_(t.vlog, []);            // log pelanggaran: hanya untuk guru
      if (cfg && t.status === 'inprogress') {
        o.last_seen = num_(t.last_seen) || num_(t.started_at);
        o.idle_ms = Math.max(0, now_() - o.last_seen);
        o.offline = o.idle_ms > CONFIG.QUIZ_OFFLINE_SEC * 1000;
        if (pauseMode_(cfg)) o.remaining = Math.max(0, attemptRemaining_(cfg, attemptClock_(t, now_()).time_used));
      }
      if (users) { const x = users[t.user_id]; o.user = x ? briefUser_(x) : { name: '(dihapus)' }; }
      return o;
    }

    function quizState_(m, cfg, used, hasInprog, qCount) {
      const now = now_(), open = num_(m.open_date), close = num_(m.due_date);
      if (!qCount) return { can: false, reason: 'Kuis belum memiliki soal.' };
      if (hasInprog && pauseMode_(cfg)) return { can: true, reason: '' };   // percobaan yang terputus tetap bisa dilanjutkan
      if (open && now < open) return { can: false, reason: 'Kuis belum dibuka.' };
      if (close && now > close) return { can: false, reason: 'Kuis sudah ditutup.' };
      if (hasInprog) return { can: true, reason: '' };
      if (cfg.attempts && used >= cfg.attempts) return { can: false, reason: 'Anda sudah menggunakan semua kesempatan mengerjakan.' };
      return { can: true, reason: '' };
    }

    /** Jumlah soal yang tampil per percobaan (0 = semua soal di bank). */
    function quizPick_(cfg, total) {
      const n = Math.floor(num_(cfg.pick));
      return n > 0 && n < total ? n : 0;
    }

    /** Ambil n soal acak dari bank; bila urutan tidak diacak, soal tetap mengikuti urutan bank. */
    function pickQuestions_(qs, n, keepOrder) {
      const ids = shuffle_(qs.map(function (q) { return q.id; })).slice(0, n);
      if (!keepOrder) return ids;
      const chosen = {};
      ids.forEach(function (id) { chosen[id] = 1; });
      return qs.filter(function (q) { return chosen[q.id]; }).map(function (q) { return q.id; });
    }

    async function quizView_(u, m, cfg, isT, c, sec) {
      const qs = await DB.where('Questions', { module_id: m.id });
      const pick = quizPick_(cfg, qs.length), pts = qs.map(function (q) { return num_(q.points, 1); });
      const samePts = pts.every(function (x) { return x === pts[0]; });
      const base = {
        questionCount: qs.length, totalPoints: round2_(pts.reduce(function (s, x) { return s + x; }, 0)),
        pick: pick, shownCount: pick || qs.length, pauseOffline: pauseMode_(cfg), exam: examInfo_(cfg),
        shownPoints: pick ? (samePts && pts.length ? round2_(pts[0] * pick) : null) : round2_(pts.reduce(function (s, x) { return s + x; }, 0))
      };
      if (isT) {
        const atts = await DB.where('Attempts', { module_id: m.id });
        const users = await usersMap_();
        const list = atts.filter(function (t) { return !bool_(t.preview); }).map(function (t) { return attOut_(t, users, cfg); })
          .sort(function (a, b) { return b.started_at - a.started_at; });
        const fin = list.filter(function (x) { return x.status === 'finished'; }), uniq = {};
        fin.forEach(function (x) { uniq[x.user_id] = 1; });
        return Object.assign(base, {
          attempts: list,
          summary: {
            students: await (async function () { const aud = await audience_(m, sec); return (await DB.where('Enrolments', { course_id: c.id, role: 'student' })).filter(function (e) { return aud(e.user_id); }).length; })(),
            attempted: Object.keys(uniq).length, attempts: fin.length,
            average: fin.length ? round2_(fin.reduce(function (s, x) { return s + x.grade; }, 0) / fin.length) : null
          }
        });
      }
      const mine = (await DB.where('Attempts', { module_id: m.id, user_id: u.id })).filter(function (t) { return !bool_(t.preview); })
        .sort(function (a, b) { return num_(a.started_at) - num_(b.started_at); });
      const fin = mine.filter(function (t) { return t.status === 'finished'; });
      const inprog = mine.filter(function (t) { return t.status === 'inprogress'; })[0];
      const st = quizState_(m, cfg, fin.length, !!inprog, qs.length);
      return Object.assign(base, {
        attempts: mine.map(function (t) { return attOut_(t, null, cfg); }), grade: quizGrade_(fin, cfg.grade_method),
        canAttempt: st.can, reason: st.reason, inprogress: inprog ? inprog.id : null,
        resume: inprog && pauseMode_(cfg) ? { remaining: Math.max(0, attemptRemaining_(cfg, attemptClock_(inprog, now_()).time_used)) } : null
      });
    }

    async function actQuestions_(ctx, p) {
      await moduleAccess_(ctx.user, p.module_id, true);
      return (await DB.where('Questions', { module_id: p.module_id })).sort(bySort_).map(qOut_);
    }

    function validateQuestion_(p) {
      const type = p.type;
      if (Q_TYPES.indexOf(type) < 0) fail_('Jenis soal tidak dikenal.');
      const text = limit_(p.text, 20000, 'Teks soal');
      if (!hasContent_(text)) fail_('Teks soal wajib diisi.');
      const points = Math.max(0.5, Math.min(100, num_(p.points, 1)));
      let opts = [], ans;
      if (type === 'mc' || type === 'multi') {
        opts = (Array.isArray(p.options) ? p.options : []).map(function (o) { return str_(o).trim().slice(0, 2000); });
        if (opts.some(function (o) { return !o; })) fail_('Opsi jawaban tidak boleh kosong.');
        if (opts.length < 2) fail_('Minimal 2 opsi jawaban.');
        if (opts.length > 10) fail_('Maksimal 10 opsi jawaban.');
        if (type === 'mc') {
          ans = num_(p.answer, -1);
          if (ans < 0 || ans >= opts.length || ans % 1) fail_('Tentukan satu jawaban benar.');
        } else {
          ans = (Array.isArray(p.answer) ? p.answer : []).map(Number).filter(function (i, k, arr) { return i >= 0 && i < opts.length && arr.indexOf(i) === k; }).sort();
          if (!ans.length) fail_('Tentukan minimal satu jawaban benar.');
        }
      } else if (type === 'tf') {
        ans = p.answer === true || p.answer === 'true';
      } else {
        ans = (Array.isArray(p.answer) ? p.answer : str_(p.answer).split(/\n|\|/)).map(function (s) { return str_(s).trim().slice(0, 300); }).filter(Boolean);
        if (!ans.length) fail_('Isi minimal satu kunci jawaban.');
      }
      return { type: type, text: text, options: JSON.stringify(opts), answer: JSON.stringify(ans), points: points };
    }

    async function actSaveQuestion_(ctx, p) {
      const v = validateQuestion_(p);
      if (p.id) {
        const q = await DB.get('Questions', p.id);
        if (!q) fail_('Soal tidak ditemukan.');
        await moduleAccess_(ctx.user, q.module_id, true);
        return qOut_(await DB.update('Questions', q.id, v));
      }
      const a = await moduleAccess_(ctx.user, p.module_id, true);
      if (a.module.type !== 'quiz') fail_('Bukan kuis.');
      v.id = uid_('q'); v.module_id = a.module.id;
      v.sort = (await DB.where('Questions', { module_id: a.module.id })).reduce(function (mx, q) { return Math.max(mx, num_(q.sort)); }, -1) + 1;
      await DB.insert('Questions', v);
      return qOut_(await DB.get('Questions', v.id));
    }

    async function actImportQuestions_(ctx, p) {
      const a = await moduleAccess_(ctx.user, p.module_id, true);
      if (a.module.type !== 'quiz') fail_('Bukan kuis.');
      const list = (Array.isArray(p.questions) ? p.questions : []).slice(0, 300);
      if (!list.length) fail_('Tidak ada soal untuk diimpor.');
      let sort = (await DB.where('Questions', { module_id: a.module.id })).reduce(function (mx, q) { return Math.max(mx, num_(q.sort)); }, -1);
      const rows = list.map(function (q, i) {
        let v;
        try { v = validateQuestion_(q); } catch (e) { fail_('Soal nomor ' + (i + 1) + ': ' + e.message); }
        v.id = uid_('q') + i; v.module_id = a.module.id; v.sort = ++sort;
        return v;
      });
      await DB.insertMany('Questions', rows);
      return { added: rows.length };
    }

    async function actDeleteQuestion_(ctx, p) {
      const q = await DB.get('Questions', p.id);
      if (!q) fail_('Soal tidak ditemukan.');
      await moduleAccess_(ctx.user, q.module_id, true);
      await DB.remove('Questions', q.id);
      return true;
    }

    async function actMoveQuestion_(ctx, p) {
      const q = await DB.get('Questions', p.id);
      if (!q) fail_('Soal tidak ditemukan.');
      await moduleAccess_(ctx.user, q.module_id, true);
      const list = (await DB.where('Questions', { module_id: q.module_id })).sort(bySort_);
      const i = list.findIndex(function (x) { return x.id === q.id; }), j = i + (num_(p.dir) < 0 ? -1 : 1);
      if (j < 0 || j >= list.length) return false;
      const t = list[i]; list[i] = list[j]; list[j] = t;
      for (let k = 0; k < list.length; k++) if (num_(list[k].sort) !== k) await DB.update('Questions', list[k].id, { sort: k });
      return true;
    }

    /** Nilai 0–1 untuk satu soal. Hanya bentuk jawaban yang sah yang dinilai, sehingga kiriman buatan
     *  (mis. opsi yang diulang-ulang, larik di soal pilihan ganda) tidak bisa menaikkan nilai. */
    function scoreQuestion_(q, a) {
      const ans = json_(q.answer, null);
      if (a === undefined || a === null || a === '') return 0;
      const isIdx = function (x) { return typeof x === 'number' && isFinite(x) && Math.floor(x) === x && x >= 0; };
      let fr = 0;
      switch (q.type) {
        case 'mc': fr = isIdx(a) && a === Number(ans) ? 1 : 0; break;
        case 'tf': {
          const v = a === true || a === 'true' ? true : a === false || a === 'false' ? false : null;
          fr = v !== null && v === (ans === true || ans === 'true') ? 1 : 0;
          break;
        }
        case 'multi': {
          if (!Array.isArray(a)) return 0;
          const n = json_(q.options, []).length, right = (Array.isArray(ans) ? ans : []).map(Number), seen = {};
          if (!right.length) return 0;
          let ok = 0, bad = 0;
          a.forEach(function (i) {
            if (!isIdx(i) || i >= n || seen[i]) return;      // opsi ganda/di luar daftar diabaikan
            seen[i] = 1;
            if (right.indexOf(i) >= 0) ok++; else bad++;
          });
          fr = (ok - bad) / right.length;
          break;
        }
        case 'short': {
          if (typeof a !== 'string' && typeof a !== 'number') return 0;
          const norm = function (s) { return str_(s).trim().toLowerCase().replace(/\s+/g, ' '); };
          const v = norm(a);
          fr = v && (Array.isArray(ans) ? ans : []).some(function (x) { return norm(x) === v; }) ? 1 : 0;
          break;
        }
      }
      return Math.max(0, Math.min(1, fr || 0));
    }

    function cleanAnswers_(a) {
      const o = {};
      if (a && typeof a === 'object') {
        Object.keys(a).slice(0, 500).forEach(function (k) {
          const v = a[k];
          if (Array.isArray(v)) o[k] = v.slice(0, 20).map(Number).filter(function (x, i, arr) { return isFinite(x) && arr.indexOf(x) === i; });
          else if (typeof v === 'boolean' || typeof v === 'number') o[k] = v;
          else if (v !== null && v !== undefined) o[k] = str_(v).slice(0, 1000);
        });
      }
      return o;
    }

    async function finishAttemptInternal_(t, m, qs, answers, extra) {
      if (!bool_(t.preview)) await examUnflag_(t.user_id);
      const qById = mapBy_(qs, 'id');
      let score = 0, max = 0;
      json_(t.layout, []).forEach(function (L) {
        const q = qById[L.q];
        if (!q) return;
        const pts = num_(q.points, 1);
        max += pts;
        score += pts * scoreQuestion_(q, answers[q.id]);
      });
      score = Math.min(score, max);
      const grade = max ? round2_(Math.min(1, score / max) * num_(m.max_grade, 100)) : 0;
      await DB.update('Attempts', t.id, Object.assign({ answers: JSON.stringify(answers), finished_at: now_(), score: round2_(score), max_score: round2_(max), grade: grade, status: 'finished' }, extra || {}));
      if (!bool_(t.preview)) await markComplete_(m.id, t.user_id);
    }

    function attemptDeadline_(att, m, cfg) {
      const started = num_(att.started_at);
      let dl = cfg.time_limit ? started + cfg.time_limit * 60000 : 0;
      const close = num_(m.due_date);
      if (close && !bool_(att.preview) && (!dl || close < dl)) dl = close;
      return dl;
    }

    /* --- Jam kuis yang bisa dijeda ------------------------------------------------
     * Waktu pengerjaan dihitung dari laporan (heartbeat) perangkat siswa ke server.
     * Jeda antar-laporan ≤ QUIZ_OFFLINE_SEC dihitung penuh. Jeda yang lebih lama berarti
     * siswa terputus: hanya QUIZ_HEARTBEAT_SEC yang dihitung, sisanya tidak memotong waktu.
     * Jadi siswa yang internetnya putus 15 menit atau lebih tetap mendapat soal dan
     * sisa waktu yang sama ketika kembali. Setiap jeda dicatat untuk guru. */
    function pauseMode_(cfg) { return num_(cfg.time_limit) > 0 && cfg.pause_offline !== false; }

    function attemptClock_(t, now, awayMs, netLost) {
      const hb = CONFIG.QUIZ_HEARTBEAT_SEC * 1000, gap = CONFIG.QUIZ_OFFLINE_SEC * 1000;
      const last = num_(t.last_seen) || num_(t.started_at), d = Math.max(0, now - last);
      let used = num_(t.time_used), pc = num_(t.pause_count), pm = num_(t.pause_ms);
      if (d <= gap) used += d;
      else if (!netLost && num_(t.left_at) && num_(t.left_at) >= last) used += d;   // keluar dengan sengaja saat masih online → waktu tetap berjalan
      else {
        // terputus: hanya waktu yang pasti dipakai (1 interval laporan + waktu pindah aplikasi saat online) yang dihitung.
        // netLost: siswa kembali ke kuis dalam keadaan internet putus → seluruh jeda dianggap gangguan jaringan.
        const counted = Math.min(d, hb + (netLost ? 0 : Math.min(Math.max(0, num_(awayMs)), 12 * 3600000)));
        used += counted;
        if (d - counted > 1000) { pc += 1; pm += d - counted; }
      }
      return { time_used: used, last_seen: now, pause_count: pc, pause_ms: pm, left_at: '' };
    }

    /* --- Ujian: membedakan "terputus sendirian" dari gangguan bersama ------------------------------
     * Jeda waktu dibuat untuk gangguan listrik/router di lab: semua peserta terputus bersamaan.
     * Tanpa pemeriksaan ini, siswa bisa sengaja memutus Wi-Fi-nya sendiri (waktu dijeda), lalu mengerjakan
     * di luar waktu (mis. memotret soal & mencari jawaban di HP) — nilai tinggi dengan "waktu pengerjaan" singkat.
     * Server mencatat kapan setiap peserta ujian melapor (tabel lms.exam_seen). Saat seorang siswa kembali
     * dari jeda, bagian jeda ketika sebagian besar peserta lain tetap online DIHITUNG sebagai waktu pengerjaan
     * dan, bila ≥ 2 menit, dicatat sebagai pelanggaran. Bagian ketika peserta lain ikut terputus tetap dijeda. */
    const EXAM_SEEN_TTL_MS = 6 * 3600000;   // 6 jam
    async function examSeen_(m, t, now) {
      if (bool_(t.preview)) return;
      try {
        const last = await DB.run('select max(ts) as ts from lms.exam_seen where module_id = $1::text and user_id = $2::text and ts > $3::float8', [m.id, t.user_id, now - 60000]);
        if (last.length && last[0].ts !== null && now - Number(last[0].ts) < 15000) return;     // cukup satu catatan per 15 detik
        await DB.run('insert into lms.exam_seen (module_id, user_id, ts) values ($1::text, $2::text, $3::float8)', [m.id, t.user_id, now]);
        if (Math.random() < 0.02) await DB.run('delete from lms.exam_seen where ts < $1::float8', [now - EXAM_SEEN_TTL_MS]);
      } catch (e) { logErr('examSeen', e && e.message); }
    }
    /** Berapa ms dari jeda [last, now] yang terjadi saat sebagian besar peserta lain tetap online. null = tidak bisa dibandingkan. */
    async function soloOfflineMs_(mid, uid, last, now) {
      try {
        const b0 = Math.floor((last - 120000) / 60000), b1 = Math.floor(now / 60000);
        if (b1 - b0 > 400) return null;
        const lo = Math.max(b0 * 60000, now - EXAM_SEEN_TTL_MS), hi = (b1 + 1) * 60000;
        const rows = await DB.run('select user_id, ts from lms.exam_seen where module_id = $1::text and user_id <> $2::text and ts >= $3::float8 and ts < $4::float8',
          [mid, uid, lo, hi]);
        const ts = {};
        rows.forEach(function (r) { (ts[r.user_id] = ts[r.user_id] || []).push(Number(r.ts)); });
        // pembanding: peserta yang masih melapor sesaat sebelum siswa ini terputus
        const peers = Object.keys(ts).filter(function (u) { return ts[u].some(function (x) { return x >= last - 120000 && x <= last + 20000; }); });
        if (peers.length < 2) return null;
        // laporan dihitung "online" hanya bila peserta itu juga melapor ≤ 75 detik sebelumnya (tersambung terus),
        // jadi laporan pertama sesudah gangguan bersama (semua menyambung kembali hampir bersamaan) tidak dihitung.
        const live = {};
        peers.forEach(function (u) {
          const a = ts[u].slice().sort(function (x, y) { return x - y; });
          live[u] = a.filter(function (x, i) { return i > 0 && x - a[i - 1] <= 75000; });
        });
        // mulai 45 dtk setelah laporan terakhir siswa ini: sebelum itu ia memang belum wajib melapor lagi,
        // dan gangguan bersama bisa saja baru mulai setelah sebagian peserta lain sempat melapor.
        let solo = 0;
        for (let w = last + 45000; w < now; w += 60000) {
          const we = Math.min(now, w + 60000);
          if (we - w < 30000) break;
          const on = peers.filter(function (u) { return live[u].some(function (x) { return x > w && x <= we; }); }).length;
          if (on / peers.length >= 0.5) solo += we - w;
        }
        return Math.min(solo, now - last);
      } catch (e) { logErr('soloOffline', e && e.message); return null; }
    }
    /** Jam percobaan + (untuk ujian) pemeriksaan terputus sendirian. Mengembalikan { clk, ev }. */
    async function clockFor_(t, m, cfg, now, awayMs, netLost) {
      const clk = attemptClock_(t, now, awayMs, netLost), out = { clk: clk, ev: null };
      if (!isExam_(m) || bool_(t.preview)) return out;
      const paused = num_(clk.pause_ms) - num_(t.pause_ms);
      if (paused <= 1000) return out;
      const last = num_(t.last_seen) || num_(t.started_at), gap = Math.max(0, now - last);
      const solo = await soloOfflineMs_(m.id, t.user_id, last, now);
      if (solo === null) {
        out.ev = { t: last, type: 'pause', d: 'Terputus ' + durTxt_(gap) + ' — waktu dijeda (peserta lain terlalu sedikit untuk dibandingkan)' };
        return out;
      }
      const add = Math.min(paused, solo), still = paused - add;
      if (add > 0) {
        clk.time_used = num_(clk.time_used) + add;
        clk.pause_ms = num_(t.pause_ms) + still;
        if (still <= 1000) { clk.pause_count = num_(t.pause_count); clk.pause_ms = num_(t.pause_ms); }
      }
      if (add >= 120000 && add >= 0.6 * gap) out.ev = { t: last, type: 'offline', d: 'Terputus ' + durTxt_(gap) + ' sendirian saat peserta lain tetap online — waktu tetap dihitung', v: 1 };
      else if (still > 1000) out.ev = { t: last, type: 'outage', d: 'Gangguan bersama ' + durTxt_(still) + ' (listrik/jaringan) — waktu dijeda' + (add >= 1000 ? '; ' + durTxt_(add) + ' tetap dihitung' : '') };
      else if (add >= 1000) out.ev = { t: last, type: 'pause', d: 'Terputus ' + durTxt_(gap) + ' saat peserta lain online — waktu tetap dihitung' };
      return out;
    }
    /** Catat entri dari server ke log ujian (patch diubah). Pelanggaran ikut dihitung; 'submit' = harus dikirim otomatis. */
    function examServerEvent_(t, cfg, patch, ev, now, allowAction) {
      if (!ev) return '';
      const log = json_(patch.vlog !== undefined ? patch.vlog : t.vlog, []);
      log.push(ev);
      let res = '';
      if (ev.v) {
        const locked = bool_(patch.locked !== undefined ? patch.locked : t.locked);
        let strikes = num_(patch.strikes !== undefined ? patch.strikes : t.strikes);
        if (!locked) strikes++;
        patch.violations = num_(patch.violations !== undefined ? patch.violations : t.violations) + 1;
        patch.strikes = strikes;
        if (allowAction && !locked && !bool_(t.preview) && strikes >= num_(cfg.exam_max, 3)) {
          if (cfg.exam_action === 'lock') { patch.locked = '1'; log.push({ t: now, type: 'lock' }); }
          else if (cfg.exam_action === 'submit') { log.push({ t: now, type: 'submit', d: 'Dikirim otomatis karena melewati batas pelanggaran' }); res = 'submit'; }
        }
      }
      patch.vlog = JSON.stringify(log.slice(-300));
      return res;
    }

    function attemptRemaining_(cfg, used) { return num_(cfg.time_limit) * 60000 - used; }

    const QUIZ_GRACE_MS = 60000;   // toleransi keterlambatan kiriman setelah waktu habis

    async function actStartAttempt_(ctx, p) {
      const u = ctx.user, a = await moduleAccess_(u, p.id), m = a.module;
      if (m.type !== 'quiz') fail_('Bukan kuis.');
      await DB.lock('att:' + m.id + ':' + u.id);
      const cfg = json_(m.config, {}), isT = a.role === 'teacher';
      const qs = (await DB.where('Questions', { module_id: m.id })).sort(bySort_);
      const mine = await DB.where('Attempts', { module_id: m.id, user_id: u.id });
      let att;
      if (isT) {
        if (!qs.length) fail_('Kuis belum memiliki soal.');
        att = mine.filter(function (t) { return bool_(t.preview) && t.status === 'inprogress'; })[0];
      } else {
        att = mine.filter(function (t) { return !bool_(t.preview) && t.status === 'inprogress'; })[0];
        if (att && !pauseMode_(cfg)) {
          const dl = attemptDeadline_(att, m, cfg);
          if (dl && now_() > dl + 90000) {          // waktu habis → kirim otomatis jawaban terakhir
            await finishAttemptInternal_(att, m, qs, json_(att.answers, {}));
            return { finished: true, attempt_id: att.id };
          }
        }
        if (!att && p.resume_only) return { none: true };   // hanya melanjutkan; jangan memulai percobaan baru
        const used = mine.filter(function (t) { return !bool_(t.preview) && t.status === 'finished'; }).length;
        const st = quizState_(m, cfg, used, !!att, qs.length);
        if (!st.can) fail_(st.reason);
        if (!att && isExam_(m) && cfg.exam_token) {        // token hanya diminta saat memulai, tidak saat melanjutkan
          const tk = str_(p.token).replace(/\s+/g, '').toUpperCase();
          if (!tk) return { need_token: true };
          if (tk !== cfg.exam_token) fail_('Token ujian salah. Tanyakan token kepada guru/pengawas.');
        }
      }
      if (!att) {
        const pick = quizPick_(cfg, qs.length);
        let order = pick ? pickQuestions_(qs, pick, !cfg.shuffle) : qs.map(function (q) { return q.id; });
        if (cfg.shuffle) order = shuffle_(order);
        const qById = mapBy_(qs, 'id');
        const layout = order.map(function (id) {
          const q = qById[id], n = json_(q.options, []).length;
          let o = [];
          for (let k = 0; k < n; k++) o.push(k);
          if (cfg.shuffle_options && (q.type === 'mc' || q.type === 'multi')) o = shuffle_(o);
          return { q: id, o: o, p: 1 };   // p: siswa hanya menerima nomor urut tampilan opsi (lihat clientOpts_)
        });
        const t0 = now_();
        const rec = {
          id: uid_('at'), module_id: m.id, user_id: u.id, started_at: t0, finished_at: '', layout: JSON.stringify(layout),
          answers: '{}', score: '', max_score: '', grade: '', status: 'inprogress', preview: isT ? '1' : '',
          time_used: 0, last_seen: t0, saved_at: '', pause_count: 0, pause_ms: 0, left_at: '',
          violations: 0, strikes: 0, vlog: '[]', locked: '', session: str_(p.session).slice(0, 40)
        };
        await DB.insert('Attempts', rec);
        att = await DB.get('Attempts', rec.id);
      } else {
        if (isExam_(m)) att = await examTakeover_(att, cfg, p.session);   // satu perangkat: sesi terbaru mengambil alih
        if (pauseMode_(cfg)) {
          // melanjutkan percobaan: waktu selama gangguan listrik/jaringan tidak dihitung
          const now = now_(), ck = await clockFor_(att, m, cfg, now), clk = ck.clk;
          const act = examServerEvent_(att, cfg, clk, ck.ev, now, true);
          if (attemptRemaining_(cfg, clk.time_used) <= -QUIZ_GRACE_MS || act === 'submit') {
            await finishAttemptInternal_(att, m, qs, json_(att.answers, {}), clk);
            return { finished: true, attempt_id: att.id };
          }
          att = await DB.update('Attempts', att.id, clk);
          if (isExam_(m)) await examSeen_(m, att, now);
        }
      }
      if (isExam_(m) && !isT) await examFlag_(u.id, m, att.id);
      const qById2 = mapBy_(qs, 'id');
      const questions = json_(att.layout, []).map(function (L) {
        const q = qById2[L.q];
        if (!q) return null;
        return {
          id: q.id, type: q.type, text: q.text, points: num_(q.points, 1),
          options: (q.type === 'mc' || q.type === 'multi') ? clientOpts_(L, json_(q.options, [])) : []
        };
      }).filter(Boolean);
      const info = attemptInfo_(att, m, cfg);
      info.answers = ansToClient_(att, qById2, info.answers);
      return {
        attempt: info,
        quiz: { id: m.id, title: m.title, course_id: m.course_id, course: a.course.fullname, time_limit: cfg.time_limit || 0, exam: examInfo_(cfg) },
        questions: questions
      };
    }

    /** Urutan opsi percobaan, disesuaikan bila guru menghapus/menambah opsi setelah percobaan dimulai. */
    function layoutOpts_(order, opts) {
      const seen = {}, out = [];
      (Array.isArray(order) ? order : []).forEach(function (i) { i = Number(i); if (i >= 0 && i < opts.length && !seen[i]) { seen[i] = 1; out.push({ i: i, t: opts[i] }); } });
      for (let i = 0; i < opts.length; i++) if (!seen[i]) out.push({ i: i, t: opts[i] });
      return out;
    }

    /* Opsi untuk siswa yang sedang mengerjakan. Pada percobaan baru (L.p) siswa hanya menerima nomor urut
     * tampilan (0,1,2,…), bukan nomor opsi asli yang ditulis guru — kalau tidak, urutan asli (mis. guru selalu
     * menulis jawaban benar di opsi pertama sebelum diacak) bisa dibaca dari data halaman. Server yang
     * menerjemahkan kembali ke nomor asli saat menyimpan, jadi kunci & penilaian tetap memakai nomor asli. */
    function clientOpts_(L, opts) {
      const list = layoutOpts_(L.o, opts);
      return L.p ? list.map(function (x, k) { return { i: k, t: x.t }; }) : list;
    }
    function ansMaps_(att, qById) {
      const maps = {};
      json_(att.layout, []).forEach(function (L) {
        const q = qById[L.q];
        if (!q || !L.p || (q.type !== 'mc' && q.type !== 'multi')) return;
        maps[q.id] = layoutOpts_(L.o, json_(q.options, [])).map(function (x) { return x.i; });   // posisi → nomor asli
      });
      return maps;
    }
    /** Jawaban dari siswa (nomor urut tampilan) → nomor asli. Jawaban untuk soal di luar percobaan dibuang. */
    function ansFromClient_(att, qs, answers) {
      const qById = mapBy_(qs, 'id'), maps = ansMaps_(att, qById), inAtt = {}, out = {};
      json_(att.layout, []).forEach(function (L) { inAtt[L.q] = 1; });
      Object.keys(answers || {}).forEach(function (id) {
        if (!inAtt[id] || !qById[id]) return;
        const v = answers[id], mp = maps[id];
        if (!mp) { out[id] = v; return; }
        const conv = function (x) { return typeof x === 'number' && x >= 0 && x < mp.length && Math.floor(x) === x ? mp[x] : null; };
        if (qById[id].type === 'mc') { const c = conv(v); if (c !== null) out[id] = c; }
        else if (Array.isArray(v)) out[id] = v.map(conv).filter(function (x) { return x !== null; });
      });
      return out;
    }
    /** Jawaban tersimpan (nomor asli) → nomor urut tampilan untuk dikirim kembali ke siswa. */
    function ansToClient_(att, qById, answers) {
      const maps = ansMaps_(att, qById), out = {};
      Object.keys(answers || {}).forEach(function (id) {
        const v = answers[id], mp = maps[id];
        if (!mp) { out[id] = v; return; }
        const back = function (x) { const k = mp.indexOf(Number(x)); return k >= 0 ? k : null; };
        if (Array.isArray(v)) out[id] = v.map(back).filter(function (x) { return x !== null; });
        else { const k = back(v); if (k !== null) out[id] = k; }
      });
      return out;
    }

    function attemptInfo_(att, m, cfg) {
      const pm = pauseMode_(cfg), o = {
        id: att.id, started_at: num_(att.started_at), answers: json_(att.answers, {}), saved_at: num_(att.saved_at),
        preview: bool_(att.preview), now: now_(), pause: pm, heartbeat: CONFIG.QUIZ_HEARTBEAT_SEC * 1000,
        pause_count: num_(att.pause_count), pause_ms: num_(att.pause_ms)
      };
      if (pm) o.remaining = Math.max(0, attemptRemaining_(cfg, num_(att.time_used)));
      else o.deadline = attemptDeadline_(att, m, cfg);
      if (isExam_(m)) Object.assign(o, examStatus_(att, cfg));
      return o;
    }

    /** Percobaan milik pengguna ini + kunci baris (percobaan yang sama tidak diubah bersamaan). */
    async function ownAttempt_(u, id) {
      let t = await DB.get('Attempts', id);
      if (!t || t.user_id !== u.id) fail_('Percobaan tidak ditemukan.');
      await DB.lock('att:' + t.module_id + ':' + t.user_id);
      DB.forget('Attempts');
      t = await DB.get('Attempts', id);
      if (!t) fail_('Percobaan tidak ditemukan.');
      return t;
    }
    async function lockedAttempt_(id) {
      let t = await DB.get('Attempts', id);
      if (!t) fail_('Percobaan tidak ditemukan.');
      await DB.lock('att:' + t.module_id + ':' + t.user_id);
      DB.forget('Attempts');
      t = await DB.get('Attempts', id);
      if (!t) fail_('Percobaan tidak ditemukan.');
      return t;
    }

    /** Simpan jawaban sementara. Untuk kuis berwaktu, sekaligus menjadi laporan "masih terhubung". */
    async function actSaveAttempt_(ctx, p) {
      const t = await ownAttempt_(ctx.user, p.id);
      if (t.status !== 'inprogress') return { finished: true, attempt_id: t.id };
      const m = await DB.get('Modules', t.module_id), cfg = json_(m.config, {}), now = now_();
      const patch = {}, exam = isExam_(m);
      if (exam && examKicked_(t, cfg, p.session)) return { kicked: true };
      if (exam && bool_(t.locked)) p.answers = undefined;     // ujian terkunci: jawaban tidak bisa diubah
      if (exam && !bool_(t.preview)) await examFlag_(t.user_id, m, t.id);
      let qs = null;
      const getQs = async function () { return qs || (qs = await DB.where('Questions', { module_id: m.id })); };
      if (p.answers !== undefined && p.answers !== null) {
        const ans = JSON.stringify(ansFromClient_(t, await getQs(), cleanAnswers_(p.answers)));
        if (ans.length > 45000) fail_('Jawaban terlalu panjang.');
        patch.answers = ans; patch.saved_at = now;
      }
      if (!pauseMode_(cfg)) {
        const rec = patch.answers ? await DB.update('Attempts', t.id, patch) : t;
        return exam ? Object.assign({ saved: now }, examStatus_(rec, cfg)) : { saved: now };
      }
      const ck = await clockFor_(t, m, cfg, now, p.away, !!p.net_lost), clk = ck.clk, left = attemptRemaining_(cfg, clk.time_used);
      const act = examServerEvent_(t, cfg, patch, ck.ev, now, true);
      if (left <= -QUIZ_GRACE_MS) {               // waktu sudah habis → nilai dengan jawaban tersimpan sebelumnya
        await finishAttemptInternal_(t, m, await getQs(), json_(t.answers, {}), Object.assign(clk, pick_(patch, ['vlog', 'violations', 'strikes', 'locked'])));
        await examSeen_(m, t, now);
        return { finished: true, attempt_id: t.id };
      }
      if (act === 'submit') {
        await finishAttemptInternal_(t, m, await getQs(), json_(patch.answers || t.answers, {}), Object.assign(clk, pick_(patch, ['vlog', 'violations', 'strikes'])));
        return { finished: true, attempt_id: t.id, auto: true };
      }
      const rec = await DB.update('Attempts', t.id, Object.assign(patch, clk));
      if (exam) await examSeen_(m, t, now);
      const out = { saved: now, remaining: Math.max(0, left), now: now };
      if (exam) Object.assign(out, examStatus_(rec, cfg));
      return out;
    }

    async function actFinishAttempt_(ctx, p) {
      const t = await ownAttempt_(ctx.user, p.id);
      if (t.status !== 'inprogress') return { id: t.id, already: true };
      const m = await DB.get('Modules', t.module_id), cfg = json_(m.config, {});
      if (isExam_(m)) {
        if (examKicked_(t, cfg, p.session)) fail_('Ujian ini sedang dibuka di perangkat/tab lain. Lanjutkan di sana.');
        if (bool_(t.locked) && !p.auto) fail_('Ujian dikunci karena pelanggaran. Minta guru/pengawas membuka kunci.');
      }
      const qs = await DB.where('Questions', { module_id: m.id });
      let answers = p.answers ? ansFromClient_(t, qs, cleanAnswers_(p.answers)) : json_(t.answers, {}), extra = null;
      if (isExam_(m) && bool_(t.locked)) answers = json_(t.answers, {});        // terkunci & waktu habis: pakai jawaban tersimpan
      if (pauseMode_(cfg)) {
        const now = now_(), ck = await clockFor_(t, m, cfg, now);
        extra = ck.clk;
        examServerEvent_(t, cfg, extra, ck.ev, now, false);     // dicatat; ujian tetap dikirim
        if (attemptRemaining_(cfg, extra.time_used) <= -QUIZ_GRACE_MS) answers = json_(t.answers, {});   // kiriman terlambat tidak diterima
        extra.time_used = Math.min(extra.time_used, num_(cfg.time_limit) * 60000);
      }
      await finishAttemptInternal_(t, m, qs, answers, extra);
      return { id: t.id };
    }

    /** Siswa meninggalkan kuis dengan sengaja (menutup halaman/keluar) saat masih online: waktu tetap berjalan. */
    async function actLeaveAttempt_(ctx, p) {
      const t = await ownAttempt_(ctx.user, p.id);
      if (t.status !== 'inprogress') return { finished: true };
      const m = await DB.get('Modules', t.module_id), cfg = json_(m.config, {}), now = now_(), patch = {};
      if (isExam_(m) && examKicked_(t, cfg, p.session)) return { kicked: true };
      if (isExam_(m) && bool_(t.locked)) p.answers = undefined;
      if (p.answers !== undefined && p.answers !== null) {
        const qs = await DB.where('Questions', { module_id: m.id });
        const ans = JSON.stringify(ansFromClient_(t, qs, cleanAnswers_(p.answers)));
        if (ans.length <= 45000) { patch.answers = ans; patch.saved_at = now; }
      }
      if (pauseMode_(cfg)) {
        const ck = await clockFor_(t, m, cfg, now, p.away);
        examServerEvent_(t, cfg, patch, ck.ev, now, false);
        Object.assign(patch, ck.clk, { left_at: now });
        if (isExam_(m)) await examSeen_(m, t, now);
      }
      if (Object.keys(patch).length) await DB.update('Attempts', t.id, patch);
      return { ok: true };
    }

    /* ===========================================================================
     *  MODE UJIAN (ANTI-CURANG)
     *  Perangkat siswa mendeteksi pelanggaran (keluar aplikasi/tab, pindah jendela, keluar layar penuh,
     *  layar terbagi, salin/tempel, pintasan DevTools/cetak/tangkapan layar) lalu melaporkannya ke sini.
     *  Server mencatat log, menghitung pelanggaran, dan mengunci/mengirim ujian sesuai pengaturan guru.
     * ========================================================================= */
    const EXAM_EVENTS = {
      hidden: 'Keluar dari halaman ujian (pindah aplikasi/tab, layar dikunci)',
      blur: 'Berpindah ke jendela atau aplikasi lain',
      fullscreen: 'Keluar dari mode layar penuh',
      split: 'Layar dibagi / jendela mengambang',
      copy: 'Mencoba menyalin atau memotong teks',
      paste: 'Mencoba menempel teks',
      devtools: 'Mencoba membuka alat pengembang (DevTools)',
      screenshot: 'Menekan tombol tangkapan layar',
      print: 'Mencoba mencetak halaman',
      leave: 'Mencoba membuka halaman lain di LMS',
      tab2: 'Ujian dibuka di dua tab sekaligus',
      device: 'Ujian dibuka di perangkat lain saat masih aktif'
    };

    function isExam_(m) { return !!(m && m.type === 'quiz' && json_(m.config, {}).exam); }
    function examInfo_(cfg) {
      if (!cfg.exam) return null;
      return {
        on: true, token: !!cfg.exam_token, max: num_(cfg.exam_max, 3), action: cfg.exam_action || 'lock',
        fullscreen: cfg.exam_fullscreen !== false, copy: cfg.exam_copy !== false, watermark: cfg.exam_watermark !== false,
        single: cfg.exam_single !== false, lockpages: cfg.exam_lockpages !== false, gradeOnly: !!cfg.grade_only
      };
    }
    function examStatus_(t, cfg) {
      return { violations: num_(t.violations), strikes: num_(t.strikes), locked: bool_(t.locked), max: num_(cfg.exam_max, 3), action: cfg.exam_action || 'lock' };
    }
    function examLog_(t, entries) {
      const log = json_(t.vlog, []);
      entries.forEach(function (e) { log.push(e); });
      return JSON.stringify(log.slice(-300));
    }
    /** Satu perangkat: sesi lama "ditendang" bila ujian dibuka di tempat lain. */
    function examKicked_(t, cfg, session) {
      return cfg.exam_single !== false && !!session && !!t.session && str_(session) !== str_(t.session);
    }
    async function examTakeover_(t, cfg, session) {
      session = str_(session).slice(0, 40);
      if (!session || session === str_(t.session)) return t;
      const patch = { session: session }, now = now_();
      const lastSeen = num_(t.last_seen) || num_(t.started_at);
      if (t.session && cfg.exam_single !== false && now - lastSeen < CONFIG.QUIZ_OFFLINE_SEC * 1000 && !num_(t.left_at) && !bool_(t.preview)) {
        // perangkat lama masih aktif → pelanggaran
        patch.vlog = examLog_(t, [{ t: now, type: 'device', v: 1 }]);
        patch.violations = num_(t.violations) + 1;
        patch.strikes = num_(t.strikes) + 1;
        if (cfg.exam_action === 'lock' && patch.strikes >= num_(cfg.exam_max, 3)) { patch.locked = '1'; patch.vlog = examLog_({ vlog: patch.vlog }, [{ t: now, type: 'lock' }]); }
      } else if (t.session) {
        patch.vlog = examLog_(t, [{ t: now, type: 'resume' }]);
      }
      return DB.update('Attempts', t.id, patch);
    }
    /** Penanda "sedang ujian" untuk mengunci halaman lain LMS selama ujian. */
    async function examFlag_(uid, m, aid) {
      const cfg = json_(m.config, {});
      if (cfg.exam_lockpages === false) return;
      try { await DB.kvPut('exam_' + uid, m.id + '|' + aid + '|' + str_(m.title).replace(/\|/g, ' ').slice(0, 80), 21600); } catch (e) { logErr('examFlag', e && e.message); }
    }
    async function examUnflag_(uid) { await DB.kvDel('exam_' + uid); }
    const EXAM_ALLOWED = ['boot', 'ping', 'settings', 'logout', 'refresh', 'startAttempt', 'saveAttempt', 'finishAttempt', 'leaveAttempt', 'examEvent', 'notifications', 'changePassword'];
    async function examPageLock_(u, action, p) {
      if (u.role !== 'student' || EXAM_ALLOWED.indexOf(action) >= 0) return;
      const v = await R.root.kvGet('exam_' + u.id);
      if (!v) return;
      const parts = v.split('|'), mid = parts[0], aid = parts[1], title = parts.slice(2).join('|');
      if (action === 'module' && p.id === mid) return;
      const t = await R.root.get('Attempts', aid);
      if (!t || t.status !== 'inprogress') { await R.root.kvDel('exam_' + u.id); return; }     // ujian sudah selesai/dihapus
      fail_('EXAM:' + mid + ': Anda sedang mengikuti ujian “' + title + '”. Halaman lain LMS dikunci sampai ujian selesai.');
    }

    /** Laporan pelanggaran dari perangkat siswa (bisa beberapa sekaligus, mis. setelah offline). */
    async function actExamEvent_(ctx, p) {
      const t = await ownAttempt_(ctx.user, p.id);
      if (t.status !== 'inprogress') return { finished: true, attempt_id: t.id };
      const m = await DB.get('Modules', t.module_id), cfg = json_(m.config, {});
      if (!isExam_(m)) return { ok: true };
      if (examKicked_(t, cfg, p.session)) return { kicked: true };
      const now = now_(), preview = bool_(t.preview), log = json_(t.vlog, []);
      let viol = num_(t.violations), strikes = num_(t.strikes), locked = bool_(t.locked), added = 0;
      (Array.isArray(p.events) ? p.events : []).slice(0, 30).forEach(function (e) {
        const type = str_(e && e.type);
        if (!EXAM_EVENTS[type]) return;
        const at = Math.min(now, Math.max(num_(t.started_at), num_(e.t) || now));
        const last = log[log.length - 1];
        if (last && last.type === type && Math.abs(at - num_(last.t)) < 2000) return;   // dobel
        log.push({ t: at, type: type, d: str_(e.d).slice(0, 120) || undefined, v: 1 });
        viol++; added++;
        if (!locked) strikes++;
      });
      const patch = {};
      if (added) {
        patch.violations = viol; patch.strikes = strikes;
        if (!preview && !locked && strikes >= num_(cfg.exam_max, 3)) {
          if (cfg.exam_action === 'lock') { locked = true; patch.locked = '1'; log.push({ t: now, type: 'lock' }); }
          else if (cfg.exam_action === 'submit') {
            log.push({ t: now, type: 'submit', d: 'Dikirim otomatis karena melewati batas pelanggaran' });
            patch.vlog = JSON.stringify(log.slice(-300));
            const qs = await DB.where('Questions', { module_id: m.id });
            const extra = {};
            if (pauseMode_(cfg)) { const ck = await clockFor_(t, m, cfg, now); Object.assign(extra, ck.clk); examServerEvent_(t, cfg, patch, ck.ev, now, false); }
            await finishAttemptInternal_(t, m, qs, json_(t.answers, {}), Object.assign(extra, patch));
            return { finished: true, attempt_id: t.id, auto: true, violations: viol, strikes: strikes, max: num_(cfg.exam_max, 3) };
          }
        }
        patch.vlog = JSON.stringify(log.slice(-300));
      }
      if (pauseMode_(cfg)) {
        const ck = await clockFor_(t, m, cfg, now);
        if (examServerEvent_(t, cfg, patch, ck.ev, now, true) === 'submit') {
          const qs = await DB.where('Questions', { module_id: m.id });
          await finishAttemptInternal_(t, m, qs, json_(t.answers, {}), Object.assign(ck.clk, patch));
          return { finished: true, attempt_id: t.id, auto: true, violations: num_(patch.violations), strikes: num_(patch.strikes), max: num_(cfg.exam_max, 3) };
        }
        Object.assign(patch, ck.clk);
        await examSeen_(m, t, now);
      }
      const rec = Object.keys(patch).length ? await DB.update('Attempts', t.id, patch) : t;
      return Object.assign({ ok: true, preview: preview }, examStatus_(rec, cfg));
    }

    /** Guru membuka kunci ujian siswa; hitungan menuju kunci berikutnya dimulai dari nol. */
    async function actUnlockAttempt_(ctx, p) {
      const t = await lockedAttempt_(p.id);
      await moduleAccess_(ctx.user, t.module_id, true);
      if (t.status !== 'inprogress') fail_('Percobaan sudah selesai.');
      await DB.update('Attempts', t.id, { locked: '', strikes: 0, vlog: examLog_(t, [{ t: now_(), type: 'unlock', d: ctx.user.name }]) });
      return { ok: true };
    }

    /** Guru mengakhiri percobaan siswa yang masih terbuka (mis. siswa tidak kembali setelah terputus). */
    async function actEndAttempt_(ctx, p) {
      const t = await lockedAttempt_(p.id);
      const m = (await moduleAccess_(ctx.user, t.module_id, true)).module;
      if (t.status !== 'inprogress') return { id: t.id, already: true };
      const qs = await DB.where('Questions', { module_id: m.id });
      await finishAttemptInternal_(t, m, qs, json_(t.answers, {}));
      return { id: t.id };
    }

    async function actReview_(ctx, p) {
      const u = ctx.user, t = await DB.get('Attempts', p.id);
      if (!t) fail_('Percobaan tidak ditemukan.');
      const a = await moduleAccess_(u, t.module_id), m = a.module, isT = a.role === 'teacher';
      if (!isT && t.user_id !== u.id) fail_('Anda tidak berhak melihat percobaan ini.');
      if (t.status !== 'finished') fail_('Percobaan belum selesai.');
      // "Tampilkan kunci jawaban" dimatikan → siswa hanya menerima nilai akhir dan jawabannya sendiri.
      // Tanda benar/salah & poin per soal juga tidak dikirim, karena dari situ kunci jawaban bisa ditebak
      // (mis. soal Benar/Salah, atau dibandingkan antar-percobaan).
      const cfg = json_(m.config, {}), gradeOnly = !!cfg.grade_only, studentSees = cfg.review !== false && !gradeOnly, showAns = isT || studentSees;
      const owner = await DB.get('Users', t.user_id);
      const head = {
        attempt: attOut_(t, isT ? {} : null), user: owner ? briefUser_(owner) : null, role: a.role,
        quiz: { id: m.id, title: m.title, course_id: m.course_id, max_grade: num_(m.max_grade, 100), exam: isExam_(m) },
        showAnswers: showAns, studentSees: studentSees, gradeOnly: gradeOnly
      };
      // "Siswa hanya melihat nilai": soal, jawaban siswa, dan kunci tidak dikirim sama sekali ke siswa.
      if (gradeOnly && !isT) return Object.assign(head, { items: [] });
      const qById = mapBy_(await DB.where('Questions', { module_id: m.id }), 'id');
      const answers = json_(t.answers, {});
      const items = json_(t.layout, []).map(function (L) {
        const q = qById[L.q];
        if (!q) return null;
        const opts = json_(q.options, []), pts = num_(q.points, 1);
        const o = {
          id: q.id, type: q.type, text: q.text, points: pts,
          response: answers[q.id] === undefined ? null : answers[q.id],
          options: (q.type === 'mc' || q.type === 'multi') ? layoutOpts_(L.o, opts) : []
        };
        if (showAns) {
          const fr = scoreQuestion_(q, answers[q.id]);
          o.score = round2_(fr * pts); o.fraction = fr; o.correct = json_(q.answer, null);
        }
        return o;
      }).filter(Boolean);
      return Object.assign(head, { items: items });
    }

    async function actDeleteAttempt_(ctx, p) {
      const t = await lockedAttempt_(p.id);
      await moduleAccess_(ctx.user, t.module_id, true);
      if (t.status === 'inprogress' && !bool_(t.preview)) await examUnflag_(t.user_id);
      await DB.remove('Attempts', t.id);
      return true;
    }


    /* ===========================================================================
     *  AKSI: FORUM
     * ========================================================================= */
    async function forumView_(u, m, cfg, isT) {
      const users = await usersMap_();
      const posts = await DB.where('Posts', { module_id: m.id });
      const byDisc = {};
      posts.forEach(function (x) { (byDisc[x.discussion_id] = byDisc[x.discussion_id] || []).push(x); });
      const discussions = posts.filter(function (x) { return !x.parent_id; }).map(function (r) {
        const list = byDisc[r.id] || [r];
        const last = list.reduce(function (mx, x) { return num_(x.created_at) > num_(mx.created_at) ? x : mx; }, r);
        const au = users[r.user_id], lu = users[last.user_id];
        return {
          id: r.id, subject: r.subject, excerpt: plain_(r.message).slice(0, 180), author: au ? briefUser_(au) : { name: '(dihapus)' },
          created_at: num_(r.created_at), replies: list.length - 1, last_at: num_(last.created_at), last_by: lu ? lu.name : ''
        };
      }).sort(function (a, b) { return b.last_at - a.last_at; });
      return { discussions: discussions, canStart: isT || !cfg.teacher_only };
    }

    async function actDiscussion_(ctx, p) {
      const u = ctx.user, root = await DB.get('Posts', p.id);
      if (!root || root.parent_id) fail_('Diskusi tidak ditemukan.');
      const a = await moduleAccess_(u, root.module_id), users = await usersMap_();
      const raw = await DB.where('Posts', { discussion_id: root.id });
      const posts = raw
        .sort(function (x, y) { return num_(x.created_at) - num_(y.created_at); })
        .map(function (x) {
          const au = users[x.user_id];
          return {
            id: x.id, parent_id: x.parent_id, subject: x.subject, message: x.message, created_at: num_(x.created_at),
            author: au ? briefUser_(au) : { name: '(dihapus)' }, mine: x.user_id === u.id,
            canDelete: a.role === 'teacher' || (x.user_id === u.id && !othersReplied_(raw, x, u.id))
          };
        });
      return {
        module: { id: a.module.id, title: a.module.title }, course: { id: a.course.id, fullname: a.course.fullname },
        discussion: { id: root.id, subject: root.subject }, posts: posts, role: a.role
      };
    }

    /** Apakah pesan x (beserta turunannya) sudah dibalas oleh pengguna lain? */
    function postTree_(all, x) {
      const del = {};
      del[x.id] = 1;
      if (!x.parent_id) { all.forEach(function (r) { del[r.id] = 1; }); return del; }
      let grew = true;
      while (grew) {
        grew = false;
        all.forEach(function (r) { if (!del[r.id] && del[r.parent_id]) { del[r.id] = 1; grew = true; } });
      }
      return del;
    }
    function othersReplied_(all, x, uid) {
      const t = postTree_(all, x);
      return all.some(function (r) { return t[r.id] && r.id !== x.id && r.user_id !== uid; });
    }

    async function actForumPost_(ctx, p) {
      const u = ctx.user;
      let root = null, modId = p.module_id;
      if (p.discussion_id) {
        root = await DB.get('Posts', p.discussion_id);
        if (!root) fail_('Diskusi tidak ditemukan.');
        modId = root.module_id;
      }
      const a = await moduleAccess_(u, modId), m = a.module;
      if (m.type !== 'forum') fail_('Bukan forum.');
      const cfg = json_(m.config, {});
      const message = limit_(p.message, 30000, 'Pesan');
      if (!hasContent_(message)) fail_('Pesan tidak boleh kosong.');
      const id = uid_('p');
      if (!root) {
        if (cfg.teacher_only && a.role !== 'teacher') fail_('Hanya guru yang dapat memulai diskusi di forum ini.');
        const subject = str_(p.subject).trim().slice(0, 200);
        if (!subject) fail_('Judul diskusi wajib diisi.');
        await DB.insert('Posts', { id: id, module_id: m.id, discussion_id: id, parent_id: '', user_id: u.id, subject: subject, message: message, created_at: now_() });
      } else {
        const parent = p.parent_id ? await DB.get('Posts', p.parent_id) : root;
        if (!parent || parent.discussion_id !== root.id) fail_('Pesan yang dibalas tidak ditemukan.');
        await DB.insert('Posts', { id: id, module_id: m.id, discussion_id: root.id, parent_id: parent.id, user_id: u.id, subject: 'Re: ' + root.subject, message: message, created_at: now_() });
      }
      if (a.role === 'student') await markComplete_(m.id, u.id);
      return { id: id, discussion_id: root ? root.id : id };
    }

    async function actDeletePost_(ctx, p) {
      const u = ctx.user, x = await DB.get('Posts', p.id);
      if (!x) fail_('Pesan tidak ditemukan.');
      const a = await moduleAccess_(u, x.module_id);
      if (x.user_id !== u.id && a.role !== 'teacher') fail_('Anda tidak berhak menghapus pesan ini.');
      const disc = await DB.where('Posts', { discussion_id: x.discussion_id });
      if (a.role !== 'teacher' && othersReplied_(disc, x, u.id)) fail_('Pesan yang sudah dibalas orang lain tidak dapat dihapus. Minta guru bila perlu dihapus.');
      if (!x.parent_id) {
        await DB.removeWhere('Posts', { discussion_id: x.id });
        return { discussionDeleted: true };
      }
      const del = postTree_(disc, x);
      await DB.removeWhere('Posts', { id: Object.keys(del) });
      return { discussionDeleted: false };
    }

    /* ===========================================================================
     *  AKSI: PESERTA
     * ========================================================================= */
    async function actParticipants_(ctx, p) {
      const a = await requireCourse_(ctx.user, p.course_id), isT = a.role === 'teacher', users = await usersMap_();
      const list = (await DB.where('Enrolments', { course_id: p.course_id })).map(function (e) {
        const x = users[e.user_id];
        if (!x) return null;
        const o = { id: x.id, name: x.name, color: x.color, role: e.role, kelas: x.kelas, enrolled_at: num_(e.created_at) };
        if (isT) { o.username = x.username; o.email = x.email; o.nisn = x.nisn; o.last_login = num_(x.last_login); }
        return o;
      }).filter(Boolean).sort(function (a, b) { return a.role === b.role ? a.name.localeCompare(b.name) : (a.role === 'teacher' ? -1 : 1); });
      return { participants: list, canManage: isT };
    }

    async function actEnrolCandidates_(ctx, p) {
      await requireCourse_(ctx.user, p.course_id, true);
      const enrolled = {};
      (await DB.where('Enrolments', { course_id: p.course_id })).forEach(function (e) { enrolled[e.user_id] = 1; });
      const all = (await DB.all('Users')).filter(function (x) { return x.status !== 'suspended' && x.role !== 'admin'; });
      const kelas = {};
      all.forEach(function (x) { if (x.role === 'student' && x.kelas) kelas[x.kelas] = (kelas[x.kelas] || 0) + (enrolled[x.id] ? 0 : 1); });
      return {
        users: all.filter(function (x) { return !enrolled[x.id]; })
          .map(function (x) { return { id: x.id, name: x.name, username: x.username, kelas: x.kelas, role: x.role, color: x.color }; }).sort(byName_),
        kelas: Object.keys(kelas).sort().map(function (k) { return { name: k, available: kelas[k] }; })
      };
    }

    async function actEnrolUsers_(ctx, p) {
      await requireCourse_(ctx.user, p.course_id, true);
      const role = p.role === 'teacher' ? 'teacher' : 'student', enrolled = {}, allUsers = await DB.all('Users'), valid = mapBy_(allUsers, 'id');
      (await DB.where('Enrolments', { course_id: p.course_id })).forEach(function (e) { enrolled[e.user_id] = 1; });
      let ids = (Array.isArray(p.user_ids) ? p.user_ids : []).filter(function (id) { return valid[id]; });
      if (p.kelas) ids = ids.concat(allUsers.filter(function (x) { return x.role === 'student' && x.status !== 'suspended' && x.kelas === p.kelas; }).map(function (x) { return x.id; }));
      const rows = [];
      ids.forEach(function (id, k) {
        if (enrolled[id]) return;
        enrolled[id] = 1;
        rows.push({ id: uid_('e') + k, course_id: p.course_id, user_id: id, role: role, created_at: now_() });
      });
      await DB.insertMany('Enrolments', rows, { ignoreDup: true });
      return { added: rows.length };
    }

    async function actUnenrol_(ctx, p) {
      await requireCourse_(ctx.user, p.course_id, true);
      if (p.user_id === ctx.user.id) fail_('Anda tidak dapat mengeluarkan diri sendiri.');
      await DB.removeWhere('Enrolments', { course_id: str_(p.course_id), user_id: str_(p.user_id) });
      return true;
    }

    async function actSetEnrolRole_(ctx, p) {
      await requireCourse_(ctx.user, p.course_id, true);
      if (p.user_id === ctx.user.id) fail_('Anda tidak dapat mengubah peran diri sendiri.');
      const e = await DB.find('Enrolments', { course_id: str_(p.course_id), user_id: str_(p.user_id) });
      if (!e) fail_('Peserta tidak ditemukan.');
      await DB.update('Enrolments', e.id, { role: p.role === 'teacher' ? 'teacher' : 'student' });
      return true;
    }

    /* ===========================================================================
     *  AKSI: NILAI
     * ========================================================================= */
    async function gradeItems_(courseId, includeHidden, uid) {
      const secs = (await DB.where('Sections', { course_id: courseId })).sort(bySort_), order = {}, vis = {};
      secs.forEach(function (s, i) { order[s.id] = i; vis[s.id] = secVisible_(s, uid); });
      return (await DB.where('Modules', { course_id: courseId, type: GRADABLE }, function (m) {
        return order[m.section_id] !== undefined && (includeHidden || visibleForStudent_(m, vis, uid));
      }, { light: true })).sort(function (a, b) { return (order[a.section_id] - order[b.section_id]) || (num_(a.sort) - num_(b.sort)); });
    }

    async function gradeMatrix_(items, userIds) {
      const itemIds = items.map(function (m) { return m.id; }), uset = {}, g = {}, cfg = {};
      userIds.forEach(function (id) { uset[id] = 1; g[id] = {}; });
      items.forEach(function (m) { cfg[m.id] = json_(m.config, {}); });
      const one = userIds.length === 1 ? { user_id: userIds[0] } : {};
      (await DB.where('Submissions', Object.assign({ module_id: itemIds }, one))).forEach(function (s) {
        if (uset[s.user_id] && s.grade !== '') g[s.user_id][s.module_id] = num_(s.grade);
      });
      const atts = {};
      (await DB.where('Attempts', Object.assign({ module_id: itemIds, status: 'finished' }, one))).forEach(function (t) {
        if (uset[t.user_id] && !bool_(t.preview)) {
          const k = t.user_id + '|' + t.module_id;
          (atts[k] = atts[k] || []).push(t);
        }
      });
      Object.keys(atts).forEach(function (k) {
        const i = k.indexOf('|'), uid = k.slice(0, i), mid = k.slice(i + 1);
        g[uid][mid] = quizGrade_(atts[k], cfg[mid].grade_method);
      });
      return g;
    }

    function courseTotal_(items, row) {
      let got = 0, max = 0, graded = 0;
      items.forEach(function (m) {
        const v = row[m.id];
        if (v !== undefined && v !== null) { got += v; max += num_(m.max_grade, 100); graded++; }
      });
      return { got: round2_(got), max: max, pct: max ? round2_(got / max * 100) : null, graded: graded, items: items.length };
    }

    async function actGradebook_(ctx, p) {
      const a = await requireCourse_(ctx.user, p.course_id, true), users = await usersMap_();
      const items = await gradeItems_(p.course_id, true);
      const students = (await DB.where('Enrolments', { course_id: p.course_id, role: 'student' }))
        .map(function (e) { return users[e.user_id]; }).filter(Boolean).sort(byName_);
      const g = await gradeMatrix_(items, students.map(function (s) { return s.id; })), totals = {};
      students.forEach(function (s) { totals[s.id] = courseTotal_(items, g[s.id]); });
      const secById = mapBy_(await DB.where('Sections', { course_id: p.course_id }), 'id');
      return {
        course: { id: a.course.id, fullname: a.course.fullname, shortname: a.course.shortname },
        items: items.map(function (m) {
          const o = { id: m.id, title: m.title, type: m.type, exam: isExam_(m), max_grade: num_(m.max_grade, 100), visible: bool_(m.visible) };
          const sec = secById[m.section_id];
          if (access_(m.access) || (sec && access_(sec.access))) {   // siswa yang tidak dituju aktivitas ini
            o.na = students.filter(function (s) { return !(accessOk_(m.access, s.id) && (!sec || accessOk_(sec.access, s.id))); }).map(function (s) { return s.id; });
          }
          return o;
        }),
        students: students.map(function (s) { return { id: s.id, name: s.name, username: s.username, kelas: s.kelas, nisn: s.nisn, color: s.color }; }),
        grades: g, totals: totals
      };
    }

    async function actMyGrades_(ctx, p) {
      const u = ctx.user, roles = await userCourseRoles_(u);
      const fb = {};
      (await DB.where('Submissions', { user_id: u.id })).forEach(function (s) { fb[s.module_id] = { feedback: s.feedback, graded_at: num_(s.graded_at) }; });
      const courses = (await DB.all('Courses')).filter(function (c) {
        return roles[c.id] === 'student' && bool_(c.visible) && (!p.course_id || c.id === p.course_id);
      });
      const out = [];
      for (const c of courses) {
        const items = await gradeItems_(c.id, false, u.id), row = (await gradeMatrix_(items, [u.id]))[u.id];
        out.push({
          course: { id: c.id, fullname: c.fullname, shortname: c.shortname, cover: num_(c.cover) },
          items: items.map(function (m) {
            const v = row[m.id];
            return {
              id: m.id, title: m.title, type: m.type, exam: isExam_(m), max_grade: num_(m.max_grade, 100), grade: v === undefined ? null : v,
              feedback: fb[m.id] ? fb[m.id].feedback : '', graded_at: fb[m.id] ? fb[m.id].graded_at : 0
            };
          }),
          total: courseTotal_(items, row)
        });
      }
      return out.sort(function (a, b) { return a.course.fullname.localeCompare(b.course.fullname); });
    }

    /* ===========================================================================
     *  AKSI: KALENDER, NOTIFIKASI, PENGUMUMAN, PENCARIAN
     * ========================================================================= */
    async function actCalendar_(ctx) {
      const u = ctx.user, roles = await userCourseRoles_(u), cids = Object.keys(roles), secVis = await sectionVis_(cids, u.id), compl = await completionSet_(u.id);
      const courses = mapBy_((await DB.all('Courses')).filter(function (c) { return roles[c.id] && (roles[c.id] === 'teacher' || bool_(c.visible)); }), 'id');
      const ev = [];
      (await DB.where('Modules', { course_id: cids, type: GRADABLE }, null, { light: true })).forEach(function (m) {
        const c = courses[m.course_id];
        if (!c || GRADABLE.indexOf(m.type) < 0) return;
        if (roles[m.course_id] === 'student' && !visibleForStudent_(m, secVis, u.id)) return;
        const due = num_(m.due_date), open = num_(m.open_date);
        const base = { module_id: m.id, type: m.type, exam: isExam_(m), title: m.title, course: c.fullname, course_id: c.id, done: !!compl[m.id], role: roles[m.course_id] };
        if (due) ev.push(Object.assign({ id: m.id + '-d', time: due, kind: 'due' }, base));
        if (open) ev.push(Object.assign({ id: m.id + '-o', time: open, kind: 'open' }, base));
      });
      return { events: ev.sort(function (a, b) { return a.time - b.time; }) };
    }

    async function actNotifications_(ctx) {
      const u = ctx.user, roles = await userCourseRoles_(u), cids = Object.keys(roles), users = await usersMap_(), now = now_();
      const courses = mapBy_(await DB.all('Courses'), 'id');
      const modList = await DB.where('Modules', { course_id: cids }, null, { light: true });
      const mods = mapBy_(modList, 'id');
      const cname = function (id) { return courses[id] ? courses[id].fullname : ''; };
      const secVis = await sectionVis_(cids, u.id);
      const seen = function (m) { return roles[m.course_id] !== 'student' || visibleForStudent_(m, secVis, u.id); };   // siswa: hanya aktivitas yang boleh ia lihat
      const out = [];
      (await announcementsFor_(u, roles, null, 12)).forEach(function (a) {
        if (now - a.created_at < 30 * 864e5) out.push({ kind: 'announce', title: a.title, text: plain_(a.message).slice(0, 140), time: a.created_at, link: a.course_id ? '/course/' + a.course_id + '/announcements' : '/dashboard', course: a.course });
      });
      const sMods = modList.filter(function (m) { return roles[m.course_id] === 'student' && m.type === 'assign'; }).map(function (m) { return m.id; });
      const tMods = modList.filter(function (m) { return roles[m.course_id] === 'teacher' && m.type === 'assign'; }).map(function (m) { return m.id; });
      const subs = (await DB.where('Submissions', { module_id: sMods, user_id: u.id })).concat(await DB.where('Submissions', { module_id: tMods, status: 'submitted' }));
      subs.forEach(function (s) {
        const m = mods[s.module_id];
        if (!m || !seen(m)) return;
        const role = roles[m.course_id];
        if (role === 'student' && s.user_id === u.id && s.grade !== '' && now - num_(s.graded_at) < 30 * 864e5) {
          out.push({ kind: 'grade', title: 'Tugas dinilai: ' + m.title, text: 'Nilai ' + s.grade + ' dari ' + num_(m.max_grade, 100), time: num_(s.graded_at), link: '/mod/' + m.id, course: cname(m.course_id) });
        }
        if (role === 'teacher' && s.status === 'submitted' && s.grade === '' && now - num_(s.submitted_at) < 14 * 864e5) {
          const st = users[s.user_id];
          out.push({ kind: 'submission', title: (st ? st.name : 'Siswa') + ' mengirim tugas', text: m.title, time: num_(s.submitted_at), link: '/mod/' + m.id + '/submissions', course: cname(m.course_id) });
        }
      });
      const compl = await completionSet_(u.id);
      Object.keys(mods).forEach(function (id) {
        const m = mods[id], due = num_(m.due_date);
        if (roles[m.course_id] !== 'student' || GRADABLE.indexOf(m.type) < 0 || compl[id] || !visibleForStudent_(m, secVis, u.id)) return;
        if (due > now && due - now < 3 * 864e5) out.push({ kind: 'due', title: 'Segera berakhir: ' + m.title, text: '', due: due, time: due - 3 * 864e5, link: '/mod/' + m.id, course: cname(m.course_id) });
      });
      const fMods = modList.filter(function (m) { return m.type === 'forum'; }).map(function (m) { return m.id; });
      if (fMods.length) {
        const rows = await DB.run('select * from lms.posts where module_id = any($1::text[]) and created_at >= $2::float8 and user_id <> $3::text', [fMods, now - 7 * 864e5, u.id]);
        rows.map(function (r) { return fromDb_(TABLES.Posts, r); }).forEach(function (x) {
          const m = mods[x.module_id];
          if (!m || !seen(m) || x.user_id === u.id || now - num_(x.created_at) > 7 * 864e5) return;
          const au = users[x.user_id];
          out.push({ kind: 'post', title: (au ? au.name : 'Seseorang') + (x.parent_id ? ' membalas diskusi' : ' memulai diskusi'), text: x.subject, time: num_(x.created_at), link: '/discussion/' + x.discussion_id, course: cname(m.course_id) });
        });
      }
      out.sort(function (a, b) { return b.time - a.time; });
      return out.slice(0, 40);
    }

    async function actAnnouncements_(ctx, p) {
      if (p.course_id) await requireCourse_(ctx.user, p.course_id);
      let list = await announcementsFor_(ctx.user, null, p.course_id || null, 100);
      if (p.site) list = list.filter(function (a) { return !a.course_id; });
      return list;
    }

    async function actSaveAnnouncement_(ctx, p) {
      const u = ctx.user, courseId = str_(p.course_id);
      if (courseId) await requireCourse_(u, courseId, true);
      else if (u.role !== 'admin') fail_('Hanya administrator yang dapat membuat pengumuman situs.');
      const title = str_(p.title).trim().slice(0, 200);
      if (!title) fail_('Judul pengumuman wajib diisi.');
      const message = limit_(p.message, 30000, 'Isi pengumuman');
      if (p.id) {
        const a = await DB.get('Announcements', p.id);
        if (!a) fail_('Pengumuman tidak ditemukan.');
        // hanya pengumuman di mapel/situs yang memang boleh diubah oleh pengguna ini
        if (a.course_id) await requireCourse_(u, a.course_id, true);
        else if (u.role !== 'admin') fail_('Hanya administrator yang dapat mengubah pengumuman situs.');
        await DB.update('Announcements', a.id, { title: title, message: message });
        return { id: a.id };
      }
      const id = uid_('an');
      await DB.insert('Announcements', { id: id, course_id: courseId, user_id: u.id, title: title, message: message, created_at: now_() });
      return { id: id };
    }

    async function actDeleteAnnouncement_(ctx, p) {
      const a = await DB.get('Announcements', p.id);
      if (!a) fail_('Pengumuman tidak ditemukan.');
      if (a.course_id) await requireCourse_(ctx.user, a.course_id, true);
      else if (ctx.user.role !== 'admin') fail_('Hanya administrator yang dapat menghapus pengumuman situs.');
      await DB.remove('Announcements', a.id);
      return true;
    }

    async function actSearch_(ctx, p) {
      const q = str_(p.q).trim().toLowerCase();
      if (q.length < 2) return { courses: [], modules: [], users: [] };
      const u = ctx.user, roles = await userCourseRoles_(u), cids = Object.keys(roles), secVis = await sectionVis_(cids, u.id), allCourses = await DB.all('Courses'), cmap = mapBy_(allCourses, 'id');
      const courses = allCourses.filter(function (c) {
        return (bool_(c.visible) || roles[c.id] === 'teacher') && (c.fullname + ' ' + c.shortname).toLowerCase().indexOf(q) >= 0;
      }).slice(0, 8).map(function (c) { return { id: c.id, fullname: c.fullname, shortname: c.shortname, cover: num_(c.cover), enrolled: !!roles[c.id] }; });
      const modules = (await DB.where('Modules', { course_id: cids }, null, { light: true })).filter(function (m) {
        const role = roles[m.course_id], c = cmap[m.course_id];
        if (!role || !c || m.type === 'label') return false;
        if (role === 'student' && (!bool_(c.visible) || !visibleForStudent_(m, secVis, u.id))) return false;
        return m.title.toLowerCase().indexOf(q) >= 0;
      }).slice(0, 10).map(function (m) { return { id: m.id, title: m.title, type: m.type, exam: isExam_(m), course: cmap[m.course_id].fullname }; });
      const users = u.role === 'admin' ? (await DB.all('Users')).filter(function (x) {
        return (x.name + ' ' + x.username + ' ' + x.kelas).toLowerCase().indexOf(q) >= 0;
      }).slice(0, 6).map(function (x) { const b = briefUser_(x); b.username = x.username; return b; }) : [];
      return { courses: courses, modules: modules, users: users };
    }

    /* ===========================================================================
     *  AKSI: ADMINISTRASI SITUS
     * ========================================================================= */
    async function actAdminOverview_() {
      const users = await DB.all('Users'), cnt = function (fn) { return users.filter(fn).length; };
      const c = (await DB.run('select (select count(*) from lms.courses)::int as courses, (select count(*) from lms.categories)::int as categories, (select count(*) from lms.modules)::int as modules, (select count(*) from lms.submissions where status = \'submitted\')::int as submissions, (select count(*) from lms.attempts where status = \'finished\' and not coalesce(preview, false))::int as attempts'))[0];
      return {
        counts: {
          users: users.length, admins: cnt(function (u) { return u.role === 'admin'; }), teachers: cnt(function (u) { return u.role === 'teacher'; }),
          students: cnt(function (u) { return u.role === 'student'; }), suspended: cnt(function (u) { return u.status === 'suspended'; }),
          courses: c.courses, categories: c.categories, modules: c.modules, submissions: c.submissions, attempts: c.attempts,
          activated: cnt(function (u) { return !!u.auth_uid; })
        },
        recent: users.filter(function (u) { return num_(u.last_login); }).sort(function (a, b) { return num_(b.last_login) - num_(a.last_login); })
          .slice(0, 8).map(publicUser_),
        version: CONFIG.VERSION
      };
    }

    async function actUsers_() { return (await DB.all('Users')).map(publicUser_).sort(byName_); }

    async function actSaveUser_(ctx, p) {
      if (!p.id) return publicUser_(await createUser_(p));
      const x = await DB.get('Users', p.id);
      if (!x) fail_('Pengguna tidak ditemukan.');
      const patch = {
        name: str_(p.name).trim().slice(0, 100) || x.name, email: str_(p.email).trim().slice(0, 120),
        role: ROLES.indexOf(p.role) >= 0 ? p.role : x.role, kelas: str_(p.kelas).trim().slice(0, 40), nisn: str_(p.nisn).trim().slice(0, 30),
        status: p.status === 'suspended' ? 'suspended' : 'active'
      };
      const username = str_(p.username).trim().toLowerCase();
      if (username && username !== x.username) {
        if (!/^[a-z0-9._-]{3,40}$/.test(username)) fail_('Username tidak valid.');
        if (await DB.find('Users', { username: username })) fail_('Username sudah digunakan.');
        patch.username = username;
      }
      if (patch.nisn && patch.nisn !== str_(x.nisn).trim()) { const o = await nisnOwner_(patch.nisn, x.id); if (o) fail_('NISN ' + patch.nisn + ' sudah dipakai oleh ' + o.name + ' (@' + o.username + ').'); }
      if (x.id === ctx.user.id && patch.role !== 'admin') fail_('Anda tidak dapat menurunkan peran akun Anda sendiri.');
      if (x.id === ctx.user.id && patch.status === 'suspended') fail_('Anda tidak dapat menonaktifkan akun Anda sendiri.');
      if (p.password) Object.assign(patch, await setPassword_(x, p.password));
      return publicUser_(await DB.update('Users', x.id, patch));
    }

    async function actDeleteUsers_(ctx, p) {
      const ids = (Array.isArray(p.ids) ? p.ids : []).map(String);
      if (ids.indexOf(ctx.user.id) >= 0) fail_('Anda tidak dapat menghapus akun Anda sendiri.');
      if (!ids.length) return { deleted: 0 };
      const gone = await DB.where('Users', { id: ids });
      const n = await DB.removeWhere('Users', { id: ids });
      for (const t of ['Enrolments', 'Completions', 'Submissions', 'Attempts']) await DB.removeWhere(t, { user_id: ids });
      R.after.push(async function () { for (const u of gone) if (u.auth_uid) await gtDeleteUser_(u.auth_uid); });
      return { deleted: n };
    }

    async function actBulkUsers_(ctx, p) {
      const status = p.action === 'suspend' ? 'suspended' : 'active';
      let n = 0;
      for (const id of (Array.isArray(p.ids) ? p.ids : [])) {
        if (id === ctx.user.id) continue;
        const u = await DB.get('Users', id);
        if (u && u.status !== status) { await DB.update('Users', id, { status: status }); n++; }
      }
      return { updated: n };
    }

    function mapRole_(r) {
      r = str_(r).trim().toLowerCase();
      if (r === 'admin' || r === 'administrator') return 'admin';
      if (r === 'guru' || r === 'teacher' || r === 'pengajar') return 'teacher';
      return 'student';
    }

    /** Ubah teks bebas menjadi username valid: huruf kecil, spasi → titik. */
    function normUsername_(v) {
      return str_(v).trim().toLowerCase().replace(/\s+/g, '.').replace(/[^a-z0-9._-]/g, '');
    }

    /**
     * Inti impor pengguna dari Excel/CSV (dipakai admin & guru).
     * opt: { courseId, defaultPassword, allowCreate, studentOnly }
     */
    async function importRows_(rows, opt) {
      rows = (Array.isArray(rows) ? rows : []).slice(0, 3000);
      const byName = {}, byNisn = {}, enrolled = {}, seen = {};
      (await DB.all('Users')).forEach(function (u) { byName[u.username] = u; const n = str_(u.nisn).trim(); if (n && !byNisn[n]) byNisn[n] = u; });
      if (opt.courseId) (await DB.where('Enrolments', { course_id: opt.courseId })).forEach(function (e) { enrolled[e.user_id] = 1; });
      const created = [], toEnrol = [], skipped = [];
      let already = 0, existingCount = 0;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i] || {};
        const line = num_(r._row, i + 2);
        const uname = normUsername_(r.username || r.nisn);
        if (!uname) { skipped.push({ row: line, username: '', reason: 'Username dan NISN kosong' }); continue; }
        const nisn = str_(r.nisn).trim();
        // siswa yang sudah punya akun dikenali dari username ATAU NISN-nya (mis. akun "siswa1" dengan NISN yang sama)
        let u = byName[uname] || (nisn && byNisn[nisn]) || null;
        const key = u ? 'id:' + u.id : uname;
        if (seen[key] || (nisn && seen['nisn:' + nisn])) { skipped.push({ row: line, username: u ? u.username : uname, reason: 'Siswa ganda di dalam berkas (username/NISN sama)' }); continue; }
        seen[key] = 1; if (nisn) seen['nisn:' + nisn] = 1;
        if (u) {
          existingCount++;
          if (!opt.courseId) { skipped.push({ row: line, username: u.username, reason: u.username === uname ? 'Username sudah ada' : 'NISN sudah terdaftar atas akun @' + u.username }); continue; }
          if (u.role !== 'student') { skipped.push({ row: line, username: u.username, reason: 'Akun sudah ada dan bukan akun siswa' }); continue; }
        } else {
          if (!opt.allowCreate) { skipped.push({ row: line, username: uname, reason: 'Akun belum ada — minta admin membuatnya' }); continue; }
          const pw = str_(r.password).trim() || str_(opt.defaultPassword).trim() || str_(r.nisn).trim();
          if (pw.length < 4) { skipped.push({ row: line, username: uname, reason: 'Akun baru butuh password min. 4 karakter (kolom password, password bawaan, atau NISN)' }); continue; }
          try {
            u = await createUser_({
              username: uname, password: pw,
              name: r.name, email: r.email, kelas: r.kelas, nisn: r.nisn,
              role: opt.studentOnly ? 'student' : mapRole_(r.role)
            }, { noInsert: true, skipCheck: true });
          } catch (e) { if (!e.user) throw e; skipped.push({ row: line, username: uname, reason: e.message }); continue; }
          u.id = u.id + i;
          byName[uname] = u;
          if (nisn) byNisn[nisn] = u;
          created.push(u);
        }
        if (opt.courseId && u.role === 'student') {
          if (enrolled[u.id]) { already++; continue; }
          enrolled[u.id] = 1;
          toEnrol.push({ id: uid_('e') + i, course_id: opt.courseId, user_id: u.id, role: 'student', created_at: now_() });
        }
      }
      await DB.insertMany('Users', created);
      await DB.insertMany('Enrolments', toEnrol, { ignoreDup: true });
      return { created: created.length, enrolled: toEnrol.length, already: already, existing: existingCount, skipped: skipped };
    }

    async function actImportUsers_(ctx, p) {
      if (p.course_id && !(await DB.get('Courses', p.course_id))) fail_('Mapel tujuan tidak ditemukan.');
      return importRows_(p.rows, { courseId: str_(p.course_id), defaultPassword: p.default_password, allowCreate: true, studentOnly: false });
    }

    /** Guru mengimpor daftar siswa dari Excel langsung ke mata pelajarannya. */
    async function actImportToCourse_(ctx, p) {
      await requireCourse_(ctx.user, p.course_id, true);
      const allowCreate = ctx.user.role === 'admin' || (await getSettings_()).teacher_import !== '0';
      return importRows_(p.rows, { courseId: str_(p.course_id), defaultPassword: p.default_password, allowCreate: allowCreate, studentOnly: true });
    }

    async function actCategories_() { return (await DB.all('Categories')).map(catOut_).sort(bySort_); }

    async function actSaveCategory_(ctx, p) {
      const name = str_(p.name).trim().slice(0, 120);
      if (!name) fail_('Nama kategori wajib diisi.');
      const rec = { name: name, description: str_(p.description).slice(0, 2000) };
      if (p.id) { await DB.update('Categories', p.id, rec); return { id: p.id }; }
      rec.id = uid_('k');
      rec.sort = (await DB.all('Categories')).reduce(function (mx, c) { return Math.max(mx, num_(c.sort)); }, -1) + 1;
      await DB.insert('Categories', rec);
      return { id: rec.id };
    }

    async function actDeleteCategory_(ctx, p) {
      for (const c of await DB.where('Courses', { category_id: str_(p.id) })) await DB.update('Courses', c.id, { category_id: '' });
      await DB.remove('Categories', p.id);
      return true;
    }

    async function actAllCourses_() {
      const users = await usersMap_(), cats = mapBy_(await DB.all('Categories'), 'id'), teachers = {}, students = {}, mods = {};
      (await DB.all('Enrolments')).forEach(function (e) {
        if (e.role === 'teacher' && users[e.user_id]) (teachers[e.course_id] = teachers[e.course_id] || []).push(users[e.user_id].name);
        if (e.role === 'student') students[e.course_id] = (students[e.course_id] || 0) + 1;
      });
      (await DB.run('select course_id, count(*)::int as n from lms.modules group by course_id')).forEach(function (r) { mods[r.course_id] = r.n; });
      return (await DB.all('Courses')).map(function (c) {
        return {
          id: c.id, fullname: c.fullname, shortname: c.shortname, category: cats[c.category_id] ? cats[c.category_id].name : '',
          cover: num_(c.cover), visible: bool_(c.visible), teachers: teachers[c.id] || [], students: students[c.id] || 0,
          modules: mods[c.id] || 0, created_at: num_(c.created_at)
        };
      }).sort(function (a, b) { return a.fullname.localeCompare(b.fullname); });
    }

    async function actSaveSettings_(ctx, p) {
      const keys = { site_name: 80, school_name: 120, tagline: 200, academic_year: 20 };
      for (const k of Object.keys(keys)) if (p[k] !== undefined) await setSetting_(k, str_(p[k]).trim().slice(0, keys[k]));
      if (p.allow_register !== undefined) await setSetting_('allow_register', p.allow_register ? '1' : '0');
      if (p.teacher_import !== undefined) await setSetting_('teacher_import', p.teacher_import ? '1' : '0');
      return publicSettings_(await getSettings_());
    }

    /* ===========================================================================
     *  UNGGAH BERKAS → Google Drive (lewat jembatan Apps Script "Drive.gs")
     *  Edge Function meneruskan berkas ke Web App Apps Script milik sekolah; Apps Script
     *  menyimpannya di folder Drive "LMS Sekolah - Unggahan" dan membagikan tautan lihat.
     * ========================================================================= */
    async function driveCall_(op, body, opts) {
      const s = await getSettings_();
      const url = (opts && opts.url) || s.drive_url, secret = (opts && opts.secret) || s.drive_secret;
      if (!url || !secret) fail_('Penyimpanan Google Drive belum dihubungkan. Admin: buka Admin › Pengaturan › Google Drive.');
      let r, txt = '';
      try {
        r = await fetchFn(url, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(Object.assign({ op: op, secret: secret }, body || {})) });
        txt = await r.text();
      } catch (e) { fail_('Google Drive tidak dapat dihubungi. Coba lagi.'); }
      let j = null;
      try { j = JSON.parse(txt); } catch (e) { j = null; }
      if (!j) fail_(/<html|<!doctype/i.test(txt) ? 'Jembatan Google Drive membalas halaman web, bukan data. Pastikan Web App Apps Script diatur akses "Siapa saja".' : 'Jawaban jembatan Google Drive tidak valid.');
      if (!j.ok) fail_(j.error || 'Google Drive menolak permintaan.');
      return j.data;
    }
    function uploadBytes_(f) {
      const b64 = String(f.data || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
      const pad = /==$/.test(b64) ? 2 : /=$/.test(b64) ? 1 : 0;
      return { b64: b64, size: Math.max(0, Math.floor(b64.length * 3 / 4) - pad) };
    }
    function checkUpload_(f, maxMb) {
      if (!f || !f.data) fail_('Berkas kosong.');
      const name = str_(f.name).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 150) || 'berkas';
      const b = uploadBytes_(f);
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b.b64)) fail_('Berkas "' + name + '" rusak.');
      if (b.size > (maxMb || CONFIG.MAX_UPLOAD_MB) * 1048576) fail_('Ukuran berkas "' + name + '" melebihi ' + (maxMb || CONFIG.MAX_UPLOAD_MB) + ' MB.');
      return { name: name, b: b };
    }
    /* Jenis berkas dari ekstensi bila perangkat tidak mengirimkannya (sering terjadi pada iPad/HP untuk .ppt/.pptx),
       supaya Google Drive mengenali berkas & pratinjaunya tampil. */
    const MIME_BY_EXT = {
      ppt: 'application/vnd.ms-powerpoint', pps: 'application/vnd.ms-powerpoint', pot: 'application/vnd.ms-powerpoint',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
      potx: 'application/vnd.openxmlformats-officedocument.presentationml.template',
      pptm: 'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
      odp: 'application/vnd.oasis.opendocument.presentation', key: 'application/vnd.apple.keynote',
      pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv', txt: 'text/plain',
      odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
      zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic',
      mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav'
    };
    function mimeOf_(name, mime) {
      mime = str_(mime).trim().slice(0, 120);
      if (mime && mime !== 'application/octet-stream') return mime;
      const ext = (str_(name).split('.').pop() || '').toLowerCase();
      return MIME_BY_EXT[ext] || 'application/octet-stream';
    }
    async function saveUpload_(f, sub, maxMb) {
      const c = checkUpload_(f, maxMb);
      const d = await driveCall_('upload', { name: c.name, mime: mimeOf_(c.name, f.mime), data: c.b.b64, folder: sub || '' });
      if (!d || !d.id) fail_('Gagal menyimpan berkas ke Google Drive.');
      return { id: d.id, name: d.name || c.name, mime: d.mime || f.mime || '', size: num_(d.size, c.b.size), url: d.url || ('https://drive.google.com/file/d/' + d.id + '/view') };
    }
    async function trashFile_(id) { try { await driveCall_('trash', { id: str_(id) }); } catch (e) { /* abaikan */ } }

    async function actUploadImage_(ctx, p) {
      if (!/^image\//.test(str_(p.mime))) fail_('Hanya berkas gambar yang dapat disisipkan.');
      return saveUpload_(p, 'Gambar', 5);
    }

    /* ---------------------------------------------------------------- unggah bertahap (berkas besar, mis. PowerPoint)
       Gerbang Supabase menolak satu permintaan yang sangat besar, jadi berkas dikirim per potongan (±3 MB):
       uploadBegin → uploadPart × n → uploadEnd (digabung & disimpan ke Google Drive) → { ref }.
       ref lalu dipakai oleh submitAssign (files: [{ ref }]) atau saveModule (upload: { ref }). */
    const UPLOAD_FOLDER_BY_PURPOSE = { assign: 'Tugas', material: 'Materi' };
    async function ownUpload_(u, id) {
      const r = (await DB.run('select * from lms.uploads where id = $1', [str_(id)]))[0];
      if (!r || r.user_id !== u.id) fail_('Unggahan tidak ditemukan atau sudah kedaluwarsa. Pilih berkasnya lagi.');
      return r;
    }
    async function cleanupUploads_() {
      const old = await DB.run('select id, file from lms.uploads where created_at < $1 limit 20', [now_() - 864e5]);
      for (const r of old) {
        const f = json_(r.file, null);
        if (f && f.id) { try { await trashFile_(f.id); } catch (e) { /* tetap dibersihkan */ } }
        await DB.run('delete from lms.upload_parts where upload_id = $1', [r.id]);
        await DB.run('delete from lms.uploads where id = $1', [r.id]);
      }
    }
    async function actUploadBegin_(ctx, p) {
      const u = ctx.user, purpose = p.purpose === 'material' ? 'material' : 'assign';
      if (purpose === 'material' && u.role === 'student') fail_('Hanya guru yang dapat mengunggah materi.');
      const name = str_(p.name).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 150) || 'berkas';
      const size = Math.floor(num_(p.size, 0));
      if (!(size > 0)) fail_('Berkas "' + name + '" kosong.');
      if (size > CONFIG.MAX_UPLOAD_MB * 1048576) fail_('Ukuran berkas "' + name + '" melebihi ' + CONFIG.MAX_UPLOAD_MB + ' MB.');
      try { await cleanupUploads_(); } catch (e) { logErr('cleanupUploads', e && e.message); }
      const recent = (await DB.run('select count(*)::int as n from lms.uploads where user_id = $1 and created_at > $2', [u.id, now_() - 3600e3]))[0].n;
      if (recent >= 40) fail_('Terlalu banyak unggahan dalam satu jam. Coba lagi nanti.');
      const id = uid_('up'), b64len = Math.ceil(size / 3) * 4, parts = Math.ceil(b64len / CONFIG.UPLOAD_PART_B64);
      await DB.run('insert into lms.uploads (id, user_id, name, mime, size, purpose, parts, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)',
        [id, u.id, name, mimeOf_(name, p.mime), size, purpose, parts, now_()]);
      return { id: id, part: CONFIG.UPLOAD_PART_B64, parts: parts };
    }
    async function actUploadPart_(ctx, p) {
      const up = await ownUpload_(ctx.user, p.id);
      if (json_(up.file, null)) return { i: num_(p.i) };   // sudah digabung / sedang disimpan: potongan tidak berubah lagi
      const i = Math.floor(num_(p.i, -1)), parts = num_(up.parts);
      if (!(i >= 0 && i < parts)) fail_('Potongan berkas tidak valid.');
      const total = Math.ceil(num_(up.size) / 3) * 4, want = i < parts - 1 ? CONFIG.UPLOAD_PART_B64 : total - CONFIG.UPLOAD_PART_B64 * (parts - 1);
      const d = String(p.data || '');
      if (d.length !== want || !/^[A-Za-z0-9+/]*={0,2}$/.test(d)) fail_('Potongan berkas rusak saat dikirim. Coba unggah ulang.');
      await DB.run('insert into lms.upload_parts (upload_id, idx, data) values ($1, $2, $3) on conflict (upload_id, idx) do update set data = excluded.data', [up.id, i, d]);
      return { i: i };
    }
    async function actUploadEnd_(ctx, p) {
      const up = await ownUpload_(ctx.user, p.id), done = json_(up.file, null);
      const brief = function (f) { return { ref: up.id, name: f.name, size: num_(f.size), mime: f.mime }; };
      if (done && done.id) return brief(done);   // diulang (mis. koneksi putus setelah selesai) → hasil yang sama
      const rows = await DB.run('select idx, data from lms.upload_parts where upload_id = $1 order by idx', [up.id]);
      if (rows.length !== num_(up.parts) || rows.some(function (r, k) { return Number(r.idx) !== k; })) fail_('Sebagian berkas belum terkirim. Coba unggah ulang.');
      const b64 = rows.map(function (r) { return r.data; }).join('');
      const c = checkUpload_({ name: up.name, data: b64 }, CONFIG.MAX_UPLOAD_MB);
      if (c.b.size !== num_(up.size)) fail_('Ukuran berkas tidak cocok. Coba unggah ulang.');
      // klaim: hanya satu permintaan yang menyimpan ke Drive (permintaan ulang saat masih diproses menunggu)
      const t = now_();
      const claim = await DB.run('update lms.uploads set file = $2::text::jsonb where id = $1 and (file is null or (file->>\'id\' is null and coalesce((file->>\'saving\')::float8, 0) < $3)) returning id',
        [up.id, JSON.stringify({ saving: t }), t - 170000]);
      if (!claim.length) {
        const again = json_((await DB.run('select file from lms.uploads where id = $1', [up.id]))[0].file, null);
        if (again && again.id) return brief(again);
        fail_('BUSY: Berkas masih diproses. Tunggu sebentar.');
      }
      let f;
      try { f = await saveUpload_({ name: up.name, mime: up.mime, data: b64 }, UPLOAD_FOLDER_BY_PURPOSE[up.purpose] || 'Tugas', CONFIG.MAX_UPLOAD_MB); }
      catch (e) { await DB.run('update lms.uploads set file = null where id = $1', [up.id]); throw e; }
      await DB.run('update lms.uploads set file = $2::text::jsonb where id = $1', [up.id, JSON.stringify(f)]);
      await DB.run('delete from lms.upload_parts where upload_id = $1', [up.id]);
      return brief(f);
    }
    /** Ambil hasil unggah bertahap milik pengguna (sekali pakai). */
    async function takeUpload_(u, ref, purpose) {
      const up = await ownUpload_(u, ref), f = json_(up.file, null);
      if (!f || !f.id) fail_('Berkas "' + up.name + '" belum selesai diunggah. Coba lagi.');
      if (up.purpose !== purpose) fail_('Unggahan tidak valid untuk tujuan ini.');
      await DB.run('delete from lms.uploads where id = $1', [up.id]);
      return f;
    }

    /** Admin: status & penghubungan jembatan Google Drive. */
    async function actDriveStatus_() {
      const s = await getSettings_();
      const out = { connected: !!(s.drive_url && s.drive_secret), url: s.drive_url || '', function_url: FN_URL, paired_at: num_(s.drive_paired_at) };
      if (out.connected) {
        try { const d = await driveCall_('ping', {}); out.ok = true; out.folder = d && d.folder; out.account = d && d.account; }
        catch (e) { out.ok = false; out.error = e.message; }
      }
      return out;
    }
    async function actSaveDrive_(ctx, p) {
      const url = str_(p.url).trim().replace(/[?#].*$/, '');
      if (!url) {   // putuskan
        for (const k of ['drive_url', 'drive_paired_at']) await DB.removeWhere('Settings', { key: k });   // rahasia disimpan: menghubungkan ulang ke jembatan yang sama tetap bisa
        return { connected: false };
      }
      if (!/^https:\/\/script\.google\.com\/(?:a\/macros\/[^/]+|macros)\/s\/[\w-]{20,}\/exec$/.test(url)) fail_('URL harus URL Web App Apps Script yang berakhiran /exec.');
      const s = await getSettings_();
      const secret = s.drive_secret || randomSecret_(24);
      const d = await driveCall_('pair', { api: FN_URL }, { url: url, secret: secret });
      await setSetting_('drive_url', url);
      await setSetting_('drive_secret', secret);
      await setSetting_('drive_paired_at', String(now_()));
      return { connected: true, folder: d && d.folder, account: d && d.account };
    }

    /* ===========================================================================
     *  MIGRASI dari Google Sheets (database lama) — dijalankan admin dari Admin › Pengaturan.
     *  Edge Function mengambil isi setiap tab lewat jembatan Drive.gs (yang terpasang di Apps Script
     *  milik spreadsheet lama), lalu menyimpannya ke PostgreSQL. Password lama tetap berlaku:
     *  akun Supabase Auth dibuat otomatis saat pengguna pertama kali masuk.
     * ========================================================================= */
    const MIGRATE_TABLES = ['Settings', 'Users', 'Categories', 'Courses', 'Enrolments', 'Sections', 'Modules', 'Questions', 'Attempts', 'Submissions', 'Posts', 'Completions', 'Announcements'];
    async function migKey_(key) {
      const v = key ? await DB.kvGet('mig_' + str_(key)) : null;
      if (!v) fail_('Sesi pemindahan data sudah berakhir. Mulai lagi dari Admin › Pengaturan.');
      return JSON.parse(v);
    }
    async function actMigrateBegin_(ctx, p) {
      const info = await driveCall_('info', {});      // jembatan siap & spreadsheet lama terbaca?
      const tabs = (info && info.tabs) || {};
      if (!tabs.Users) fail_('Spreadsheet lama tidak terbaca lewat jembatan (tab Users tidak ada). Pastikan Drive.gs dipasang di Apps Script milik spreadsheet LMS lama.');
      const real = (await DB.run('select (select count(*) from lms.attempts)::int + (select count(*) from lms.submissions)::int + (select count(*) from lms.posts)::int + (select count(*) from lms.courses)::int as n, (select count(*) from lms.users)::int as u'))[0];
      if ((real.n > 0 || real.u > 1) && !p.force) {
        return { needForce: true, users: real.u, items: real.n, source: tabs };
      }
      const authIds = (await DB.all('Users')).map(function (u) { return u.auth_uid; }).filter(Boolean);
      for (const name of MIGRATE_TABLES) {
        if (name === 'Settings') await DB.run('delete from lms.settings where key not like \'drive\\_%\' and key <> \'schema_version\'');
        else await DB.run('delete from lms.' + TABLES[name].t);
      }
      await DB.run('delete from lms.kv where k not like \'mig\\_%\'');
      await DB.run('delete from lms.exam_seen');
      const key = randomSecret_(16);
      await DB.kvPut('mig_' + key, JSON.stringify({ by: ctx.user.name, auth: authIds, at: now_() }), 7200);
      return { key: key, tables: MIGRATE_TABLES.filter(function (t) { return tabs[t] !== undefined; }), source: tabs };
    }
    function migRow_(name, m, r) {
      const o = {};
      Object.keys(m.cols).forEach(function (c) { o[c] = r[c] === undefined || r[c] === null ? '' : r[c]; });
      if (name === 'Users') { o.auth_uid = null; o.username = str_(o.username).trim().toLowerCase(); if (!o.status) o.status = 'active'; }
      if (name === 'Settings' && (/^drive_/.test(o.key) || o.key === 'schema_version')) return null;
      return o;
    }
    async function actMigrateStep_(ctx, p) {
      await migKey_(p.key);
      const name = str_(p.table), m = TABLES[name];
      if (!m || MIGRATE_TABLES.indexOf(name) < 0) fail_('Tabel tidak dikenal: ' + name);
      const offset = Math.max(0, Math.floor(num_(p.offset))), limit = 400;
      const d = await driveCall_('export', { table: name, offset: offset, limit: limit });
      const head = (d && d.headers) || [], raw = (d && d.rows) || [];
      const rows = raw.map(function (arr) { const r = {}; head.forEach(function (h, i) { r[h] = arr[i]; }); return r; })
        .filter(function (r) { return r[m.key] !== undefined && str_(r[m.key]) !== ''; })
        .map(function (r) { return migRow_(name, m, r); }).filter(Boolean);
      const uniq = {};
      rows.forEach(function (r) { uniq[r[m.key]] = r; });
      const list = Object.keys(uniq).map(function (k) { return uniq[k]; });
      if (name === 'Users') {   // username ganda di Sheets: yang berikutnya diberi akhiran agar tetap bisa masuk
        const taken = {};
        (await DB.all('Users')).forEach(function (u) { taken[u.username] = u.id; });
        list.forEach(function (u) { let n = u.username || ('user' + u.id), k = 2; const base = n; while (taken[n] && taken[n] !== u.id) n = base + '.' + (k++); u.username = n; taken[n] = u.id; });
      }
      await DB.insertMany(name, list, name === 'Enrolments' || name === 'Completions' ? { ignoreDup: true } : { upsert: true });
      const total = num_(d && d.total);
      return { table: name, saved: list.length, next: offset + raw.length, total: total, done: !raw.length || offset + raw.length >= total };
    }
    async function actMigrateEnd_(ctx, p) {
      const info = await migKey_(p.key);
      const counts = {};
      for (const name of MIGRATE_TABLES) counts[name] = await DB.count(name, {});
      if (!(await DB.find('Users', { role: 'admin' }))) await createUser_({ username: 'admin', password: 'admin123', name: 'Administrator', role: 'admin' }, { skipCheck: true });
      await DB.kvDel('mig_' + str_(p.key));
      R.after.push(async function () { for (const id of (info.auth || [])) await gtDeleteUser_(id); });
      return { ok: true, counts: counts };
    }

    async function actPing_() {
      const s = await getSettings_();
      return { app: 'LMS Sekolah API', version: CONFIG.VERSION, backend: 'supabase', site_name: s.site_name || 'LMS Sekolah', time: now_() };
    }
    async function actSettings_() { return publicSettings_(await getSettings_()); }

    /* ===========================================================================
     *  DAFTAR AKSI API
     *  w: mengubah data (dijalankan dalam transaksi) · lock: 'global' = berurutan seperti LockService
     * ========================================================================= */
    const ACTIONS = {
      ping: { pub: true, fn: actPing_ },
      settings: { pub: true, fn: actSettings_ },
      login: { pub: true, fn: actLogin_ },   // tanpa transaksi: banyak siswa masuk bersamaan tidak saling menunggu koneksi
      register: { pub: true, w: true, lock: 'global', fn: actRegister_ },
      refresh: { pub: true, fn: actRefresh_ },
      migrateStep: { pub: true, w: true, lock: 'global', fn: actMigrateStep_ },
      migrateEnd: { pub: true, w: true, lock: 'global', fn: actMigrateEnd_ },
      logout: { fn: actLogout_ },
      boot: { fn: actBoot_ },
      saveProfile: { w: true, fn: actSaveProfile_ },
      changePassword: { w: true, fn: actChangePassword_ },
      dashboard: { fn: actDashboard_ },
      myCourses: { fn: actMyCourses_ },
      catalog: { fn: actCatalog_ },
      course: { fn: actCourse_ },
      enrolSelf: { w: true, fn: actEnrolSelf_ },
      saveCourse: { w: true, lock: 'global', fn: actSaveCourse_ },
      deleteCourse: { w: true, lock: 'global', fn: actDeleteCourse_ },
      saveSection: { w: true, lock: 'global', fn: actSaveSection_ },
      deleteSection: { w: true, lock: 'global', fn: actDeleteSection_ },
      moveSection: { w: true, lock: 'global', fn: actMoveSection_ },
      toggleSection: { w: true, lock: 'global', fn: actToggleSection_ },
      saveModule: { w: true, lock: 'global', fn: actSaveModule_ },
      deleteModule: { w: true, lock: 'global', fn: actDeleteModule_ },
      moveModule: { w: true, lock: 'global', fn: actMoveModule_ },
      toggleModule: { w: true, lock: 'global', fn: actToggleModule_ },
      setAccess: { w: true, lock: 'global', fn: actSetAccess_ },
      uploadBegin: { fn: actUploadBegin_ },     // tanpa transaksi: potongan & penyimpanan ke Drive bisa lama
      uploadPart: { fn: actUploadPart_ },
      uploadEnd: { fn: actUploadEnd_ },
      duplicateModule: { w: true, lock: 'global', fn: actDuplicateModule_ },
      toggleCompletion: { w: true, fn: actToggleCompletion_ },
      module: { fn: actModule_ },
      submitAssign: { w: true, fn: actSubmitAssign_ },
      grade: { w: true, fn: actGrade_ },
      questions: { fn: actQuestions_ },
      saveQuestion: { w: true, lock: 'global', fn: actSaveQuestion_ },
      importQuestions: { w: true, lock: 'global', fn: actImportQuestions_ },
      deleteQuestion: { w: true, lock: 'global', fn: actDeleteQuestion_ },
      moveQuestion: { w: true, lock: 'global', fn: actMoveQuestion_ },
      startAttempt: { w: true, fn: actStartAttempt_ },
      saveAttempt: { w: true, fn: actSaveAttempt_ },
      finishAttempt: { w: true, fn: actFinishAttempt_ },
      review: { fn: actReview_ },
      deleteAttempt: { w: true, fn: actDeleteAttempt_ },
      endAttempt: { w: true, fn: actEndAttempt_ },
      examEvent: { w: true, fn: actExamEvent_ },
      unlockAttempt: { w: true, fn: actUnlockAttempt_ },
      leaveAttempt: { w: true, fn: actLeaveAttempt_ },
      discussion: { fn: actDiscussion_ },
      forumPost: { w: true, fn: actForumPost_ },
      deletePost: { w: true, lock: 'global', fn: actDeletePost_ },
      participants: { fn: actParticipants_ },
      enrolCandidates: { fn: actEnrolCandidates_ },
      enrolUsers: { w: true, lock: 'global', fn: actEnrolUsers_ },
      unenrol: { w: true, lock: 'global', fn: actUnenrol_ },
      setEnrolRole: { w: true, lock: 'global', fn: actSetEnrolRole_ },
      gradebook: { fn: actGradebook_ },
      myGrades: { fn: actMyGrades_ },
      calendar: { fn: actCalendar_ },
      notifications: { fn: actNotifications_ },
      announcements: { fn: actAnnouncements_ },
      saveAnnouncement: { w: true, fn: actSaveAnnouncement_ },
      deleteAnnouncement: { w: true, fn: actDeleteAnnouncement_ },
      categories: { fn: actCategories_ },
      search: { fn: actSearch_ },
      uploadImage: { fn: actUploadImage_ },
      adminOverview: { admin: true, fn: actAdminOverview_ },
      users: { admin: true, fn: actUsers_ },
      saveUser: { admin: true, w: true, lock: 'global', fn: actSaveUser_ },
      deleteUsers: { admin: true, w: true, lock: 'global', fn: actDeleteUsers_ },
      bulkUsers: { admin: true, w: true, lock: 'global', fn: actBulkUsers_ },
      importUsers: { admin: true, w: true, lock: 'global', fn: actImportUsers_ },
      importToCourse: { w: true, lock: 'global', fn: actImportToCourse_ },
      saveCategory: { admin: true, w: true, lock: 'global', fn: actSaveCategory_ },
      deleteCategory: { admin: true, w: true, lock: 'global', fn: actDeleteCategory_ },
      allCourses: { admin: true, fn: actAllCourses_ },
      saveSettings: { admin: true, w: true, lock: 'global', fn: actSaveSettings_ },
      driveStatus: { admin: true, fn: actDriveStatus_ },
      saveDrive: { admin: true, w: true, lock: 'global', fn: actSaveDrive_ },
      migrateBegin: { admin: true, w: true, lock: 'global', fn: actMigrateBegin_ }
    };

    return { ACTIONS: ACTIONS, auth_: auth_, examPageLock_: examPageLock_, createUser_: createUser_, getSettings_: getSettings_ };
  }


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


  return { handle: handle, handleHttp: handleHttp, ensureSetup: ensureSetup_, schemaSql: schemaSql_, VERSION: VERSION };
}


const env = Deno.env.toObject();
const sql = postgres(env.SUPABASE_DB_URL, { max: 6, prepare: false, idle_timeout: 60, connect_timeout: 15, onnotice: () => {} });
const lms = createLms({ sql, env, fetch: globalThis.fetch });
Deno.serve((req) => lms.handleHttp(req));
