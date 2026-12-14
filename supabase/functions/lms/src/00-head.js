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
export const VERSION = '3.4.0';

export function createLms(deps) {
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
