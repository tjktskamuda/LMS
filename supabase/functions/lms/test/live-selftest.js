// Uji langsung di proyek Supabase asli (dijalankan sebagai Edge Function sementara "lms-selftest").
// Tahap 1 memanggil function "lms" yang sudah di-deploy lewat HTTP. Tahap berikutnya menjalankan kode yang
// SAMA di dalam proses ini (Supabase membatasi function yang memanggil function lain), tetap dengan
// Supabase Auth & PostgreSQL asli. Akun uji memakai password acak yang tidak pernah keluar dari server,
// lalu semua data uji dihapus (termasuk sisa uji sebelumnya).
async function purgeTestData(sql, env) {
  const users = await sql`select id, auth_uid from lms.users where username ~ '^zt[0-9a-f]{6}[.]'`;
  const courses = (await sql`select id from lms.courses where shortname ~ '^ZT[0-9A-F]{6}$'`).map((r) => r.id);
  if (courses.length) {
    const mods = (await sql`select id from lms.modules where course_id = any(${courses}::text[])`).map((r) => r.id);
    for (const t of ['questions', 'attempts', 'submissions', 'posts', 'completions', 'exam_seen']) await sql.unsafe('delete from lms.' + t + ' where module_id = any($1::text[])', [mods]);
    for (const t of ['modules', 'sections', 'enrolments', 'announcements']) await sql.unsafe('delete from lms.' + t + ' where course_id = any($1::text[])', [courses]);
    await sql`delete from lms.courses where id = any(${courses}::text[])`;
  }
  const ids = users.map((u) => u.id);
  if (ids.length) {
    for (const t of ['enrolments', 'completions', 'submissions', 'attempts']) await sql.unsafe('delete from lms.' + t + ' where user_id = any($1::text[])', [ids]);
    try {
      await sql.unsafe('delete from lms.upload_parts where upload_id in (select id from lms.uploads where user_id = any($1::text[]))', [ids]);
      await sql.unsafe('delete from lms.uploads where user_id = any($1::text[])', [ids]);
    } catch (e) { /* skema lama tanpa tabel unggahan */ }
    await sql`delete from lms.users where id = any(${ids}::text[])`;
  }
  await sql`delete from lms.kv where k ~ '^(fail|exam)_(zt[0-9a-f]{6}|uzt)'`;
  const key = env.SUPABASE_SERVICE_ROLE_KEY, h = { apikey: key };
  if (key.split('.').length === 3) h.Authorization = 'Bearer ' + key;
  let authDeleted = 0;
  for (const u of users) if (u.auth_uid) { const d = await fetch(env.SUPABASE_URL + '/auth/v1/admin/users/' + u.auth_uid, { method: 'DELETE', headers: h }); if (d.ok || d.status === 404) authDeleted++; }
  return { users: ids.length, courses: courses.length, authDeleted };
}
async function liveSelftest(sql, env, lms, fnUrl) {
  const FN = fnUrl || env.SUPABASE_URL + '/functions/v1/lms';
  const rnd = () => crypto.randomUUID().replace(/-/g, '');
  const tag = 'zt' + rnd().slice(0, 6);
  const log = [], times = {};
  let pass = 0, fail = 0;
  const t0all = Date.now();
  let viaHttp = true;
  async function call(action, payload, token) {
    const t0 = Date.now();
    let j;
    if (viaHttp) {
      const r = await fetch(FN, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action, token, payload: payload || {} }) });
      j = await r.json();
    } else j = JSON.parse(JSON.stringify(await lms.handle(action, token, payload || {}, {})));
    (times[action] = times[action] || []).push(Date.now() - t0);
    return j;
  }
  async function ok(action, payload, token) { const j = await call(action, payload, token); if (!j.ok) throw new Error(action + ': ' + j.error); return j.data; }
  async function bad(action, payload, token, re) {
    const j = await call(action, payload, token);
    if (j.ok) throw new Error(action + ' seharusnya ditolak');
    if (re && !re.test(j.error)) throw new Error(action + ': pesan tak terduga "' + j.error + '"');
    return j.error;
  }
  function eq(a, b, m) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((m || 'beda') + ': ' + JSON.stringify(a) + ' ≠ ' + JSON.stringify(b)); }
  function yes(c, m) { if (!c) throw new Error(m || 'gagal'); }
  async function step(name, fn) {
    const t = Date.now();
    try { await fn(); pass++; log.push('✓ ' + name + ' (' + (Date.now() - t) + ' ms)'); }
    catch (e) { fail++; log.push('✗ ' + name + ' — ' + (e && e.message)); }
  }
  async function legacyHash(pw, salt) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + '::' + pw));
    return Array.from(new Uint8Array(d)).map((b) => ('0' + b.toString(16)).slice(-2)).join('');
  }
  const S = { pw: {}, tok: {} };
  log.push('   sisa uji sebelumnya dibersihkan: ' + JSON.stringify(await purgeTestData(sql, env)));

  await step('server hidup: GET ping, POST settings, CORS preflight', async () => {
    const g = await (await fetch(FN + '?action=ping')).json();
    yes(g.ok && g.data.backend === 'supabase', 'ping');
    const s = await ok('settings');
    yes(s.version && s.site_name, 'settings');
    const o = await fetch(FN, { method: 'OPTIONS', headers: { Origin: 'https://tjktskamuda.github.io', 'Access-Control-Request-Method': 'POST' } });
    yes(o.status === 204 && o.headers.get('access-control-allow-origin') === '*', 'CORS ' + o.status);
    const t = await sql`select count(*)::int n from information_schema.tables where table_schema = 'lms'`;
    eq(t[0].n, 17, 'tabel skema lms');
    const r = await sql`select count(*)::int n from pg_tables where schemaname = 'lms' and not rowsecurity`;
    eq(r[0].n, 0, 'RLS');
  });

  await step('admin uji (password acak) → login pertama mengaktifkan akun Supabase Auth', async () => {
    S.pw.admin = rnd().slice(0, 16);
    const salt = rnd().slice(0, 16);
    await sql`insert into lms.users (id, username, password_hash, salt, name, email, role, kelas, nisn, color, status, created_at)
      values (${'u' + tag + 'a'}, ${tag + '.admin'}, ${await legacyHash(S.pw.admin, salt)}, ${salt}, 'Admin Uji Otomatis', '', 'admin', '', '', '#007AFF', 'active', ${Date.now()})`;
    const r = await ok('login', { username: tag + '.admin', password: S.pw.admin });
    yes(r.token && r.refresh_token && r.boot.user.role === 'admin', 'token');
    S.tok.admin = r.token; S.refresh = r.refresh_token;
    const u = await sql`select auth_uid, password_hash from lms.users where username = ${tag + '.admin'}`;
    yes(u[0].auth_uid && u[0].password_hash === '', 'aktivasi');
    await bad('login', { username: tag + '.admin', password: 'salah-' + rnd() }, null, /salah/);
  });

  viaHttp = false;   // selanjutnya: kode yang sama, di dalam proses ini
  await step('token: palsu ditolak, refresh berhasil, logout langsung mencabut sesi', async () => {
    await bad('boot', {}, S.tok.admin.slice(0, -4) + 'AAAA', /tidak valid/);
    const n = await ok('refresh', { refresh_token: S.refresh });
    yes(n.token && n.token !== S.tok.admin, 'refresh');
    await ok('boot', {}, n.token);
    const extra = await ok('login', { username: tag + '.admin', password: S.pw.admin });
    await ok('logout', {}, extra.token);
    await bad('boot', {}, extra.token, /berakhir/);
    S.tok.admin = n.token;
  });

  await step('impor guru & 6 siswa (password acak), semuanya bisa login', async () => {
    S.pw.guru = rnd().slice(0, 12);
    await ok('saveUser', { username: tag + '.guru', password: S.pw.guru, name: 'Guru Uji', role: 'teacher' }, S.tok.admin);
    const rows = [];
    for (let i = 1; i <= 6; i++) { S.pw['s' + i] = rnd().slice(0, 10); rows.push({ name: 'Siswa Uji ' + i, username: tag + '.s' + i, password: S.pw['s' + i], kelas: tag, nisn: tag + i }); }
    const imp = await ok('importUsers', { rows }, S.tok.admin);
    eq(imp.created, 6, 'dibuat');
    S.tok.guru = (await ok('login', { username: tag + '.guru', password: S.pw.guru })).token;
    const logins = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => call('login', { username: tag + '.s' + i, password: S.pw['s' + i] })));
    logins.forEach((j, k) => { if (!j.ok) throw new Error('login siswa ' + (k + 1) + ': ' + j.error); S.tok['s' + (k + 1)] = j.data.token; });
  });

  await step('mapel, topik, aktivitas, peserta per kelas; siswa tidak bisa aksi guru', async () => {
    const c = await ok('saveCourse', { fullname: 'Mapel Uji ' + tag, shortname: tag.toUpperCase(), sections: 2 }, S.tok.guru);
    S.course = c.id;
    await ok('enrolUsers', { course_id: c.id, kelas: tag }, S.tok.guru);
    S.secs = (await ok('course', { id: c.id }, S.tok.guru)).sections;
    const pg = await ok('saveModule', { type: 'page', course_id: c.id, section_id: S.secs[1].id, title: 'Materi', config: { body: '<p>isi</p>' } }, S.tok.guru);
    const mv = await ok('module', { id: pg.id }, S.tok.s1);
    eq(mv.module.config.body, '<p>isi</p>', 'isi halaman');
    eq((await ok('participants', { course_id: c.id }, S.tok.guru)).participants.length, 7, 'peserta');
    await bad('saveSection', { course_id: c.id, title: 'x' }, S.tok.s1, /guru/);
    await bad('users', {}, S.tok.guru, /administrator/);
  });

  const KEY = { 'Dua tambah dua': '4', 'Pilih genap': ['2', '4'], 'Bumi bulat': true, 'Ibu kota RI': 'jakarta' };
  const QS = [
    { type: 'mc', text: 'Dua tambah dua', options: ['3', '4', '5', '6'], answer: 1 },
    { type: 'multi', text: 'Pilih genap', options: ['1', '2', '3', '4'], answer: [1, 3], points: 2 },
    { type: 'tf', text: 'Bumi bulat', answer: true },
    { type: 'short', text: 'Ibu kota RI', answer: 'Jakarta|DKI Jakarta' }
  ];
  const right = (st) => {
    const a = {};
    st.questions.forEach((q) => {
      const k = KEY[q.text];
      if (q.type === 'mc') a[q.id] = q.options.findIndex((o) => o.t === k);
      else if (q.type === 'multi') a[q.id] = q.options.map((o, i) => (k.indexOf(o.t) >= 0 ? i : -1)).filter((i) => i >= 0);
      else a[q.id] = k;
    });
    return a;
  };

  await step('kuis: kunci tidak terkirim, nilai 100, kiriman buatan ≤ 100%, tinjauan tanpa kunci bila dimatikan', async () => {
    const q = await ok('saveModule', { type: 'quiz', course_id: S.course, section_id: S.secs[1].id, title: 'Kuis Uji', config: { time_limit: 30, attempts: 0, shuffle: true, shuffle_options: true, review: false }, max_grade: 100 }, S.tok.guru);
    S.quiz = q.id;
    await ok('importQuestions', { module_id: q.id, questions: QS }, S.tok.guru);
    const st = await ok('startAttempt', { id: q.id, session: 'a' }, S.tok.s1);
    yes(!/"answer"|"correct"/.test(JSON.stringify(st)), 'kunci bocor');
    await ok('finishAttempt', { id: st.attempt.id, session: 'a', answers: right(st) }, S.tok.s1);
    const rv = await ok('review', { id: st.attempt.id }, S.tok.s1);
    eq(rv.attempt.grade, 100, 'nilai');
    yes(!/"correct"|"fraction"/.test(JSON.stringify(rv.items)), 'review mati: kunci tidak dikirim');
    const st2 = await ok('startAttempt', { id: q.id, session: 'b' }, S.tok.s2);
    const forged = {};
    st2.questions.forEach((x) => { forged[x.id] = x.type === 'multi' ? [0, 0, 1, 1, 2, 2, 3, 3] : x.type === 'mc' ? [0, 1, 2, 3] : 'ya'; });
    await ok('finishAttempt', { id: st2.attempt.id, session: 'b', answers: forged }, S.tok.s2);
    const rv2 = await ok('review', { id: st2.attempt.id }, S.tok.guru);
    yes(rv2.attempt.grade < 50, 'kiriman buatan: ' + rv2.attempt.grade);
    await bad('review', { id: st.attempt.id }, S.tok.s2, /tidak berhak/);
  });

  await step('jam server: terputus 20 menit tidak memotong sisa waktu (dicek di database)', async () => {
    const st = await ok('startAttempt', { id: S.quiz, session: 'c' }, S.tok.s3);
    await sql`update lms.attempts set last_seen = last_seen - 1200000, started_at = started_at - 1200000 where id = ${st.attempt.id}`;
    const sv = await ok('saveAttempt', { id: st.attempt.id, session: 'c', net_lost: true }, S.tok.s3);
    yes(sv.remaining > 29 * 60000, 'sisa ' + sv.remaining);
    const r = await sql`select pause_count, pause_ms from lms.attempts where id = ${st.attempt.id}`;
    yes(r[0].pause_count === 1 && r[0].pause_ms > 19 * 60000, 'jeda tercatat');
    S.att3 = st.attempt.id;
  });

  await step('ujian: token, halaman lain terkunci, pelanggaran → kunci → guru buka, satu perangkat', async () => {
    const e = await ok('saveModule', { type: 'quiz', course_id: S.course, section_id: S.secs[1].id, title: 'Ujian Uji', config: { time_limit: 60, attempts: 0, exam: true, exam_token: 'UJI' + tag.slice(2, 5).toUpperCase(), exam_max: 2, exam_action: 'lock' }, max_grade: 100 }, S.tok.guru);
    await ok('importQuestions', { module_id: e.id, questions: QS }, S.tok.guru);
    yes((await ok('module', { id: e.id }, S.tok.s4)).module.config.exam_token === undefined, 'token bocor');
    yes((await ok('startAttempt', { id: e.id, session: 'x' }, S.tok.s4)).need_token, 'token diminta');
    const st = await ok('startAttempt', { id: e.id, session: 'x', token: 'UJI' + tag.slice(2, 5).toUpperCase() }, S.tok.s4);
    const lk = await call('dashboard', {}, S.tok.s4);
    yes(!lk.ok && /^EXAM:/.test(lk.error), 'halaman lain terkunci');
    const ev = await ok('examEvent', { id: st.attempt.id, session: 'x', events: [{ type: 'hidden' }, { type: 'copy', t: Date.now() - 5000 }] }, S.tok.s4);
    yes(ev.locked, 'terkunci');
    await bad('finishAttempt', { id: st.attempt.id, session: 'x', answers: right(st) }, S.tok.s4, /dikunci/);
    await ok('unlockAttempt', { id: st.attempt.id }, S.tok.guru);
    const st2 = await ok('startAttempt', { id: e.id, session: 'y' }, S.tok.s4);
    eq(st2.attempt.id, st.attempt.id, 'percobaan sama');
    yes((await ok('saveAttempt', { id: st.attempt.id, session: 'x' }, S.tok.s4)).kicked, 'perangkat lama ditendang');
    await ok('finishAttempt', { id: st.attempt.id, session: 'y', answers: right(st2) }, S.tok.s4);
    eq((await ok('review', { id: st.attempt.id }, S.tok.guru)).attempt.grade, 100, 'nilai ujian');
    await ok('dashboard', {}, S.tok.s4);
  });

  await step('ujian "siswa hanya melihat nilai": siswa hanya menerima nilai (tanpa soal/jawaban/kunci), guru lengkap', async () => {
    const e = await ok('saveModule', { type: 'quiz', course_id: S.course, section_id: S.secs[1].id, title: 'Ujian Nilai Saja', config: { time_limit: 60, attempts: 0, exam: true, review: true, grade_only: true }, max_grade: 100 }, S.tok.guru);
    await ok('importQuestions', { module_id: e.id, questions: QS }, S.tok.guru);
    yes((await ok('module', { id: e.id }, S.tok.s5)).exam.gradeOnly === true, 'info ujian');
    const st = await ok('startAttempt', { id: e.id, session: 'g' }, S.tok.s5);
    await ok('finishAttempt', { id: st.attempt.id, session: 'g', answers: right(st) }, S.tok.s5);
    const rv = await ok('review', { id: st.attempt.id }, S.tok.s5);
    eq(rv.attempt.grade, 100, 'nilai');
    yes(rv.gradeOnly === true && rv.showAnswers === false && rv.items.length === 0, 'siswa: hanya nilai');
    const txt = JSON.stringify(rv);
    ['Dua tambah dua', 'Pilih genap', 'Bumi bulat', 'Jakarta', '"correct"', '"response"'].forEach((w) => yes(txt.indexOf(w) < 0, 'bocor: ' + w));
    const tv = await ok('review', { id: st.attempt.id }, S.tok.guru);
    yes(tv.gradeOnly === true && tv.showAnswers === true && tv.items.length === QS.length, 'guru: lengkap');
    await ok('dashboard', {}, S.tok.s5);
  });

  await step('sembunyikan: hanya / kecuali siswa terpilih / semua / tidak ada (aktivitas & topik)', async () => {
    const ids = {};
    (await ok('participants', { course_id: S.course }, S.tok.guru)).participants.forEach((u) => { ids[u.username] = u.id; });
    const s1 = ids[tag + '.s1'], s2 = ids[tag + '.s2'];
    yes(s1 && s2, 'id siswa');
    const sec = await ok('saveSection', { course_id: S.course, title: 'Topik Terbatas' }, S.tok.guru);
    const pg = await ok('saveModule', { type: 'page', course_id: S.course, section_id: sec.id, title: 'Materi Terbatas', config: { body: '<p>x</p>' } }, S.tok.guru);
    const sees = async (k, id) => (await call('module', { id }, S.tok[k])).ok;
    await ok('setAccess', { kind: 'module', id: pg.id, mode: 'only', users: [s1] }, S.tok.guru);
    yes(await sees('s1', pg.id) && !(await sees('s2', pg.id)), 'hanya s1');
    await ok('setAccess', { kind: 'module', id: pg.id, mode: 'except', users: [s1] }, S.tok.guru);
    yes(!(await sees('s1', pg.id)) && await sees('s2', pg.id), 'kecuali s1');
    await ok('setAccess', { kind: 'section', id: sec.id, mode: 'only', users: [s1] }, S.tok.guru);
    yes(!(await sees('s1', pg.id)) && !(await sees('s2', pg.id)), 'topik hanya s1 + aktivitas kecuali s1 → tidak ada');
    const c2 = await ok('course', { id: S.course }, S.tok.s2);
    yes(!c2.sections.some((x) => x.id === sec.id) && c2.sections.every((x) => x.access === undefined), 'siswa tidak melihat topik & daftar siswa');
    eq((await ok('course', { id: S.course }, S.tok.guru)).sections.find((x) => x.id === sec.id).access.mode, 'only', 'guru melihat pengaturan');
    await ok('setAccess', { kind: 'section', id: sec.id, mode: 'all' }, S.tok.guru);
    await ok('setAccess', { kind: 'module', id: pg.id, mode: 'none' }, S.tok.guru);
    yes(!(await sees('s2', pg.id)), 'tidak ada siswa');
    await ok('setAccess', { kind: 'module', id: pg.id, mode: 'all' }, S.tok.guru);
    yes(await sees('s1', pg.id) && await sees('s2', pg.id), 'semua siswa');
    await bad('setAccess', { kind: 'module', id: pg.id, mode: 'only', users: [] }, S.tok.guru, /minimal satu siswa/);
    await bad('setAccess', { kind: 'module', id: pg.id, mode: 'all' }, S.tok.s1, /guru/);
    await ok('deleteSection', { id: sec.id }, S.tok.guru);
  });

  await step('unggah bertahap 24 MB per potongan → Google Drive asli (berkas uji langsung dibuang)', async () => {
    if (!(await ok('settings', {})).drive) { log.push('   Google Drive belum dipasangkan — langkah dilewati'); return; }
    const size = 24 * 1048576, b64 = 'A'.repeat(Math.ceil(size / 3) * 4);   // isi nol: murah dibuat
    const b = await ok('uploadBegin', { name: tag + '-uji-unggah.pptx', mime: '', size, purpose: 'assign' }, S.tok.s1);
    eq(b.parts, Math.ceil(b64.length / b.part), 'jumlah potongan');
    for (let i = 0; i < b.parts; i++) await ok('uploadPart', { id: b.id, i, data: b64.slice(i * b.part, (i + 1) * b.part) }, S.tok.s1);
    let e = null;
    for (let t = 0; t < 40 && !e; t++) {
      const j = await call('uploadEnd', { id: b.id }, S.tok.s1);
      if (j.ok) e = j.data;
      else if (!/^BUSY:/.test(j.error)) throw new Error('uploadEnd: ' + j.error);
      else await new Promise((z) => setTimeout(z, 4000));
    }
    yes(e, 'uploadEnd selesai');
    eq(e.size, size, 'ukuran di Drive');
    eq(e.mime, 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'jenis berkas');
    // berkas uji dibuang: ditandai kedaluwarsa → pembersihan otomatis memindahkannya ke sampah Drive
    await sql.unsafe('update lms.uploads set created_at = created_at - 2 * 86400000 where id = $1', [b.id]);
    await ok('uploadBegin', { name: tag + '-x.pptx', size: 4, purpose: 'assign' }, S.tok.s1);
    eq((await sql.unsafe('select count(*)::int as n from lms.uploads where id = $1', [b.id]))[0].n, 0, 'dibersihkan');
  });

  await step('beban: 40 simpan jawaban serentak (6 siswa) + 6 mulai serentak — tanpa galat & tanpa percobaan ganda', async () => {
    const atts = {};
    const starts = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => call('startAttempt', { id: S.quiz, session: 'L' + i }, S.tok['s' + i])));
    starts.forEach((j, k) => { if (!j.ok) throw new Error('mulai ' + (k + 1) + ': ' + j.error); atts[k + 1] = j.data; });
    const jobs = [];
    for (let n = 0; n < 40; n++) { const i = 1 + (n % 6); jobs.push(call('saveAttempt', { id: atts[i].attempt.id, session: 'L' + i, answers: right(atts[i]) }, S.tok['s' + i])); }
    const t = Date.now();
    const res = await Promise.all(jobs);
    const errs = res.filter((j) => !j.ok);
    yes(!errs.length, errs.length + ' gagal: ' + (errs[0] && errs[0].error));
    log.push('   40 simpan serentak selesai dalam ' + (Date.now() - t) + ' ms');
    const dup = await sql`select user_id, count(*)::int n from lms.attempts where module_id = ${S.quiz} and status = 'inprogress' group by user_id having count(*) > 1`;
    eq(dup.length, 0, 'percobaan ganda');
  });

  await step('buku nilai, dasbor, notifikasi, kalender, pencarian', async () => {
    const gb = await ok('gradebook', { course_id: S.course }, S.tok.guru);
    eq(gb.students.length, 6, 'siswa di buku nilai');
    yes((await ok('dashboard', {}, S.tok.guru)).stats.students === 6, 'dasbor guru');
    await ok('dashboard', {}, S.tok.s1); await ok('notifications', {}, S.tok.s1); await ok('calendar', {}, S.tok.s1);
    yes((await ok('search', { q: 'uji' }, S.tok.s1)).modules.length >= 1, 'pencarian');
    await ok('adminOverview', {}, S.tok.admin);
  });

  await step('bersihkan: hapus mapel uji & semua akun uji (database + Supabase Auth)', async () => {
    await ok('deleteCourse', { id: S.course }, S.tok.guru);
    const ids = (await sql`select id from lms.users where username like ${tag + '.%'} and username <> ${tag + '.admin'}`).map((r) => r.id);
    eq((await ok('deleteUsers', { ids }, S.tok.admin)).deleted, ids.length, 'terhapus');
    const me = (await sql`select auth_uid from lms.users where username = ${tag + '.admin'}`)[0];
    await ok('logout', {}, S.tok.admin);
    await sql`delete from lms.users where username = ${tag + '.admin'}`;
    const key = env.SUPABASE_SERVICE_ROLE_KEY, h = { apikey: key };
    if (key.split('.').length === 3) h.Authorization = 'Bearer ' + key;
    const d = await fetch(env.SUPABASE_URL + '/auth/v1/admin/users/' + me.auth_uid, { method: 'DELETE', headers: h });
    yes(d.ok, 'hapus akun Auth admin uji: ' + d.status);
    const left = await sql`select (select count(*) from lms.users where username like ${tag + '%'})::int + (select count(*) from lms.courses where shortname = ${tag.toUpperCase()})::int as n`;
    eq(left[0].n, 0, 'sisa data uji');
    await sql`delete from lms.kv where k like ${'fail_' + tag + '%'}`;
  });

  log.push('   pembersihan akhir: ' + JSON.stringify(await purgeTestData(sql, env)));
  const stat = {};
  Object.keys(times).forEach((k) => { const a = times[k].slice().sort((x, y) => x - y); stat[k] = { n: a.length, median_ms: a[Math.floor(a.length / 2)], max_ms: a[a.length - 1] }; });
  return { pass, fail, total_ms: Date.now() - t0all, log, latency: stat };
}
