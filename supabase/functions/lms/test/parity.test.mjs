// Uji kesetaraan: backend lama (Code.gs v2.6, dijalankan di Node) vs backend Supabase baru,
// pada data yang SAMA (hasil migrasi). Setiap jawaban API dibandingkan kolom demi kolom.
//   node supabase/functions/lms/test/parity.test.mjs
import assert from 'node:assert/strict';
import { buildOldSheets } from './old-sheets.mjs';

const API = 'http://127.0.0.1:8787/functions/v1/lms', CTL = 'http://127.0.0.1:8787/__test/';
const ctl = async (p, b) => (await fetch(CTL + p, { method: 'POST', body: JSON.stringify(b || {}) })).json();
async function nw(action, payload, token) {
  const r = await (await fetch(API, { method: 'POST', body: JSON.stringify({ action, token, payload: payload || {} }) })).json();
  if (!r.ok) throw new Error('baru ' + action + ': ' + r.error);
  return r.data;
}
const VOLATILE = new Set(['now', 'time', 'idle_ms', 'last_login', 'version', 'token', 'backend', 'drive', 'activated', 'offline', 'last_seen']);
function norm(v) {
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === 'object') { const o = {}; Object.keys(v).sort().forEach((k) => { if (!VOLATILE.has(k)) o[k] = norm(v[k]); }); return o; }
  return v;
}
function diff(a, b, path, out) {
  if (out.length > 8) return out;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) { out.push(path + ': tipe beda'); return out; }
    if (a.length !== b.length) out.push(path + ': panjang ' + a.length + ' vs ' + b.length);
    for (let i = 0; i < Math.min(a.length, b.length); i++) diff(a[i], b[i], path + '[' + i + ']', out);
    return out;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    new Set([...Object.keys(a), ...Object.keys(b)]).forEach((k) => {
      if (!(k in a)) out.push(path + '.' + k + ': hanya di baru = ' + JSON.stringify(b[k]).slice(0, 80));
      else if (!(k in b)) out.push(path + '.' + k + ': hilang di baru (lama = ' + JSON.stringify(a[k]).slice(0, 80) + ')');
      else diff(a[k], b[k], path + '.' + k, out);
    });
    return out;
  }
  if (a !== b) out.push(path + ': ' + JSON.stringify(a).slice(0, 80) + ' ≠ ' + JSON.stringify(b).slice(0, 80));
  return out;
}

const old = buildOldSheets();
await ctl('reset');
await ctl('sheets', { tabs: old.tabs });
let A = (await nw('login', { username: 'admin', password: 'admin123' })).token;
await nw('saveDrive', { url: (await ctl('state')).bridge }, A);
const b = await nw('migrateBegin', { force: true }, A);
for (const t of b.tables) { let off = 0; for (;;) { const x = await nw('migrateStep', { key: b.key, table: t, offset: off }); off = x.next; if (x.done) break; } }
await nw('migrateEnd', { key: b.key });

const who = { admin: 'admin123', guru: 'guruBaru99', siswa1: 'siswa123', siswa2: 'siswa123' };
const T = {}, O = {};
for (const u of Object.keys(who)) {
  T[u] = (await nw('login', { username: u, password: who[u] })).token;
  O[u] = old.call('login', '', { username: u, password: who[u] }).token;
}
const courses = old.call('allCourses', O.admin, {}).map((c) => c.id);
const mods = [];
courses.forEach((cid) => old.call('course', O.guru, { id: cid }).sections.forEach((s) => s.modules.forEach((m) => mods.push(m))));
const forum = mods.find((m) => m.type === 'forum');
const disc = old.call('module', O.guru, { id: forum.id }).discussions[0];

const checks = [];
for (const u of Object.keys(who)) {
  ['boot', 'dashboard', 'myCourses', 'catalog', 'calendar', 'notifications', 'announcements', 'myGrades', 'categories'].forEach((a) => checks.push([u, a, {}]));
  checks.push([u, 'search', { q: 'kuis' }], [u, 'search', { q: 'siswa' }], [u, 'announcements', { course_id: courses[0] }]);
  courses.forEach((id) => checks.push([u, 'course', { id }]));
}
['guru', 'siswa1', 'siswa2'].forEach((u) => mods.forEach((m) => { if (m.visible) checks.push([u, 'module', { id: m.id }]); }));
mods.forEach((m) => checks.push(['guru', 'module', { id: m.id }]));
courses.forEach((id) => checks.push(['guru', 'participants', { course_id: id }], ['siswa1', 'participants', { course_id: id }], ['guru', 'gradebook', { course_id: id }], ['guru', 'enrolCandidates', { course_id: id }]));
mods.filter((m) => m.type === 'quiz').forEach((m) => checks.push(['guru', 'questions', { module_id: m.id }]));
checks.push(['siswa1', 'review', { id: old.attemptId }], ['guru', 'review', { id: old.attemptId }], ['siswa1', 'discussion', { id: disc.id }], ['guru', 'discussion', { id: disc.id }]);
['adminOverview', 'users', 'allCourses', 'settings'].forEach((a) => checks.push(['admin', a, {}]));

// tahap 2: visibilitas per siswa diterapkan sama persis di kedua backend, lalu tampilan setiap peran dibandingkan lagi
const uid = {}; old.call('users', O.admin, {}).forEach((x) => { uid[x.username] = x.id; });
const secs0 = old.call('course', O.guru, { id: courses[0] }).sections, lockSec = secs0[secs0.length - 1];
const vis = mods.filter((m) => m.visible && m.type !== 'label' && m.section_id !== lockSec.id);
if (!lockSec.modules.length) throw new Error('topik yang dibatasi harus berisi aktivitas');
const acc = [
  { kind: 'module', id: vis.find((m) => m.type === 'assign').id, mode: 'only', users: [uid.siswa1] },
  { kind: 'module', id: vis.find((m) => m.type === 'quiz').id, mode: 'except', users: [uid.siswa1] },
  { kind: 'section', id: lockSec.id, mode: 'only', users: [uid.siswa2] },
  { kind: 'module', id: vis.find((m) => m.type === 'forum').id, mode: 'none' }
];
const checks2 = [];
acc.forEach((x) => checks2.push(['guru', 'setAccess', x]));
['guru', 'siswa1', 'siswa2'].forEach((u) => {
  ['dashboard', 'calendar', 'notifications', 'myGrades'].forEach((a) => checks2.push([u, a, {}]));
  checks2.push([u, 'search', { q: 'kuis' }], [u, 'search', { q: 'tugas' }]);
  courses.forEach((id) => checks2.push([u, 'course', { id }]));
  mods.forEach((m) => checks2.push([u, 'module', { id: m.id }]));
});
courses.forEach((id) => checks2.push(['guru', 'gradebook', { course_id: id }]));

let okN = 0, bad = 0;
for (const [u, action, p] of checks.concat(checks2)) {
  let a, e1 = null, e2 = null, c;
  try { a = norm(old.call(action, O[u], p)); } catch (e) { e1 = e.message.replace(/^\w+: /, ''); }
  try { c = norm(await nw(action, p, T[u])); } catch (e) { e2 = e.message.replace(/^baru \w+: /, ''); }
  // beda yang disengaja: linimasa siswa tidak lagi memuat jumlah kiriman seluruh kelas (tidak ditampilkan untuk siswa)
  if (action === 'dashboard') [a, c].forEach((x) => x && x.timeline.forEach((t) => { if (t.role === 'student') { delete t.need; delete t.submitted; } }));
  const d = e1 || e2 ? (e1 === e2 ? [] : ['galat: lama=' + e1 + ' | baru=' + e2]) : diff(a, c, action, []);
  if (d.length) { bad++; console.log('  ✗ ' + u + ' ' + action + ' ' + JSON.stringify(p) + '\n      ' + d.slice(0, 6).join('\n      ')); }
  else okN++;
}
// pastikan tahap 2 benar-benar membatasi (bukan lulus karena tidak ada efek)
const seesNew = async (u, id) => { try { await nw('module', { id }, T[u]); return true; } catch (e) { return false; } };
const seesOld = (u, id) => { try { old.call('module', O[u], { id }); return true; } catch (e) { return false; } };
const inLock = lockSec.modules.find((m) => m.visible && m.type !== 'label').id;
const effect = [[acc[0].id, 'siswa1', true], [acc[0].id, 'siswa2', false], [acc[1].id, 'siswa1', false], [acc[1].id, 'siswa2', true], [acc[3].id, 'siswa1', false],
  [inLock, 'siswa1', false], [inLock, 'siswa2', true]];
for (const [id, u, want] of effect) {
  if ((await seesNew(u, id)) !== want || seesOld(u, id) !== want) { bad++; console.log('  ✗ efek visibilitas ' + u + ' ' + id + ' seharusnya ' + want); }
}
console.log('\nKesetaraan: ' + okN + ' sama, ' + bad + ' beda (dari ' + (checks.length + checks2.length) + ' pemeriksaan, ' + checks2.length + ' dengan visibilitas per siswa)');
process.exit(bad ? 1 : 0);
