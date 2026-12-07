/**
 * ============================================================================
 *  LMS SEKOLAH — Jembatan Google Drive (Apps Script)  ·  versi 3.0.0
 * ============================================================================
 *  Sejak v3, backend LMS ada di Supabase (Edge Function + PostgreSQL + Auth).
 *  Apps Script ini hanya bertugas:
 *    1. Menyimpan berkas unggahan LMS (PDF, gambar, video, dokumen) ke Google Drive,
 *       folder "LMS Sekolah - Unggahan", dengan tautan "siapa saja yang punya link: lihat".
 *    2. Membacakan isi Google Sheets LMS lama SEKALI saat data dipindahkan ke Supabase.
 *  Yang boleh memakai jembatan ini hanya server LMS yang sudah "dipasangkan" (kode rahasia).
 *
 *  PEMASANGAN (sekali saja)
 *  1. Buka Google Sheet database LMS lama → Ekstensi → Apps Script.
 *  2. Hapus seluruh isi Code.gs, tempel seluruh isi berkas ini, simpan (Ctrl+S).
 *  3. Terapkan → Deployment baru → jenis "Aplikasi web"
 *        Jalankan sebagai : Saya
 *        Akses            : Siapa saja
 *     → Terapkan → izinkan akses → salin URL yang berakhiran /exec.
 *  4. Di LMS: masuk sebagai admin → Admin › Pengaturan › Google Drive → tempel URL → Hubungkan.
 *  5. (Bila pindah dari LMS lama) di tempat yang sama tekan "Pindahkan data dari Google Sheets".
 *
 *  Fungsi yang bisa dijalankan dari editor:
 *    cekJembatan()   → menampilkan status & URL di Log eksekusi
 *    lepasPasangan() → memutus pasangan (bila ingin memasangkan ulang dengan server LMS lain)
 * ============================================================================
 */
const BRIDGE = {
  SPREADSHEET_ID: '',                     // kosongkan bila script dibuat dari menu Ekstensi di Google Sheet LMS lama
  UPLOAD_FOLDER: 'LMS Sekolah - Unggahan',
  MAX_UPLOAD_MB: 25,
  VERSION: '3.0.0'
};
const LMS_TABS = ['Settings', 'Users', 'Categories', 'Courses', 'Enrolments', 'Sections', 'Modules', 'Questions',
  'Attempts', 'Submissions', 'Posts', 'Completions', 'Announcements'];

function doPost(e) {
  let req = {};
  try { req = JSON.parse((e && e.postData && e.postData.contents) || '{}') || {}; }
  catch (err) { return out_({ ok: false, error: 'Format permintaan tidak valid.' }); }
  try { return out_({ ok: true, data: route_(req) }); }
  catch (err) { return out_({ ok: false, error: (err && err.message) || String(err) }); }
}

function doGet() {
  return out_({ ok: true, data: { app: 'LMS Sekolah — jembatan Google Drive', version: BRIDGE.VERSION, paired: !!secret_(), message: 'Jembatan aktif. Hubungkan dari LMS: Admin › Pengaturan › Google Drive.' } });
}

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function props_() { return PropertiesService.getScriptProperties(); }
function secret_() { return props_().getProperty('LMS_BRIDGE_SECRET') || ''; }
function same_(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function route_(req) {
  const op = String(req.op || '');
  if (op === 'pair') return pair_(req);
  const s = secret_();
  if (!s) throw new Error('Jembatan belum dipasangkan. Hubungkan dari LMS: Admin › Pengaturan › Google Drive.');
  if (!same_(req.secret, s)) throw new Error('Kode jembatan tidak cocok. Jembatan ini dipasangkan dengan server LMS lain.');
  if (op === 'ping') return whoami_();
  if (op === 'upload') return upload_(req);
  if (op === 'trash') return trash_(req);
  if (op === 'info') return info_();
  if (op === 'export') return exportTab_(req);
  throw new Error('Operasi tidak dikenal: ' + op);
}

function pair_(req) {
  const sec = String(req.secret || '');
  if (sec.length < 32) throw new Error('Kode pasangan tidak valid.');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const cur = secret_();
    if (cur && !same_(cur, sec)) throw new Error('Jembatan ini sudah dipasangkan dengan server LMS lain. Jalankan fungsi lepasPasangan() di editor Apps Script, lalu hubungkan lagi.');
    props_().setProperties({ LMS_BRIDGE_SECRET: sec, LMS_API_URL: String(req.api || '').slice(0, 300), LMS_PAIRED_AT: String(Date.now()) });
  } finally { lock.releaseLock(); }
  folder_('');                       // pastikan folder unggahan ada (sekaligus memicu izin Drive)
  return whoami_();
}

function whoami_() {
  let email = '';
  try { email = Session.getEffectiveUser().getEmail() || ''; } catch (e) { email = ''; }
  return { folder: BRIDGE.UPLOAD_FOLDER, account: email, version: BRIDGE.VERSION };
}

/* ---------------------------------------------------------------- Google Drive */
function folder_(sub) {
  const p = props_();
  let root = null;
  const id = p.getProperty('UPLOAD_FOLDER_ID');
  if (id) { try { root = DriveApp.getFolderById(id); if (root.isTrashed()) root = null; } catch (e) { root = null; } }
  if (!root) {
    const it = DriveApp.getFoldersByName(BRIDGE.UPLOAD_FOLDER);
    root = it.hasNext() ? it.next() : DriveApp.createFolder(BRIDGE.UPLOAD_FOLDER);
    p.setProperty('UPLOAD_FOLDER_ID', root.getId());
  }
  if (!sub) return root;
  sub = String(sub).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60);
  const it2 = root.getFoldersByName(sub);
  return it2.hasNext() ? it2.next() : root.createFolder(sub);
}

function upload_(req) {
  const name = String(req.name || '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 150) || 'berkas';
  if (!req.data) throw new Error('Berkas kosong.');
  const bytes = Utilities.base64Decode(String(req.data).replace(/^data:[^,]*,/, ''));
  if (bytes.length > BRIDGE.MAX_UPLOAD_MB * 1048576) throw new Error('Ukuran berkas "' + name + '" melebihi ' + BRIDGE.MAX_UPLOAD_MB + ' MB.');
  const file = folder_(req.folder || '').createFile(Utilities.newBlob(bytes, String(req.mime || 'application/octet-stream'), name));
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
  catch (e) { try { file.setSharing(DriveApp.Access.DOMAIN_WITH_LINK, DriveApp.Permission.VIEW); } catch (e2) { /* biarkan default */ } }
  return { id: file.getId(), name: file.getName(), mime: file.getMimeType(), size: file.getSize(), url: file.getUrl() };
}

/** Hanya berkas di dalam folder unggahan LMS yang boleh dibuang. */
function trash_(req) {
  let f;
  try { f = DriveApp.getFileById(String(req.id || '')); } catch (e) { return false; }
  const rootId = folder_('').getId();
  let inside = false;
  const ps = f.getParents();
  while (ps.hasNext() && !inside) {
    const p = ps.next();
    if (p.getId() === rootId) inside = true;
    else { const gp = p.getParents(); while (gp.hasNext()) if (gp.next().getId() === rootId) inside = true; }
  }
  if (!inside) return false;
  f.setTrashed(true);
  return true;
}

/* ---------------------------------------------------------------- data LMS lama (Google Sheets) */
function book_() {
  const b = BRIDGE.SPREADSHEET_ID ? SpreadsheetApp.openById(BRIDGE.SPREADSHEET_ID) : SpreadsheetApp.getActiveSpreadsheet();
  if (!b) throw new Error('Spreadsheet LMS lama tidak ditemukan. Pasang script ini dari menu Ekstensi › Apps Script di Google Sheet LMS, atau isi BRIDGE.SPREADSHEET_ID.');
  return b;
}

function info_() {
  const tabs = {};
  let name = '';
  try {
    const b = book_();
    name = b.getName();
    LMS_TABS.forEach(function (t) { const sh = b.getSheetByName(t); if (sh) tabs[t] = Math.max(0, sh.getLastRow() - 1); });
  } catch (e) { /* tidak ada spreadsheet: hanya penyimpanan Drive */ }
  return { spreadsheet: name, tabs: tabs };
}

function exportTab_(req) {
  const t = String(req.table || '');
  if (LMS_TABS.indexOf(t) < 0) throw new Error('Tab tidak dikenal: ' + t);
  const sh = book_().getSheetByName(t);
  if (!sh) return { headers: [], rows: [], total: 0 };
  const last = sh.getLastRow(), cols = sh.getLastColumn();
  if (last < 1 || cols < 1) return { headers: [], rows: [], total: 0 };
  const headers = sh.getRange(1, 1, 1, cols).getValues()[0].map(function (h) { return String(h).trim(); });
  const total = Math.max(0, last - 1);
  const offset = Math.max(0, Math.floor(Number(req.offset) || 0)), limit = Math.max(1, Math.min(1000, Math.floor(Number(req.limit) || 400)));
  if (offset >= total) return { headers: headers, rows: [], total: total };
  const n = Math.min(limit, total - offset);
  const vals = sh.getRange(2 + offset, 1, n, cols).getValues();
  const rows = vals.map(function (r) {
    return r.map(function (v) {
      if (v === null || v === undefined) return '';
      if (v instanceof Date) return String(v.getTime());
      return String(v);
    });
  });
  return { headers: headers, rows: rows, total: total };
}

/* ---------------------------------------------------------------- dari editor */
function cekJembatan() {
  const lines = ['LMS Sekolah — jembatan Google Drive v' + BRIDGE.VERSION, ''];
  let url = '';
  try { url = ScriptApp.getService().getUrl() || ''; } catch (e) { url = ''; }
  lines.push(url ? '✅ URL aplikasi web: ' + url : 'ℹ️ Belum di-deploy: Terapkan → Deployment baru → Aplikasi web (Jalankan sebagai: Saya, Akses: Siapa saja).');
  lines.push(secret_() ? '✅ Sudah dipasangkan dengan server LMS: ' + (props_().getProperty('LMS_API_URL') || '(tidak diketahui)') : 'ℹ️ Belum dipasangkan. Hubungkan dari LMS: Admin › Pengaturan › Google Drive.');
  try { lines.push('✅ Folder unggahan: ' + folder_('').getName()); } catch (e) { lines.push('❌ Drive: ' + e.message); }
  const i = info_();
  lines.push(i.spreadsheet ? '✅ Spreadsheet LMS lama: ' + i.spreadsheet + ' (' + Object.keys(i.tabs).length + ' tab data)' : 'ℹ️ Tidak terhubung ke spreadsheet LMS lama (hanya penyimpanan Drive).');
  const report = lines.join('\n');
  Logger.log(report);
  return report;
}

function lepasPasangan() {
  props_().deleteProperty('LMS_BRIDGE_SECRET');
  props_().deleteProperty('LMS_API_URL');
  Logger.log('Pasangan dilepas. Hubungkan lagi dari LMS: Admin › Pengaturan › Google Drive.');
}
