// Uji menyeluruh API LMS (Edge Function) terhadap PostgreSQL asli + Auth tiruan + jembatan Drive tiruan.
//   node supabase/functions/lms/test/server.mjs &   lalu   node supabase/functions/lms/test/api.test.mjs [filter]
import assert from 'node:assert/strict';
import { buildOldSheets } from './old-sheets.mjs';

const API = 'http://127.0.0.1:8787/functions/v1/lms';
const CTL = 'http://127.0.0.1:8787/__test/';
const ONLY = process.argv[2] || '';
let passed = 0, failed = 0;
const fails = [];

async function ctl(path, body) { const r = await fetch(CTL + path, { method: 'POST', body: JSON.stringify(body || {}) }); return r.json(); }
async function raw(action, payload, token) {
  const r = await fetch(API, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ action, token, payload: payload || {} }) });
  return r.json();
}
async function ok(action, payload, token) { const r = await raw(action, payload, token); if (!r.ok) throw new Error(action + ' gagal: ' + r.error); return r.data; }
async function bad(action, payload, token, re) {
  const r = await raw(action, payload, token);
  assert.equal(r.ok, false, action + ' seharusnya gagal, malah: ' + String(JSON.stringify(r.data)).slice(0, 200));
  if (re) assert.match(r.error, re, action + ': pesan "' + r.error + '"');
  return r.error;
}
async function login(username, password) { return ok('login', { username, password }); }
async function tok(username, password) { return (await login(username, password)).token; }
const clock = (ms) => ctl('clock', { offset: ms });
const sqlq = (q, p) => ctl('sql', { q, p });

async function test(name, fn) {
  if (ONLY && name.indexOf(ONLY) < 0) return;
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; fails.push(name); console.log('  ✗ ' + name + '\n      ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e)); }
}

// ---------------------------------------------------------------- fixture
async function fixture() {
  await ctl('reset');
  const A = await tok('admin', 'admin123');
  const guru = await ok('saveUser', { username: 'guru', password: 'guru123', name: 'Bu Rina', role: 'teacher' }, A);
  const guru2 = await ok('saveUser', { username: 'guru2', password: 'guru123', name: 'Pak Dedi', role: 'teacher' }, A);
  const imp = await ok('importUsers', { rows: [1, 2, 3, 4, 5].map((i) => ({ name: 'Siswa ' + i, username: 'siswa' + i, password: 'siswa123', kelas: 'X TJKT 1', nisn: '00100' + i })) }, A);
  assert.equal(imp.created, 5);
  const G = await tok('guru', 'guru123'), G2 = await tok('guru2', 'guru123');
  const c = await ok('saveCourse', { fullname: 'Koding dan KA', shortname: 'KKA', sections: 2, enrol_key: 'kunci1' }, G);
  const c2 = await ok('saveCourse', { fullname: 'Jaringan Dasar', shortname: 'JD', sections: 1 }, G2);
  await ok('enrolUsers', { course_id: c.id, kelas: 'X TJKT 1' }, G);
  const T = {};
  for (let i = 1; i <= 5; i++) T[i] = await tok('siswa' + i, 'siswa123');
  const page = await ok('course', { id: c.id }, G);
  return { A, G, G2, T, guru, guru2, c, c2, secs: page.sections };
}
async function mkQuiz(F, cfg, qs, extra) {
  const m = await ok('saveModule', Object.assign({ type: 'quiz', course_id: F.c.id, section_id: F.secs[1].id, title: 'Kuis ' + Math.random().toString(36).slice(2, 6), config: cfg, max_grade: 100 }, extra || {}), F.G);
  await ok('importQuestions', { module_id: m.id, questions: qs }, F.G);
  return m.id;
}
const Q5 = [
  { type: 'mc', text: 'Ibukota?', options: ['A', 'B', 'C', 'D'], answer: 2, points: 1 },
  { type: 'multi', text: 'Pilih genap', options: ['1', '2', '3', '4'], answer: [1, 3], points: 2 },
  { type: 'tf', text: 'Bumi bulat', answer: true, points: 1 },
  { type: 'short', text: 'Ibu kota RI', answer: 'Jakarta|DKI Jakarta', points: 1 },
  { type: 'mc', text: 'Dua tambah dua', options: ['3', '4', '5'], answer: 1, points: 1 }
];
/** Jawaban benar dalam nomor urut tampilan (opsi diterima siswa sudah diacak & dinomori ulang). */
function rightAnswers(start, keyByText) {
  const ans = {};
  start.questions.forEach((q) => {
    const k = keyByText[q.text];
    if (q.type === 'mc') ans[q.id] = q.options.findIndex((o) => o.t === k);
    else if (q.type === 'multi') ans[q.id] = q.options.map((o, i) => (k.indexOf(o.t) >= 0 ? i : -1)).filter((i) => i >= 0);
    else ans[q.id] = k;
  });
  return ans;
}
const KEY5 = { 'Ibukota?': 'C', 'Pilih genap': ['2', '4'], 'Bumi bulat': true, 'Ibu kota RI': 'jakarta', 'Dua tambah dua': '4' };

// ================================================================ TESTS
console.log('LMS API — uji menyeluruh');
let F;

await test('pemasangan otomatis: ping, settings, admin awal, skema lms', async () => {
  await ctl('reset');
  const p = await ok('ping');
  assert.equal(p.backend, 'supabase');
  const s = await ok('settings');
  assert.equal(s.site_name, 'LMS Sekolah'); assert.equal(s.allow_register, false); assert.equal(s.drive, false);
  const g = await (await fetch(API + '?action=settings')).json();
  assert.equal(g.ok, true);
  const tables = await sqlq("select count(*)::int n from information_schema.tables where table_schema='lms'");
  assert.equal(tables[0].n, 17);   // 13 tabel data + kv, exam_seen, uploads, upload_parts
  const rls = await sqlq("select count(*)::int n from pg_tables where schemaname='lms' and not rowsecurity");
  assert.equal(rls[0].n, 0, 'semua tabel lms harus RLS aktif');
});

await test('login: admin awal → token Supabase Auth + refresh; akun Auth dibuat saat login pertama', async () => {
  const r = await login('admin', 'admin123');
  assert.ok(r.token.split('.').length === 3 && r.refresh_token && r.expires_at > Date.now());
  assert.equal(r.boot.user.role, 'admin');
  const u = await sqlq("select auth_uid, password_hash from lms.users where username='admin'");
  assert.ok(u[0].auth_uid); assert.equal(u[0].password_hash, '');
  const st = await ctl('state'); assert.equal(st.authUsers, 1);
  const r2 = await login('ADMIN ', 'admin123');   // username tidak peka huruf besar/spasi
  assert.equal(r2.boot.user.username, 'admin');
});

await test('login gagal: pesan sama untuk user tak dikenal & password salah; dibatasi 8x', async () => {
  const e1 = await bad('login', { username: 'admin', password: 'salah' });
  const e2 = await bad('login', { username: 'tidakada', password: 'salah' });
  assert.equal(e1, e2);
  for (let i = 0; i < 7; i++) await bad('login', { username: 'admin', password: 'x' + i });
  await bad('login', { username: 'admin', password: 'admin123' }, null, /Terlalu banyak percobaan/);
  await sqlq("delete from lms.kv where k like 'fail_%'");
  await login('admin', 'admin123');
});

await test('token: palsu/kedaluwarsa ditolak; refresh berhasil; logout mencabut sesi', async () => {
  const r = await login('admin', 'admin123');
  await bad('boot', {}, 'abc.def.ghi', /tidak valid/);
  const parts = r.token.split('.');
  const body = JSON.parse(Buffer.from(parts[1], 'base64url').toString()); body.sub = '00000000-0000-0000-0000-000000000000';
  await bad('boot', {}, parts[0] + '.' + Buffer.from(JSON.stringify(body)).toString('base64url') + '.' + parts[2], /tidak valid/);
  await bad('boot', {}, '', /masuk terlebih dahulu/);
  await ctl('authexp', { sec: 1 });
  const s = await login('admin', 'admin123');
  await new Promise((z) => setTimeout(z, 1500));
  await bad('boot', {}, s.token, /berakhir/);
  await ctl('authexp', { sec: 3600 });
  const n = await ok('refresh', { refresh_token: s.refresh_token });
  assert.ok(n.token !== s.token);
  await ok('boot', {}, n.token);
  await bad('refresh', { refresh_token: s.refresh_token }, null, /berakhir/);   // refresh token lama tak bisa dipakai ulang
  await ok('logout', {}, n.token);
  await bad('boot', {}, n.token, /berakhir/);
  await bad('refresh', { refresh_token: n.refresh_token }, null, /berakhir/);
});

await test('fixture: guru, impor 5 siswa, mapel, peserta per kelas', async () => {
  F = await fixture();
  const p = await ok('participants', { course_id: F.c.id }, F.G);
  assert.equal(p.participants.filter((x) => x.role === 'student').length, 5);
  assert.equal(p.participants.filter((x) => x.role === 'teacher').length, 1);
  const st = await ctl('state'); assert.equal(st.authUsers, 8);   // admin, 2 guru, 5 siswa sudah login
});

await test('serentak: 1 kelas login bersamaan (melebihi jumlah koneksi) tanpa macet, termasuk aktivasi pertama', async () => {
  const rows = Array.from({ length: 14 }, (_, i) => ({ name: 'Serentak ' + i, username: 'srt' + i, password: 'pw' + i + 'xx', kelas: 'SRT' }));
  await ok('importUsers', { rows }, F.A);
  const t = Date.now();
  const res = await Promise.race([
    Promise.all(rows.map((r) => raw('login', { username: r.username, password: r.password }))),
    new Promise((z) => setTimeout(() => z('MACET'), 20000))
  ]);
  assert.notEqual(res, 'MACET', 'login serentak macet');
  assert.ok(res.every((r) => r.ok), JSON.stringify(res.find((r) => !r.ok)));
  const again = await Promise.all(rows.map((r) => raw('login', { username: r.username, password: r.password })));
  assert.ok(again.every((r) => r.ok));
  const users = (await ok('users', {}, F.A)).filter((u) => /^srt/.test(u.username)).map((u) => u.id);
  await ok('deleteUsers', { ids: users }, F.A);
  console.log('      (28 login serentak: ' + (Date.now() - t) + ' ms)');
});

await test('ganti password (akun Auth): lama salah ditolak, baru berlaku, lama tidak', async () => {
  await bad('changePassword', { old: 'salah', password: 'baru1234' }, F.T[5], /lama salah/);
  await bad('changePassword', { old: 'siswa123', password: 'abc' }, F.T[5], /minimal 4/);
  await ok('changePassword', { old: 'siswa123', password: 'baru1234' }, F.T[5]);
  await bad('login', { username: 'siswa5', password: 'siswa123' });
  F.T[5] = await tok('siswa5', 'baru1234');
});

await test('admin: reset password, nonaktifkan (sesi berjalan ikut ditolak), aktifkan lagi', async () => {
  const users = await ok('users', {}, F.A);
  const s4 = users.find((u) => u.username === 'siswa4');
  await ok('saveUser', Object.assign({}, s4, { password: 'reset999' }), F.A);
  await bad('login', { username: 'siswa4', password: 'siswa123' });
  F.T[4] = await tok('siswa4', 'reset999');
  await ok('bulkUsers', { ids: [s4.id], action: 'suspend' }, F.A);
  await bad('boot', {}, F.T[4], /dinonaktifkan/);
  await bad('login', { username: 'siswa4', password: 'reset999' }, null, /dinonaktifkan/);
  await ok('bulkUsers', { ids: [s4.id], action: 'activate' }, F.A);
  F.T[4] = await tok('siswa4', 'reset999');
  // admin tidak bisa menurunkan/menonaktifkan diri sendiri
  const me = users.find((u) => u.username === 'admin');
  await bad('saveUser', Object.assign({}, me, { role: 'teacher' }), F.A, /sendiri/);
  await bad('deleteUsers', { ids: [me.id] }, F.A, /sendiri/);
});

await test('pendaftaran mandiri: mati → ditolak; hidup → akun + token; username/NISN ganda ditolak', async () => {
  await bad('register', { username: 'baru1', password: 'abcd', name: 'Baru' }, null, /tidak diaktifkan/);
  await ok('saveSettings', { allow_register: true }, F.A);
  const r = await ok('register', { username: 'baru1', password: 'abcd', name: 'Siswa Baru', nisn: '9990001' });
  assert.equal(r.boot.user.role, 'student'); assert.ok(r.token);
  await bad('register', { username: 'baru1', password: 'abcd', name: 'X' }, null, /sudah digunakan/);
  await bad('register', { username: 'baru2', password: 'abcd', name: 'X', nisn: '9990001' }, null, /NISN/);
  await bad('register', { username: 'b!', password: 'abcd', name: 'X' }, null, /tidak valid/);
  await ok('saveSettings', { allow_register: false }, F.A);
});

await test('hak akses: siswa/guru lain tidak bisa aksi admin atau mengubah mapel orang lain', async () => {
  await bad('users', {}, F.T[1], /administrator/);
  await bad('saveSettings', { site_name: 'x' }, F.G, /administrator/);
  await bad('saveCourse', { id: F.c.id, fullname: 'Diubah', shortname: 'KKA' }, F.G2, /belum terdaftar|guru/);
  await bad('saveSection', { course_id: F.c.id, title: 'x' }, F.T[1], /guru/);
  await bad('deleteCourse', { id: F.c.id }, F.T[1], /guru/);
  await bad('saveCourse', { fullname: 'Siswa bikin', shortname: 'SB' }, F.T[1], /guru atau admin/);
  await bad('gradebook', { course_id: F.c.id }, F.T[1], /guru/);
  await bad('participants', { course_id: F.c2.id }, F.T[1], /belum terdaftar/);
  await bad('enrolUsers', { course_id: F.c.id, user_ids: [] }, F.G2);
  await bad('aksiNgawur', {}, F.A, /tidak dikenal/);
});

await test('mapel: topik & aktivitas (tambah, pindah, sembunyikan, duplikat), siswa tidak melihat yang tersembunyi', async () => {
  const G = F.G, cid = F.c.id;
  const pg = await ok('saveModule', { type: 'page', course_id: cid, section_id: F.secs[1].id, title: 'Materi 1', intro: '<p>x</p>', config: { body: '<p>isi panjang</p>' } }, G);
  const url = await ok('saveModule', { type: 'url', course_id: cid, section_id: F.secs[1].id, title: 'Tautan', config: { url: 'bebras.or.id' } }, G);
  await ok('saveModule', { type: 'label', course_id: cid, section_id: F.secs[1].id, title: '', intro: '<p>label</p>' }, G);
  const sec = await ok('saveSection', { course_id: cid, title: 'Topik baru' }, G);
  await ok('moveSection', { id: sec.id, dir: -1 }, G);
  await bad('deleteSection', { id: F.secs[0].id }, G, /pertama/);
  await ok('moveModule', { id: url.id, dir: -1 }, G);
  const dup = await ok('duplicateModule', { id: pg.id }, G);
  const t = await ok('toggleModule', { id: dup.id }, G); assert.equal(t.visible, false);
  const ts = await ok('toggleSection', { id: sec.id }, G); assert.equal(ts.visible, false);
  const teach = await ok('course', { id: cid }, G);
  const all = teach.sections.flatMap((s) => s.modules);
  assert.ok(all.find((m) => m.id === dup.id && m.title === 'Materi 1 (salinan)'));
  assert.equal(all.find((m) => m.id === pg.id).config.body, undefined, 'isi halaman tidak dikirim di daftar');
  assert.equal(all.find((m) => m.id === url.id).config.url, 'https://bebras.or.id');
  const order = teach.sections[1].modules.map((m) => m.title);
  assert.deepEqual(order.slice(0, 2), ['Tautan', 'Materi 1']);
  const stu = await ok('course', { id: cid }, F.T[1]);
  assert.ok(!stu.sections.flatMap((s) => s.modules).find((m) => m.id === dup.id));
  assert.ok(!stu.sections.find((s) => s.id === sec.id));
  await bad('module', { id: dup.id }, F.T[1], /tidak tersedia/);
  const mv = await ok('module', { id: pg.id }, F.T[1]);
  assert.equal(mv.module.config.body, '<p>isi panjang</p>'); assert.equal(mv.done, true);
  const d = await ok('dashboard', {}, F.T[1]);
  assert.ok(d.courses[0].progress.done >= 1);
  F.pageId = pg.id;
});

await test('mapel tersembunyi & daftar mandiri dengan kunci', async () => {
  const s6 = await ok('saveUser', { username: 'siswa6', password: 'siswa123', name: 'Siswa 6', role: 'student' }, F.A);
  const T6 = await tok('siswa6', 'siswa123');
  const cat = await ok('catalog', {}, T6);
  assert.ok(cat.courses.find((x) => x.id === F.c.id && x.selfEnrol));
  await bad('enrolSelf', { id: F.c.id, key: 'salah' }, T6, /salah/);
  await bad('enrolSelf', { id: F.c2.id, key: '' }, T6, /tidak membuka/);
  await ok('enrolSelf', { id: F.c.id, key: 'kunci1' }, T6);
  await ok('saveCourse', { id: F.c.id, fullname: 'Koding dan KA', shortname: 'KKA', visible: false, enrol_key: 'kunci1' }, F.G);
  await bad('course', { id: F.c.id }, T6, /disembunyikan/);
  await ok('saveCourse', { id: F.c.id, fullname: 'Koding dan KA', shortname: 'KKA', visible: true, enrol_key: 'kunci1' }, F.G);
  await ok('unenrol', { course_id: F.c.id, user_id: s6.id }, F.G);
  await bad('course', { id: F.c.id }, T6).catch(() => {});
  const c = await ok('course', { id: F.c.id }, T6); assert.equal(c.needEnrol, true);
  await bad('saveCourse', { fullname: 'Dobel', shortname: 'kka' }, F.G, /sudah dipakai/);
});

await test('Google Drive: pasangkan jembatan, unggah berkas materi, status, URL salah ditolak', async () => {
  const st0 = await ok('driveStatus', {}, F.A); assert.equal(st0.connected, false);
  const tiny = Buffer.from('%PDF-1.4 halo').toString('base64');
  await bad('saveModule', { type: 'file', course_id: F.c.id, section_id: F.secs[1].id, title: 'PDF', upload: { name: 'a.pdf', mime: 'application/pdf', data: tiny } }, F.G, /belum dihubungkan/);
  await bad('saveDrive', { url: 'https://example.com/x' }, F.A, /Apps Script/);
  await bad('saveDrive', { url: 'https://script.google.com/macros/s/AKfycbSALAH000000000000000000000/exec' }, F.A, /halaman web/);
  const { bridge } = await ctl('state');
  await bad('saveDrive', { url: bridge }, F.G, /administrator/);
  const r = await ok('saveDrive', { url: bridge }, F.A);
  assert.equal(r.connected, true);
  const st = await ok('driveStatus', {}, F.A); assert.equal(st.ok, true); assert.equal(st.account, 'guru@sekolah.test');
  assert.equal((await ok('settings')).drive, true);
  const m = await ok('saveModule', { type: 'file', course_id: F.c.id, section_id: F.secs[1].id, title: 'PDF', upload: { name: 'mat/eri.pdf', mime: 'application/pdf', data: 'data:application/pdf;base64,' + tiny } }, F.G);
  const mv = await ok('module', { id: m.id }, F.T[1]);
  assert.equal(mv.module.config.file.name, 'mat_eri.pdf'); assert.match(mv.module.config.file.url, /drive\.google\.com/);
  const big = Buffer.alloc(5 * 1048576 + 10).toString('base64');
  await bad('uploadImage', { name: 'x.png', mime: 'image/png', data: big }, F.G, /melebihi 5 MB/);
  await bad('uploadImage', { name: 'x.txt', mime: 'text/plain', data: tiny }, F.G, /gambar/);
  const img = await ok('uploadImage', { name: 'x.png', mime: 'image/png', data: tiny }, F.G);
  assert.ok(img.id && img.url);
  // jembatan dipasangkan ulang oleh pihak lain → ditolak
  await ctl('unpair');
  const st2 = await ok('driveStatus', {}, F.A); assert.equal(st2.ok, false);
  await ok('saveDrive', { url: bridge }, F.A);   // memasangkan lagi dengan rahasia yang sama
  assert.equal((await ok('driveStatus', {}, F.A)).ok, true);
});

await test('unggah bertahap: PowerPoint 7 MB per potongan → Drive utuh, jenis berkas dikenali, ref sekali pakai & milik sendiri', async () => {
  const { createHash, randomBytes } = await import('node:crypto');
  const as = await ok('saveModule', { type: 'assign', course_id: F.c.id, section_id: F.secs[1].id, title: 'Tugas Presentasi', config: { types: ['file'], max_files: 3 }, max_grade: 100 }, F.G);
  const bytes = randomBytes(7 * 1048576 + 12345), b64 = bytes.toString('base64'), sha = createHash('sha256').update(bytes).digest('hex');
  // iPad sering mengirim jenis berkas kosong → server menebak dari ekstensi
  const b = await ok('uploadBegin', { name: 'Presentasi Kelompok 1.pptx', mime: '', size: bytes.length, purpose: 'assign' }, F.T[1]);
  assert.equal(b.parts, Math.ceil(b64.length / b.part)); assert.equal(b.parts, 3);
  const piece = (i) => b64.slice(i * b.part, (i + 1) * b.part);
  await bad('uploadPart', { id: b.id, i: 0, data: piece(0).slice(1) }, F.T[1], /rusak/);
  await bad('uploadPart', { id: b.id, i: 0, data: '!' + piece(0).slice(1) }, F.T[1], /rusak/);
  await bad('uploadPart', { id: b.id, i: 3, data: piece(2) }, F.T[1], /tidak valid/);
  await bad('uploadPart', { id: b.id, i: 0, data: piece(0) }, F.T[2], /tidak ditemukan/);
  await ok('uploadPart', { id: b.id, i: 2, data: piece(2) }, F.T[1]);       // urutan acak & dikirim ulang tetap aman
  await ok('uploadPart', { id: b.id, i: 0, data: piece(0) }, F.T[1]);
  await bad('uploadEnd', { id: b.id }, F.T[1], /belum terkirim/);
  await ok('uploadPart', { id: b.id, i: 1, data: piece(1) }, F.T[1]);
  await ok('uploadPart', { id: b.id, i: 1, data: piece(1) }, F.T[1]);
  const e = await ok('uploadEnd', { id: b.id }, F.T[1]);
  assert.deepEqual(e, { ref: b.id, name: 'Presentasi Kelompok 1.pptx', size: bytes.length, mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
  assert.deepEqual(await ok('uploadEnd', { id: b.id }, F.T[1]), e, 'diulang → hasil sama, tidak mengunggah dua kali');
  await bad('submitAssign', { id: as.id, files: [{ ref: b.id }] }, F.T[2], /tidak ditemukan/);
  const s1 = await ok('submitAssign', { id: as.id, files: [{ ref: b.id }] }, F.T[1]);
  assert.equal(s1.files.length, 1); assert.equal(s1.files[0].name, 'Presentasi Kelompok 1.pptx');
  const st = await ctl('state'), df = st.drive.files.find((x) => x[0] === s1.files[0].id)[1];
  assert.equal(df.sha, sha, 'isi berkas di Drive sama persis'); assert.equal(df.folder, 'Tugas'); assert.equal(df.size, bytes.length);
  assert.equal(st.drive.files.filter((x) => x[1].sha === sha).length, 1, 'hanya satu salinan di Drive');
  await bad('submitAssign', { id: as.id, files: [{ ref: b.id }] }, F.T[1], /tidak ditemukan/);   // sekali pakai
  // .ppt lama (kecil, satu potongan) + kiriman tetap berisi berkas sebelumnya
  const small = Buffer.from('D0CF11E0 ppt lama');
  const b2 = await ok('uploadBegin', { name: 'materi.ppt', mime: 'application/octet-stream', size: small.length, purpose: 'assign' }, F.T[1]);
  assert.equal(b2.parts, 1);
  await ok('uploadPart', { id: b2.id, i: 0, data: small.toString('base64') }, F.T[1]);
  assert.equal((await ok('uploadEnd', { id: b2.id }, F.T[1])).mime, 'application/vnd.ms-powerpoint');
  const s2 = await ok('submitAssign', { id: as.id, files: [{ ref: b2.id }] }, F.T[1]);
  assert.deepEqual(s2.files.map((f) => f.name), ['Presentasi Kelompok 1.pptx', 'materi.ppt']);
  // dua permintaan "selesai" bersamaan (mis. koneksi ulang) → tetap satu berkas di Drive
  const dup = Buffer.from('slide ganda'), b5 = await ok('uploadBegin', { name: 'ganda.pptx', size: dup.length, purpose: 'assign' }, F.T[1]);
  await ok('uploadPart', { id: b5.id, i: 0, data: dup.toString('base64') }, F.T[1]);
  const both = await Promise.all([raw('uploadEnd', { id: b5.id }, F.T[1]), raw('uploadEnd', { id: b5.id }, F.T[1]), raw('uploadEnd', { id: b5.id }, F.T[1])]);
  assert.ok(both.some((r) => r.ok)); both.forEach((r) => assert.ok(r.ok || /^BUSY:/.test(r.error), r.error));
  assert.equal((await ok('uploadEnd', { id: b5.id }, F.T[1])).ref, b5.id);
  assert.equal((await ctl('state')).drive.files.filter((x) => x[1].name === 'ganda.pptx').length, 1, 'tidak tersimpan dua kali');
  // batas & hak
  await bad('uploadBegin', { name: 'besar.pptx', size: 25 * 1048576 + 1, purpose: 'assign' }, F.T[1], /melebihi 25 MB/);
  await bad('uploadBegin', { name: 'kosong.pptx', size: 0, purpose: 'assign' }, F.T[1], /kosong/);
  await bad('uploadBegin', { name: 'x.pptx', size: 10, purpose: 'material' }, F.T[1], /Hanya guru/);
  // ref tugas tidak bisa dipakai untuk materi (dan sebaliknya)
  const b3 = await ok('uploadBegin', { name: 'slide.pptx', size: 4, purpose: 'material' }, F.G);
  await ok('uploadPart', { id: b3.id, i: 0, data: Buffer.from('abcd').toString('base64') }, F.G);
  await ok('uploadEnd', { id: b3.id }, F.G);
  const mod = await ok('saveModule', { type: 'file', course_id: F.c.id, section_id: F.secs[1].id, title: 'Slide Bab 1', upload: { ref: b3.id } }, F.G);
  const mv = await ok('module', { id: mod.id }, F.G);
  assert.equal(mv.module.config.file.name, 'slide.pptx'); assert.match(mv.module.config.file.mime, /presentationml/);
  assert.equal((await ctl('state')).drive.files.find((x) => x[0] === mv.module.config.file.id)[1].folder, 'Materi');
  // unggahan yang tidak pernah dipakai dibersihkan setelah 24 jam (berkas Drive-nya dibuang)
  const b4 = await ok('uploadBegin', { name: 'lupa.pptx', size: 4, purpose: 'assign' }, F.T[3]);
  await ok('uploadPart', { id: b4.id, i: 0, data: Buffer.from('lupa').toString('base64') }, F.T[3]);
  const e4 = await ok('uploadEnd', { id: b4.id }, F.T[3]);
  const fid = (await ctl('state')).drive.files.find((x) => x[1].name === 'lupa.pptx')[0];
  await ctl('sql', { q: 'update lms.uploads set created_at = created_at - 2 * 86400000 where id = $1', p: [e4.ref] });
  await ok('uploadBegin', { name: 'baru.pptx', size: 4, purpose: 'assign' }, F.T[3]);
  assert.equal((await ctl('state')).drive.files.find((x) => x[0] === fid)[1].trashed, true);
  assert.equal((await ctl('sql', { q: 'select count(*)::int as n from lms.uploads where id = $1', p: [e4.ref] }))[0].n, 0);
  await ok('deleteModule', { id: as.id }, F.G); await ok('deleteModule', { id: mod.id }, F.G);
});

await test('tugas: kirim teks+berkas, ganti berkas (lama dibuang), dinilai → terkunci, terlambat ditolak', async () => {
  const G = F.G;
  const as = await ok('saveModule', { type: 'assign', course_id: F.c.id, section_id: F.secs[1].id, title: 'Tugas 1', config: { types: ['text', 'file'], max_files: 2, allow_late: false }, due_date: Date.now() + 864e5, max_grade: 100 }, G);
  const f = { name: 'jawab.docx', mime: 'application/msword', data: Buffer.from('isi').toString('base64') };
  await bad('submitAssign', { id: as.id, text: '' }, F.T[1], /kosong/);
  await bad('submitAssign', { id: as.id, text: 'x', files: [f, f, f] }, F.T[1], /Maksimal 2/);
  const s1 = await ok('submitAssign', { id: as.id, text: '<p>Jawaban</p>', files: [f] }, F.T[1]);
  assert.equal(s1.files.length, 1);
  const s2 = await ok('submitAssign', { id: as.id, text: '<p>Jawaban 2</p>', keep: [], files: [f] }, F.T[1]);
  assert.notEqual(s2.files[0].id, s1.files[0].id);
  const st = await ctl('state');
  assert.equal(st.drive.files.find((x) => x[0] === s1.files[0].id)[1].trashed, true, 'berkas lama dibuang ke sampah');
  await bad('submitAssign', { id: as.id, text: 'x' }, F.G, /Hanya siswa/);
  const users = await ok('users', {}, F.A), s1u = users.find((u) => u.username === 'siswa1');
  await bad('grade', { module_id: as.id, user_id: s1u.id, grade: 101 }, G, /antara 0 dan 100/);
  await bad('grade', { module_id: as.id, user_id: s1u.id, grade: 80 }, F.T[2], /guru/);
  const g = await ok('grade', { module_id: as.id, user_id: s1u.id, grade: 87.456, feedback: 'Bagus' }, G);
  assert.equal(g.grade, 87.46); assert.equal(g.graded_by, 'Bu Rina');
  await bad('submitAssign', { id: as.id, text: 'ubah' }, F.T[1], /sudah dinilai/);
  const mv = await ok('module', { id: as.id }, G);
  assert.equal(mv.summary.submitted, 1); assert.equal(mv.summary.need, 0);
  await clock(2 * 864e5);
  await bad('submitAssign', { id: as.id, text: 'telat' }, F.T[2], /berakhir/);
  await clock(0);
  const gb = await ok('gradebook', { course_id: F.c.id }, G);
  assert.equal(gb.grades[s1u.id][as.id], 87.46);
  const mg = await ok('myGrades', {}, F.T[1]);
  assert.equal(mg[0].items.find((i) => i.id === as.id).grade, 87.46);
  const nt = await ok('notifications', {}, F.T[1]);
  assert.ok(nt.find((n) => n.kind === 'grade'));
  F.assignId = as.id;
});

await test('forum: diskusi, balasan bertingkat, hak hapus', async () => {
  const fm = await ok('saveModule', { type: 'forum', course_id: F.c.id, section_id: F.secs[1].id, title: 'Forum', config: { teacher_only: false } }, F.G);
  const d = await ok('forumPost', { module_id: fm.id, subject: 'Tanya', message: '<p>Halo</p>' }, F.T[1]);
  const r1 = await ok('forumPost', { discussion_id: d.id, message: '<p>Balas</p>' }, F.T[2]);
  const r2 = await ok('forumPost', { discussion_id: d.id, parent_id: r1.id, message: '<p>Balas lagi</p>' }, F.T[1]);
  await bad('forumPost', { discussion_id: d.id, message: '' }, F.T[1], /kosong/);
  const disc = await ok('discussion', { id: d.id }, F.T[1]);
  assert.equal(disc.posts.length, 3);
  assert.equal(disc.posts.find((p) => p.id === d.id).canDelete, false, 'sudah dibalas orang lain');
  assert.equal(disc.posts.find((p) => p.id === r2.id).canDelete, true);
  await bad('deletePost', { id: d.id }, F.T[1], /sudah dibalas/);
  await bad('deletePost', { id: r1.id }, F.T[3], /tidak berhak/);
  await ok('deletePost', { id: r2.id }, F.T[1]);
  const x = await ok('deletePost', { id: d.id }, F.G);
  assert.equal(x.discussionDeleted, true);
  assert.equal((await ok('module', { id: fm.id }, F.T[1])).discussions.length, 0);
  await ok('saveModule', { id: fm.id, section_id: F.secs[1].id, title: 'Forum', config: { teacher_only: true } }, F.G);
  await bad('forumPost', { module_id: fm.id, subject: 's', message: 'm' }, F.T[1], /Hanya guru/);
});

await test('pengumuman: guru mapel, admin situs, IDOR edit pengumuman mapel lain ditolak', async () => {
  const a = await ok('saveAnnouncement', { course_id: F.c.id, title: 'Info', message: '<p>x</p>' }, F.G);
  await bad('saveAnnouncement', { title: 'Situs', message: 'x' }, F.G, /administrator/);
  const sa = await ok('saveAnnouncement', { title: 'Situs', message: 'x' }, F.A);
  const a2 = await ok('saveAnnouncement', { course_id: F.c2.id, title: 'JD', message: 'x' }, F.G2);
  await bad('saveAnnouncement', { id: a.id, course_id: F.c2.id, title: 'Diubah', message: 'x' }, F.G2, /belum terdaftar|guru/);
  await bad('saveAnnouncement', { id: sa.id, course_id: F.c2.id, title: 'Diubah', message: 'x' }, F.G2, /administrator/);
  const list = await ok('announcements', {}, F.T[1]);
  assert.ok(list.find((x) => x.id === a.id) && list.find((x) => x.id === sa.id) && !list.find((x) => x.id === a2.id));
  await ok('deleteAnnouncement', { id: a.id }, F.G);
});

await test('kuis: kunci & nomor opsi asli tidak terkirim; jawaban benar = 100; review sesuai pengaturan', async () => {
  const qid = await mkQuiz(F, { time_limit: 0, attempts: 2, shuffle: true, shuffle_options: true, review: true }, Q5);
  const st = await ok('startAttempt', { id: qid, session: 's1' }, F.T[1]);
  const txt = JSON.stringify(st);
  assert.ok(!/"answer"|"correct"/.test(txt), 'tidak ada kunci');
  st.questions.filter((q) => q.options.length).forEach((q) => assert.deepEqual(q.options.map((o) => o.i), q.options.map((o, k) => k)));
  const ans = rightAnswers(st, KEY5);
  const sv = await ok('saveAttempt', { id: st.attempt.id, answers: ans, session: 's1' }, F.T[1]);
  assert.ok(sv.saved);
  const again = await ok('startAttempt', { id: qid, session: 's1' }, F.T[1]);
  assert.equal(again.attempt.id, st.attempt.id);
  assert.deepEqual(again.attempt.answers, ans, 'jawaban kembali dalam nomor tampilan yang sama');
  await ok('finishAttempt', { id: st.attempt.id, answers: ans, session: 's1' }, F.T[1]);
  const rv = await ok('review', { id: st.attempt.id }, F.T[1]);
  assert.equal(rv.attempt.grade, 100); assert.equal(rv.showAnswers, true);
  assert.ok(rv.items.every((i) => i.fraction === 1));
  await bad('review', { id: st.attempt.id }, F.T[2], /tidak berhak/);
  // review dimatikan → siswa tidak menerima benar/salah/kunci; guru tetap
  await ok('saveModule', { id: qid, section_id: F.secs[1].id, title: 'Kuis', config: { time_limit: 0, attempts: 2, shuffle: true, shuffle_options: true, review: false }, max_grade: 100 }, F.G);
  const rv2 = await ok('review', { id: st.attempt.id }, F.T[1]);
  assert.equal(rv2.showAnswers, false);
  assert.ok(!/"correct"|"fraction"|"score"/.test(JSON.stringify(rv2.items)));
  const rvt = await ok('review', { id: st.attempt.id }, F.G);
  assert.equal(rvt.showAnswers, true); assert.ok(rvt.items[0].correct !== undefined);
  const qv = await ok('module', { id: qid }, F.T[1]);
  assert.equal(qv.grade, 100); assert.equal(qv.canAttempt, true);
  F.quizId = qid;
});

await test('kuis: kiriman buatan tidak bisa melebihi 100% (opsi diulang, larik di PG, soal di luar percobaan)', async () => {
  const qid = await mkQuiz(F, { time_limit: 0, attempts: 0, shuffle_options: true }, Q5);
  const st = await ok('startAttempt', { id: qid, session: 'z' }, F.T[2]);
  const ans = {};
  st.questions.forEach((q) => {
    if (q.type === 'multi') ans[q.id] = [0, 0, 1, 1, 2, 2, 3, 3, 1, 3, 1, 3];
    else if (q.type === 'mc') ans[q.id] = [0, 1, 2, 3];
    else if (q.type === 'tf') ans[q.id] = 'ya';
    else ans[q.id] = ['jakarta'];
  });
  ans.soal_palsu = 99; ans.__proto__ = 1;
  await ok('finishAttempt', { id: st.attempt.id, answers: ans, session: 'z' }, F.T[2]);
  const rv = await ok('review', { id: st.attempt.id }, F.G);
  assert.ok(rv.attempt.grade <= 100 && rv.attempt.grade < 50, 'nilai ' + rv.attempt.grade);
  assert.ok(rv.attempt.score <= rv.attempt.max_score);
  // siswa lain tidak bisa menyimpan/menyelesaikan percobaan milik orang lain
  const st3 = await ok('startAttempt', { id: qid, session: 'q' }, F.T[3]);
  await bad('saveAttempt', { id: st3.attempt.id, answers: {} }, F.T[2], /tidak ditemukan/);
  await bad('finishAttempt', { id: st3.attempt.id }, F.T[2], /tidak ditemukan/);
  await bad('deleteAttempt', { id: st3.attempt.id }, F.T[2], /guru/);
});

await test('kuis: batas percobaan, metode nilai, ambil N soal acak, pratinjau guru tidak dihitung', async () => {
  const qs = Array.from({ length: 10 }, (_, i) => ({ type: 'tf', text: 'S' + i, answer: i % 2 === 0, points: 1 }));
  const qid = await mkQuiz(F, { time_limit: 0, attempts: 2, grade_method: 'average', pick: 4 }, qs);
  const mv = await ok('module', { id: qid }, F.T[3]);
  assert.equal(mv.shownCount, 4); assert.equal(mv.questionCount, 10);
  const grades = [];
  for (let k = 0; k < 2; k++) {
    const st = await ok('startAttempt', { id: qid, session: 'a' }, F.T[3]);
    assert.equal(st.questions.length, 4);
    const ans = {}; st.questions.forEach((q, i) => { ans[q.id] = k === 0 ? Number(q.text.slice(1)) % 2 === 0 : i === 0 ? Number(q.text.slice(1)) % 2 === 0 : !(Number(q.text.slice(1)) % 2 === 0); });
    await ok('finishAttempt', { id: st.attempt.id, answers: ans, session: 'a' }, F.T[3]);
    grades.push((await ok('review', { id: st.attempt.id }, F.T[3])).attempt.grade);
  }
  assert.deepEqual(grades, [100, 25]);
  await bad('startAttempt', { id: qid, session: 'a' }, F.T[3], /semua kesempatan/);
  assert.equal((await ok('module', { id: qid }, F.T[3])).grade, 62.5);
  const pv = await ok('startAttempt', { id: qid }, F.G);
  assert.equal(pv.attempt.preview, true);
  await ok('finishAttempt', { id: pv.attempt.id, answers: {} }, F.G);
  const tv = await ok('module', { id: qid }, F.G);
  assert.equal(tv.attempts.length, 2, 'pratinjau guru tidak tampil di hasil');
  const users = await ok('users', {}, F.A), s3 = users.find((u) => u.username === 'siswa3');
  assert.equal((await ok('gradebook', { course_id: F.c.id }, F.G)).grades[s3.id][qid], 62.5);
});

await test('jam server: waktu berjalan dari laporan; terputus 20 menit tidak memotong waktu; keluar sengaja tetap dihitung', async () => {
  const qid = await mkQuiz(F, { time_limit: 30, attempts: 0 }, Q5);
  await clock(0);
  const st = await ok('startAttempt', { id: qid, session: 'c' }, F.T[4]);
  assert.equal(st.attempt.remaining, 30 * 60000);
  await clock(30000); await ok('saveAttempt', { id: st.attempt.id, session: 'c' }, F.T[4]);
  await clock(60000); let sv = await ok('saveAttempt', { id: st.attempt.id, session: 'c' }, F.T[4]);
  assert.ok(Math.abs(sv.remaining - 29 * 60000) < 2000, 'sisa ' + sv.remaining);
  await clock(60000 + 20 * 60000);                          // internet putus 20 menit
  sv = await ok('saveAttempt', { id: st.attempt.id, session: 'c', net_lost: true }, F.T[4]);
  // hanya 1 interval laporan (30 dtk) yang dihitung, sisanya dijeda — sama dengan v2.6
  assert.ok(Math.abs(sv.remaining - 28.5 * 60000) < 2000, 'jeda: sisa ' + sv.remaining);
  const rows = await sqlq('select pause_count, pause_ms from lms.attempts where id = $1', [st.attempt.id]);
  assert.equal(rows[0].pause_count, 1); assert.ok(rows[0].pause_ms > 19 * 60000);
  await ok('leaveAttempt', { id: st.attempt.id, session: 'c' }, F.T[4]);   // menutup halaman dengan sengaja
  await clock(60000 + 20 * 60000 + 10 * 60000);
  const re = await ok('startAttempt', { id: qid, session: 'c' }, F.T[4]);
  assert.ok(Math.abs(re.attempt.remaining - 18.5 * 60000) < 3000, 'keluar sengaja: sisa ' + re.attempt.remaining);
  // dasbor menawarkan "lanjutkan"
  const b = await ok('boot', {}, F.T[4]);
  assert.ok(b.openQuizzes.find((q) => q.id === qid));
  // waktu habis → kiriman terlambat tidak diterima, dinilai dari jawaban tersimpan terakhir
  const saved = rightAnswers(re, KEY5);
  await ok('saveAttempt', { id: re.attempt.id, session: 'c', answers: saved }, F.T[4]);
  await ok('leaveAttempt', { id: re.attempt.id, session: 'c' }, F.T[4]);
  await clock(60000 + 20 * 60000 + 10 * 60000 + 21 * 60000);
  const fin = await ok('finishAttempt', { id: re.attempt.id, session: 'c', answers: {} }, F.T[4]);
  const rv = await ok('review', { id: fin.id }, F.G);
  assert.equal(rv.attempt.grade, 100, 'pakai jawaban tersimpan, bukan kiriman terlambat');
  assert.ok(rv.attempt.time_used <= 30 * 60000);
  await clock(0);
});

await test('kuis tanpa jeda: tenggat dari waktu mulai; lewat 90 dtk → dikirim otomatis saat dibuka', async () => {
  const qid = await mkQuiz(F, { time_limit: 5, attempts: 0, pause_offline: false }, Q5);
  await clock(0);
  const st = await ok('startAttempt', { id: qid, session: 'n' }, F.T[5]);
  assert.ok(st.attempt.deadline > 0 && st.attempt.remaining === undefined);
  await clock(5 * 60000 + 120000);
  const r = await ok('startAttempt', { id: qid, session: 'n' }, F.T[5]);
  assert.equal(r.finished, true);
  await clock(0);
});

await test('ujian: token wajib, pelanggaran dihitung & mengunci, kunci dibuka guru, log hanya untuk guru', async () => {
  const qid = await mkQuiz(F, { time_limit: 60, attempts: 0, exam: true, exam_token: 'kka25', exam_max: 3, exam_action: 'lock' }, Q5);
  const mv = await ok('module', { id: qid }, F.T[1]);
  assert.equal(mv.module.config.exam_token, undefined, 'token tidak dikirim ke siswa');
  assert.equal(mv.module.config.has_token, true);
  assert.equal((await ok('module', { id: qid }, F.G)).module.config.exam_token, 'KKA25');
  assert.equal((await ok('startAttempt', { id: qid, session: 'e1' }, F.T[1])).need_token, true);
  await bad('startAttempt', { id: qid, session: 'e1', token: 'SALAH' }, F.T[1], /Token ujian salah/);
  const st = await ok('startAttempt', { id: qid, session: 'e1', token: 'kka 25' }, F.T[1]);
  // halaman lain LMS terkunci selama ujian
  await bad('dashboard', {}, F.T[1], /sedang mengikuti ujian/);
  const e1 = await raw('course', { id: F.c.id }, F.T[1]);
  assert.match(e1.error, /^EXAM:/);
  await ok('module', { id: qid }, F.T[1]);
  let ev = await ok('examEvent', { id: st.attempt.id, session: 'e1', events: [{ type: 'hidden' }, { type: 'hidden' }, { type: 'bogus' }] }, F.T[1]);
  assert.equal(ev.violations, 1, 'dobel dalam 2 detik dihitung sekali; jenis tak dikenal diabaikan');
  ev = await ok('examEvent', { id: st.attempt.id, session: 'e1', events: [{ type: 'copy', t: Date.now() - 10000 }, { type: 'fullscreen' }] }, F.T[1]);
  assert.equal(ev.locked, true); assert.equal(ev.strikes, 3);
  const ans = rightAnswers(st, KEY5);
  await ok('saveAttempt', { id: st.attempt.id, session: 'e1', answers: ans }, F.T[1]);
  const t1 = await sqlq('select answers from lms.attempts where id = $1', [st.attempt.id]);
  assert.deepEqual(t1[0].answers, {}, 'jawaban tidak berubah saat terkunci');
  await bad('finishAttempt', { id: st.attempt.id, session: 'e1', answers: ans }, F.T[1], /dikunci/);
  await bad('unlockAttempt', { id: st.attempt.id }, F.T[1], /guru|ujian/);
  await ok('unlockAttempt', { id: st.attempt.id }, F.G);
  const tv = await ok('module', { id: qid }, F.G);
  const row = tv.attempts.find((a) => a.id === st.attempt.id);
  assert.ok(row.vlog.find((x) => x.type === 'lock') && row.vlog.find((x) => x.type === 'unlock'));
  assert.equal(row.locked, false); assert.equal(row.strikes, 0);
  assert.ok(!(await ok('module', { id: qid }, F.T[1])).attempts[0].vlog, 'log tidak dikirim ke siswa');
  // satu perangkat: perangkat kedua mengambil alih, perangkat lama ditendang
  const st2 = await ok('startAttempt', { id: qid, session: 'e2' }, F.T[1]);
  assert.equal(st2.attempt.id, st.attempt.id);
  assert.equal((await ok('saveAttempt', { id: st.attempt.id, session: 'e1' }, F.T[1])).kicked, true);
  await ok('finishAttempt', { id: st.attempt.id, session: 'e2', answers: rightAnswers(st2, KEY5) }, F.T[1]);
  await ok('dashboard', {}, F.T[1]);     // kunci halaman lepas setelah selesai
  F.examId = qid;
});

await test('ujian: "siswa hanya melihat nilai" — soal, jawaban & kunci tidak dikirim ke siswa; guru tetap lengkap', async () => {
  const qid = await mkQuiz(F, { time_limit: 60, attempts: 0, exam: true, exam_max: 5, review: true, grade_only: true }, Q5);
  const mv = await ok('module', { id: qid }, F.T[3]);
  assert.equal(mv.exam.gradeOnly, true);
  const st = await ok('startAttempt', { id: qid, session: 'g' }, F.T[3]);
  await ok('finishAttempt', { id: st.attempt.id, session: 'g', answers: rightAnswers(st, KEY5) }, F.T[3]);
  const rv = await ok('review', { id: st.attempt.id }, F.T[3]);
  assert.equal(rv.gradeOnly, true); assert.equal(rv.showAnswers, false); assert.deepEqual(rv.items, []);
  assert.equal(rv.attempt.grade, 100);
  const txt = JSON.stringify(rv);
  ['Ibukota?', 'Pilih genap', 'Bumi bulat', 'Jakarta', '"correct"', '"response"'].forEach((w) => assert.ok(txt.indexOf(w) < 0, 'bocor: ' + w));
  const tv = await ok('review', { id: st.attempt.id }, F.G);
  assert.equal(tv.gradeOnly, true); assert.equal(tv.showAnswers, true); assert.equal(tv.items.length, 5);
  assert.ok(tv.items.every((i) => i.correct !== undefined));
  assert.equal((await ok('myGrades', {}, F.T[3]))[0].items.find((i) => i.id === qid).grade, 100, 'nilai tetap tampil di Nilai saya');
  // dimatikan lagi → siswa kembali melihat soal & jawabannya (kunci mengikuti "Tampilkan kunci jawaban")
  await ok('saveModule', { id: qid, section_id: F.secs[1].id, title: 'Ujian', config: { time_limit: 60, attempts: 0, exam: true, exam_max: 5, review: false, grade_only: false }, max_grade: 100 }, F.G);
  const rv2 = await ok('review', { id: st.attempt.id }, F.T[3]);
  assert.equal(rv2.gradeOnly, false); assert.equal(rv2.items.length, 5); assert.ok(!/"correct"/.test(JSON.stringify(rv2.items)));
  // kuis biasa tidak memakai pengaturan ini walau dikirim
  await ok('saveModule', { id: qid, section_id: F.secs[1].id, title: 'Ujian', config: { time_limit: 60, attempts: 0, exam: true, grade_only: true }, max_grade: 100 }, F.G);
  F.gradeOnlyExam = qid; F.gradeOnlyAtt = st.attempt.id;
});

await test('ujian: aksi "kirim otomatis" saat batas pelanggaran tercapai', async () => {
  const qid = await mkQuiz(F, { time_limit: 60, attempts: 0, exam: true, exam_max: 2, exam_action: 'submit' }, Q5);
  const st = await ok('startAttempt', { id: qid, session: 'k' }, F.T[2]);
  const r = await ok('examEvent', { id: st.attempt.id, session: 'k', events: [{ type: 'blur' }, { type: 'split' }] }, F.T[2]);
  assert.equal(r.finished, true); assert.equal(r.auto, true);
  const rv = await ok('review', { id: st.attempt.id }, F.G);
  assert.equal(rv.attempt.status, 'finished');
});

await test('ujian: terputus SENDIRIAN saat peserta lain online → waktu tetap dihitung + pelanggaran; gangguan BERSAMA → dijeda', async () => {
  const qid = await mkQuiz(F, { time_limit: 60, attempts: 0, exam: true, exam_max: 10, exam_action: 'log' }, Q5);
  const who = [1, 2, 3, 4];
  const att = {};
  let t = 0;
  await clock(t);
  for (const i of who) att[i] = (await ok('startAttempt', { id: qid, session: 'x' + i }, F.T[i])).attempt.id;
  const beat = async (list) => { for (const i of list) await ok('saveAttempt', { id: att[i], session: 'x' + i }, F.T[i]); };
  for (let k = 0; k < 3; k++) { t += 30000; await clock(t); await beat(who); }
  // siswa 1 memutus Wi-Fi 6 menit, yang lain tetap online
  for (let k = 0; k < 12; k++) { t += 30000; await clock(t); await beat([2, 3, 4]); }
  t += 5000; await clock(t);
  const r1 = await ok('saveAttempt', { id: att[1], session: 'x1' }, F.T[1]);
  assert.ok(r1.violations >= 1, 'terputus sendirian = pelanggaran');
  assert.ok(r1.remaining < 60 * 60000 - 6 * 60000, 'waktu terputus sendirian tetap dihitung: sisa ' + r1.remaining);
  const log1 = (await sqlq('select vlog from lms.attempts where id = $1', [att[1]]))[0].vlog;
  assert.ok(log1.find((x) => x.type === 'offline'));
  // listrik lab padam: semua terputus 20 menit
  t += 25000; await clock(t); await beat(who);
  const before = {};
  for (const i of who) before[i] = (await sqlq('select time_used from lms.attempts where id = $1', [att[i]]))[0].time_used;
  t += 20 * 60000; await clock(t);
  for (const i of who) {
    const r = await ok('saveAttempt', { id: att[i], session: 'x' + i }, F.T[i]);
    const tu = (await sqlq('select time_used, violations from lms.attempts where id = $1', [att[i]]))[0];
    assert.ok(tu.time_used - before[i] < 2 * 60000, 'siswa ' + i + ': gangguan bersama tidak memotong waktu (' + (tu.time_used - before[i]) + ' ms)');
    assert.equal(r.violations, i === 1 ? 1 : 0, 'siswa ' + i + ' tidak mendapat pelanggaran karena gangguan bersama');
  }
  const log2 = (await sqlq('select vlog from lms.attempts where id = $1', [att[2]]))[0].vlog;
  assert.ok(log2.find((x) => x.type === 'outage' || x.type === 'pause'));
  // guru mengakhiri percobaan yang masih terbuka; siswa langsung bisa membuka halaman lain lagi
  await bad('endAttempt', { id: att[2] }, F.G2, /belum terdaftar|guru/);
  for (const i of who) await ok('endAttempt', { id: att[i] }, F.G);
  await ok('dashboard', {}, F.T[3]);
  await clock(0);
});

await test('dasbor, kalender, notifikasi, pencarian, katalog, buku nilai untuk setiap peran', async () => {
  const d = await ok('dashboard', {}, F.G);
  assert.ok(d.stats.courses >= 1 && d.stats.students === 5);
  const da = await ok('dashboard', {}, F.A);
  assert.ok(da.stats.users >= 9);
  const ds = await ok('dashboard', {}, F.T[3]);
  assert.ok(ds.stats.myCourses === 1);
  const cal = await ok('calendar', {}, F.T[1]);
  assert.ok(cal.events.find((e) => e.module_id === F.assignId));
  const s = await ok('search', { q: 'kuis' }, F.T[1]);
  assert.ok(s.modules.length >= 1 && s.users.length === 0);
  const sa = await ok('search', { q: 'siswa' }, F.A);
  assert.ok(sa.users.length >= 5);
  const gb = await ok('gradebook', { course_id: F.c.id }, F.G);
  assert.equal(gb.students.length, 5);
  const ov = await ok('adminOverview', {}, F.A);
  assert.ok(ov.counts.attempts >= 5 && ov.counts.activated >= 8);
  const ac = await ok('allCourses', {}, F.A);
  assert.equal(ac.length, 2);
  const cands = await ok('enrolCandidates', { course_id: F.c.id }, F.G);
  assert.ok(cands.users.find((u) => u.username === 'guru2'));
});

await test('visibilitas: semua / tidak ada / hanya siswa terpilih / semua kecuali siswa terpilih (aktivitas)', async () => {
  const ids = {}; (await ok('users', {}, F.A)).forEach((u) => { ids[u.username] = u.id; });
  const [s1, s2, s3] = [ids.siswa1, ids.siswa2, ids.siswa3];
  const as = await ok('saveModule', { type: 'assign', course_id: F.c.id, section_id: F.secs[1].id, title: 'Tugas Rahasia Khusus', config: { types: ['text'] }, max_grade: 100, due_date: Date.now() + 2 * 864e5 }, F.G);
  const inCourse = async (i, id) => (await ok('course', { id: F.c.id }, F.T[i])).sections.some((s) => s.modules.some((m) => m.id === id));
  const has = (x, id) => JSON.stringify(x).indexOf(id) >= 0;
  for (const i of [1, 2, 3, 4, 5]) assert.equal(await inCourse(i, as.id), true, 'awal: semua siswa melihat');
  // hanya siswa terpilih (yang bukan siswa mapel & ganda dibuang)
  let r = await ok('setAccess', { kind: 'module', id: as.id, mode: 'only', users: [s1, s2, s2, 'bukan-siswa', F.guru.id] }, F.G);
  assert.deepEqual(r, { visible: true, access: { mode: 'only', users: [s1, s2] } });
  assert.equal(await inCourse(1, as.id), true); assert.equal(await inCourse(2, as.id), true);
  for (const i of [3, 4, 5]) assert.equal(await inCourse(i, as.id), false, 'siswa' + i + ' tidak boleh melihat');
  await bad('module', { id: as.id }, F.T[3], /tidak tersedia/);
  await bad('submitAssign', { id: as.id, text: 'x' }, F.T[3], /tidak tersedia/);
  await ok('submitAssign', { id: as.id, text: 'jawaban s1' }, F.T[1]);
  assert.equal((await ok('module', { id: as.id }, F.T[1])).module.access, undefined, 'siswa tidak menerima daftar siswa lain');
  assert.ok(!has(await ok('search', { q: 'Rahasia Khusus' }, F.T[3]), as.id)); assert.ok(has(await ok('search', { q: 'Rahasia Khusus' }, F.T[2]), as.id));
  assert.ok(!has(await ok('calendar', {}, F.T[3]), as.id)); assert.ok(has(await ok('calendar', {}, F.T[2]), as.id));
  assert.ok(!has(await ok('notifications', {}, F.T[3]), as.id)); assert.ok(has(await ok('notifications', {}, F.T[2]), as.id));
  assert.ok(!has(await ok('dashboard', {}, F.T[3]), as.id)); assert.ok(has(await ok('dashboard', {}, F.T[2]), as.id));
  assert.ok(!has(await ok('myGrades', {}, F.T[3]), as.id)); assert.ok(has(await ok('myGrades', {}, F.T[2]), as.id));
  // guru: status di halaman mapel & aktivitas, daftar kiriman hanya siswa yang dituju, buku nilai menandai yang tidak dituju
  const tc = (await ok('course', { id: F.c.id }, F.G)).sections[1].modules.find((m) => m.id === as.id);
  assert.deepEqual(tc.access, { mode: 'only', users: [s1, s2] });
  const tv = await ok('module', { id: as.id }, F.G);
  assert.deepEqual(tv.rows.map((x) => x.user.id), [s1, s2]); assert.equal(tv.summary.participants, 2);
  const gb = await ok('gradebook', { course_id: F.c.id }, F.G), gi = gb.items.find((i) => i.id === as.id);
  assert.deepEqual(gi.na.slice().sort(), [ids.siswa3, ids.siswa4, ids.siswa5].sort());
  // kuis terbatas: jumlah peserta mengikuti siswa yang dituju
  const qz = await mkQuiz(F, { time_limit: 0, attempts: 0 }, [{ type: 'tf', text: 'Benar?', answer: true }]);
  await ok('setAccess', { kind: 'module', id: qz, mode: 'only', users: [s1, s2] }, F.G);
  assert.equal((await ok('module', { id: qz }, F.G)).summary.students, 2);
  await bad('startAttempt', { id: qz, session: 'x' }, F.T[4], /tidak tersedia/);
  // semua kecuali siswa terpilih: siswa1 sudah mengirim → tetap tampil di daftar guru
  r = await ok('setAccess', { kind: 'module', id: as.id, mode: 'except', users: [s1] }, F.G);
  assert.deepEqual(r.access, { mode: 'except', users: [s1] });
  assert.equal(await inCourse(1, as.id), false); for (const i of [2, 3, 4, 5]) assert.equal(await inCourse(i, as.id), true);
  assert.equal((await ok('module', { id: as.id }, F.G)).rows.length, 5, 'siswa yang sudah mengirim tetap terlihat oleh guru');
  // sembunyikan & tampilkan sakelar lama tidak menghapus daftar; duplikat ikut membawa pembatasan
  await ok('toggleModule', { id: as.id }, F.G); assert.equal(await inCourse(2, as.id), false);
  await ok('toggleModule', { id: as.id }, F.G); assert.equal(await inCourse(2, as.id), true); assert.equal(await inCourse(1, as.id), false);
  const dup = await ok('duplicateModule', { id: as.id }, F.G);
  assert.equal(await inCourse(1, dup.id), false); assert.equal(await inCourse(2, dup.id), true);
  // tidak ada siswa
  r = await ok('setAccess', { kind: 'module', id: as.id, mode: 'none' }, F.G);
  assert.deepEqual(r, { visible: false, access: null });
  for (const i of [1, 2, 3]) assert.equal(await inCourse(i, as.id), false);
  // semua siswa
  r = await ok('setAccess', { kind: 'module', id: as.id, mode: 'all' }, F.G);
  assert.deepEqual(r, { visible: true, access: null });
  for (const i of [1, 2, 3, 4, 5]) assert.equal(await inCourse(i, as.id), true);
  assert.equal((await ok('gradebook', { course_id: F.c.id }, F.G)).items.find((i) => i.id === as.id).na, undefined);
  // penolakan
  await bad('setAccess', { kind: 'module', id: as.id, mode: 'only', users: [] }, F.G, /minimal satu siswa/);
  await bad('setAccess', { kind: 'module', id: as.id, mode: 'only', users: ['bukan-siswa'] }, F.G, /minimal satu siswa/);
  await bad('setAccess', { kind: 'module', id: as.id, mode: 'acak' }, F.G, /tidak valid/);
  await bad('setAccess', { kind: 'module', id: as.id, mode: 'all' }, F.T[1], /guru/);
  await bad('setAccess', { kind: 'module', id: as.id, mode: 'all' }, F.G2, /guru|terdaftar|akses/i);
  for (const id of [as.id, dup.id, qz]) await ok('deleteModule', { id }, F.G);
});

await test('visibilitas topik: hanya / kecuali siswa terpilih berlaku untuk seluruh isinya', async () => {
  const ids = {}; (await ok('users', {}, F.A)).forEach((u) => { ids[u.username] = u.id; });
  const sec = await ok('saveSection', { course_id: F.c.id, title: 'Topik Remedial' }, F.G);
  const pg = await ok('saveModule', { type: 'page', course_id: F.c.id, section_id: sec.id, title: 'Materi Remedial', config: { body: '<p>isi</p>' } }, F.G);
  const view = async (i) => (await ok('course', { id: F.c.id }, F.T[i])).sections.find((s) => s.id === sec.id);
  await ok('setAccess', { kind: 'section', id: sec.id, mode: 'only', users: [ids.siswa4] }, F.G);
  assert.ok(await view(4)); assert.equal((await view(4)).modules[0].id, pg.id);
  assert.equal(await view(1), undefined); await bad('module', { id: pg.id }, F.T[1], /tidak tersedia/);
  assert.equal((await ok('course', { id: F.c.id }, F.G)).sections.find((s) => s.id === sec.id).access.mode, 'only');
  assert.equal((await ok('course', { id: F.c.id }, F.T[4])).sections.find((s) => s.id === sec.id).access, undefined);
  await ok('setAccess', { kind: 'section', id: sec.id, mode: 'except', users: [ids.siswa4] }, F.G);
  assert.equal(await view(4), undefined); assert.ok(await view(1)); await ok('module', { id: pg.id }, F.T[1]);
  // aktivitas di dalam topik terbatas: keduanya harus terpenuhi
  await ok('setAccess', { kind: 'module', id: pg.id, mode: 'only', users: [ids.siswa1] }, F.G);
  await ok('module', { id: pg.id }, F.T[1]); await bad('module', { id: pg.id }, F.T[2], /tidak tersedia/);
  await ok('setAccess', { kind: 'section', id: sec.id, mode: 'none' }, F.G);
  assert.equal(await view(1), undefined);
  await ok('setAccess', { kind: 'section', id: sec.id, mode: 'all' }, F.G);
  assert.ok(await view(2)); assert.equal((await view(2)).modules.length, 0, 'aktivitas tetap hanya untuk siswa1');
  await ok('deleteSection', { id: sec.id }, F.G);
});

await test('impor siswa Excel oleh guru: NISN dikenali, ganda di berkas dilewati, password min. 4', async () => {
  const r = await ok('importToCourse', { course_id: F.c2.id, rows: [
    { name: 'Siswa 1', nisn: '001001' },                         // sudah ada (NISN) → didaftarkan
    { name: 'Baru A', username: 'baru.a', password: 'abcd', nisn: '7770001' },
    { name: 'Baru A lagi', username: 'baru.a2', nisn: '7770001' },   // NISN ganda dalam berkas
    { name: 'Pendek', username: 'pendek', password: 'ab' },
    { name: 'Tanpa' }
  ] }, F.G2);
  assert.equal(r.created, 1); assert.equal(r.enrolled, 2); assert.equal(r.skipped.length, 3);
  const T = await tok('baru.a', 'abcd');
  assert.equal((await ok('myCourses', {}, T))[0].id, F.c2.id);
  await ok('saveSettings', { teacher_import: false }, F.A);
  const r2 = await ok('importToCourse', { course_id: F.c2.id, rows: [{ name: 'Baru B', username: 'baru.b', password: 'abcd' }] }, F.G2);
  assert.equal(r2.created, 0); assert.match(r2.skipped[0].reason, /belum ada/);
  await ok('saveSettings', { teacher_import: true }, F.A);
});

await test('hapus pengguna: data ikut terhapus & akun Supabase Auth dihapus', async () => {
  const users = await ok('users', {}, F.A), u = users.find((x) => x.username === 'baru.a');
  const before = (await ctl('state')).authUsers;
  const r = await ok('deleteUsers', { ids: [u.id] }, F.A);
  assert.equal(r.deleted, 1);
  assert.equal((await ctl('state')).authUsers, before - 1);
  await bad('login', { username: 'baru.a', password: 'abcd' });
  const left = await sqlq('select count(*)::int n from lms.enrolments where user_id = $1', [u.id]);
  assert.equal(left[0].n, 0);
});

await test('hapus mapel: semua isi (aktivitas, soal, percobaan, kiriman) ikut terhapus', async () => {
  const c = await ok('saveCourse', { fullname: 'Sementara', shortname: 'TMP', sections: 1 }, F.G);
  const pg = await ok('course', { id: c.id }, F.G);
  const q = await ok('saveModule', { type: 'quiz', course_id: c.id, section_id: pg.sections[0].id, title: 'Q', config: {} }, F.G);
  await ok('saveQuestion', { module_id: q.id, type: 'tf', text: 'x', answer: true }, F.G);
  await bad('deleteCourse', { id: c.id }, F.G2, /belum terdaftar|guru/);
  await ok('deleteCourse', { id: c.id }, F.G);
  const n = await sqlq('select (select count(*) from lms.modules where course_id = $1)::int + (select count(*) from lms.questions where module_id = $2)::int as n', [c.id, q.id]);
  assert.equal(n[0].n, 0);
});

await test('bersamaan: 20 simpan jawaban paralel pada satu percobaan tidak merusak data', async () => {
  const qid = await mkQuiz(F, { time_limit: 30, attempts: 0 }, Q5);
  const st = await ok('startAttempt', { id: qid, session: 'p' }, F.T[5]);
  const ans = rightAnswers(st, KEY5);
  const res = await Promise.all(Array.from({ length: 20 }, () => raw('saveAttempt', { id: st.attempt.id, session: 'p', answers: ans }, F.T[5])));
  assert.ok(res.every((r) => r.ok), JSON.stringify(res.find((r) => !r.ok)));
  const starts = await Promise.all(Array.from({ length: 5 }, () => raw('startAttempt', { id: qid, session: 'p' }, F.T[5])));
  assert.ok(starts.every((r) => r.ok && r.data.attempt.id === st.attempt.id), 'tidak ada percobaan ganda');
  const n = await sqlq('select count(*)::int n from lms.attempts where module_id = $1', [qid]);
  assert.equal(n[0].n, 1);
});

await test('migrasi dari Google Sheets lama: semua data pindah, password lama tetap berlaku', async () => {
  const old = buildOldSheets();
  await ctl('sheets', { tabs: old.tabs });
  const A = await tok('admin', 'admin123');
  const b0 = await ok('migrateBegin', {}, A);
  assert.equal(b0.needForce, true, 'server berisi data → minta konfirmasi');
  const b = await ok('migrateBegin', { force: true }, A);
  assert.ok(b.key && b.tables.indexOf('Users') >= 0 && b.tables.indexOf('Sessions') < 0);
  await bad('boot', {}, A, /tidak ditemukan|berakhir/);         // akun lama di Supabase sudah dihapus
  for (const t of b.tables) {
    let off = 0;
    for (;;) { const x = await ok('migrateStep', { key: b.key, table: t, offset: off }); off = x.next; if (x.done) break; }
  }
  await bad('migrateStep', { key: 'salah', table: 'Users', offset: 0 }, null, /berakhir/);
  const e = await ok('migrateEnd', { key: b.key });
  assert.equal(e.counts.Users, old.tabs.Users.rows.length);
  assert.equal(e.counts.Attempts, 1); assert.equal(e.counts.Questions, old.tabs.Questions.rows.length);
  await bad('migrateEnd', { key: b.key }, null, /berakhir/);
  assert.equal((await ctl('state')).authUsers, 0, 'akun Auth lama dihapus');
  assert.ok((await ok('driveStatus', {}, await tok('admin', 'admin123'))).connected, 'jembatan Drive tetap terhubung');
  // password lama (hash Apps Script) tetap berlaku; akun Auth dibuat saat login pertama
  await bad('login', { username: 'guru', password: 'guru123' });
  const G = await tok('guru', 'guruBaru99');
  const S1 = await tok('siswa1', 'siswa123');
  await tok('siswa.nisn', '0012345678');
  assert.equal((await ctl('state')).authUsers, 4);
  const c = await ok('course', { id: old.kkaId }, S1);
  assert.equal(c.course.shortname, 'KKA-X');
  const q = await ok('module', { id: old.quizId }, S1);
  assert.equal(q.attempts.length, 1); assert.equal(q.attempts[0].grade, old.oldGrade);
  const rv = await ok('review', { id: old.attemptId }, S1);
  assert.equal(rv.attempt.grade, old.oldGrade);
  const gt = await ok('module', { id: old.quizId }, G);
  assert.equal(gt.attempts.length, 1);
  // kuis lama bisa dikerjakan lagi di server baru (percobaan ke-2)
  const st = await ok('startAttempt', { id: old.quizId, session: 'm' }, S1);
  await ok('finishAttempt', { id: st.attempt.id, answers: {}, session: 'm' }, S1);
  const sets = await ok('settings');
  assert.equal(sets.school_name, 'SMKN 1 Murung Pudak');
});

console.log('\n' + passed + ' lulus, ' + failed + ' gagal' + (fails.length ? ':\n  - ' + fails.join('\n  - ') : ''));
process.exit(failed ? 1 : 0);
