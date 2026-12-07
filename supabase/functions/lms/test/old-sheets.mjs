// Membuat isi "Google Sheets" LMS lama yang asli: menjalankan Code.gs v2.6 (backend Apps Script lama)
// di Node dengan simulasi Apps Script dari demo, mengisi data contoh + aktivitas siswa, lalu
// mengembalikan isi setiap tab (header + baris teks) persis seperti yang dibaca Drive.gs.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

export function buildOldSheets() {
  const store = {};
  const ctx = {
    console, setTimeout, clearTimeout, Date, Math, JSON, URL, Response, Promise, TextEncoder, TextDecoder, crypto, atob, btoa, Uint8Array, Array, Object, String, Number, Error,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    location: { reload() {} }
  };
  ctx.window = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(REPO, 'assets/js/demo-backend.js'), 'utf8'), ctx);
  vm.runInContext(readFileSync(join(REPO, 'assets/demo/Code.gs'), 'utf8') + '\n;ensureSetup_(true);isiDataContoh();', ctx);
  const call = (action, token, payload) => {
    vm.runInContext('DB.reset()', ctx);
    const out = ctx.handle_(action, token, payload || {});
    if (!out.ok) throw new Error(action + ': ' + out.error);
    return out.data;
  };
  // aktivitas di LMS lama: siswa1 mengerjakan kuis 1 sampai selesai, admin mengganti password guru
  const adm = call('login', '', { username: 'admin', password: 'admin123' }).token;
  const s1 = call('login', '', { username: 'siswa1', password: 'siswa123' }).token;
  const courses = call('myCourses', s1, {});
  const kka = courses.find((c) => c.shortname === 'KKA-X');
  const page = call('course', s1, { id: kka.id });
  const quiz = page.sections.flatMap((s) => s.modules).find((m) => m.type === 'quiz' && /Kuis 1/.test(m.title));
  const st = call('startAttempt', s1, { id: quiz.id, session: 'x' });
  const answers = {};
  st.questions.forEach((q) => { if (q.type === 'tf') answers[q.id] = false; if (q.type === 'short') answers[q.id] = 'Flowchart'; });
  call('finishAttempt', s1, { id: st.attempt.id, answers, session: 'x' });
  const users = call('users', adm, {});
  const guru = users.find((u) => u.username === 'guru');
  call('saveUser', adm, Object.assign({}, guru, { password: 'guruBaru99' }));
  call('saveUser', adm, { username: 'siswa.nisn', password: '0012345678', name: 'Siswa NISN', role: 'student', nisn: '0012345678', kelas: 'X TJKT 2' });
  vm.runInContext('DB.reset()', ctx);
  const tabs = {};
  for (const name of Object.keys(vm.runInContext('SCHEMA', ctx))) {
    const cols = vm.runInContext('SCHEMA', ctx)[name];
    const rows = vm.runInContext('DB.all(' + JSON.stringify(name) + ')', ctx).map((r) => cols.map((c) => String(r[c] === undefined ? '' : r[c])));
    tabs[name] = { headers: cols.slice(), rows };
  }
  return { tabs, quizId: quiz.id, kkaId: kka.id, attemptId: st.attempt.id, oldGrade: call('review', s1, { id: st.attempt.id }).attempt.grade, call, ctx };
}
