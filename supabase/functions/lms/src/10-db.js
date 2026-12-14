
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
