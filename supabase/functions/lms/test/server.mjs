// Server uji lokal: menjalankan kode Edge Function yang SAMA (dist/core.mjs) di Node dengan PostgreSQL lokal,
// Supabase Auth tiruan, dan jembatan Drive tiruan. Juga menyajikan frontend (folder repo) di port statis.
//   node supabase/functions/lms/test/server.mjs
// Kendali uji: POST /__test/reset, POST /__test/clock {offset}, GET /__test/state
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startGoTrue } from './fake-gotrue.mjs';
import { startDrive } from './fake-drive.mjs';

const here = dirname(fileURLToPath(import.meta.url));
// postgres.js (sama dengan yang dipakai Edge Function): git clone --branch v3.4.5 https://github.com/porsager/postgres
const { default: postgres } = await import(process.env.PGJS || '/home/claude/ref/pgjs/src/index.js');
const REPO = join(here, '..', '..', '..', '..');
const API_PORT = 8787, AUTH_PORT = 9999, DRIVE_PORT = 8790, WEB_PORT = 8766;
const PG = { host: '127.0.0.1', port: 54329, user: 'postgres' };
const SECRET = 'sb_secret_testkey', PUB = 'sb_publishable_testkey';
const BRIDGE = 'https://script.google.com/macros/s/AKfycbTESTBRIDGE0000000000000000/exec';

const admin = postgres({ ...PG, database: 'postgres', max: 1, onnotice: () => {} });
const exists = await admin`select 1 from pg_database where datname = 'lmstest'`;
if (!exists.length) await admin.unsafe('create database lmstest');
await admin.end();

const sql = postgres({ ...PG, database: 'lmstest', max: 6, prepare: false, onnotice: () => {} });   // sama dengan Edge Function
await sql.unsafe('create schema if not exists auth; create table if not exists auth.sessions (id uuid primary key, user_id uuid)');

const gotrue = await startGoTrue({ port: AUTH_PORT, secret: SECRET, publishable: PUB, sql, issuer: 'http://127.0.0.1:' + AUTH_PORT + '/auth/v1' });
const drive = await startDrive({ port: DRIVE_PORT });

let offset = 0;
const fetchWrap = (url, init) => {
  const u = String(url);
  if (u.startsWith('https://script.google.com/macros/s/')) {
    if (u !== BRIDGE) return Promise.resolve(new Response('<!DOCTYPE html><html>Halaman tidak ditemukan</html>', { status: 404 }));
    return fetch('http://127.0.0.1:' + DRIVE_PORT + '/', init);
  }
  return fetch(url, init);
};
const env = {
  SUPABASE_URL: 'http://127.0.0.1:' + AUTH_PORT, SUPABASE_SERVICE_ROLE_KEY: SECRET, SUPABASE_ANON_KEY: PUB,
  SUPABASE_JWKS: JSON.stringify(gotrue.jwks), LMS_FUNCTION_URL: 'http://127.0.0.1:' + API_PORT + '/functions/v1/lms'
};
const coreUrl = new URL('../dist/core.mjs', import.meta.url).href;
let lms;
async function load() {
  const mod = await import(coreUrl + '?v=' + Date.now());
  lms = mod.createLms({ sql, env, fetch: fetchWrap, now: () => Date.now() + offset, logError: (...a) => console.error('[lms]', ...a) });
}
await load();

async function readBody(req) { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c); }
http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/__test/')) {
      const b = JSON.parse((await readBody(req)).toString() || '{}');
      if (req.url === '/__test/reset') {
        await sql.unsafe('drop schema if exists lms cascade; delete from auth.sessions;');
        gotrue.reset(); drive.reset(); offset = 0; await load();
      }
      if (req.url === '/__test/clock') offset = Number(b.offset || 0);
      if (req.url === '/__test/authexp') gotrue.S.expSec = Number(b.sec || 3600);
      if (req.url === '/__test/authfail') gotrue.S.failNext = Number(b.n || 0);
      if (req.url === '/__test/sheets') { drive.S.sheets = b.tabs || null; }
      if (req.url === '/__test/unpair') { drive.S.secret = ''; }
      if (req.url === '/__test/selftest') {   // uji langsung (live-selftest.js) dijalankan terhadap server lokal ini
        const src = await readFile(join(here, 'live-selftest.js'), 'utf8');
        const { liveSelftest } = new Function(src + '\nreturn { liveSelftest, purgeTestData };')();
        const out = await liveSelftest(sql, env, lms, env.LMS_FUNCTION_URL);
        res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(out));
      }
      if (req.url === '/__test/sql') { const r = await sql.unsafe(b.q, b.p || []); res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(r)); }
      res.writeHead(200, { 'content-type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      return res.end(JSON.stringify({ ok: true, offset, bridge: BRIDGE, authUsers: gotrue.S.users.size, grants: gotrue.S.grantCount, drive: { secret: !!drive.S.secret, files: [...drive.S.files.entries()] }, authCalls: gotrue.S.calls.slice(-50) }));
    }
    const body = await readBody(req);
    if (req.url.startsWith('/auth/v1/')) {   // tata letak URL seperti Supabase asli (untuk uji langsung lokal)
      const pr = await fetch('http://127.0.0.1:' + AUTH_PORT + req.url, { method: req.method, headers: { apikey: req.headers.apikey || '', authorization: req.headers.authorization || '', 'content-type': 'application/json' }, body: ['GET', 'HEAD', 'DELETE'].includes(req.method) ? undefined : body });
      res.writeHead(pr.status, { 'content-type': 'application/json' }); return res.end(Buffer.from(await pr.arrayBuffer()));
    }
    const r = new Request('http://127.0.0.1:' + API_PORT + req.url, { method: req.method, headers: { 'content-type': req.headers['content-type'] || 'text/plain', authorization: req.headers.authorization || '' }, body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : body });
    const out = await lms.handleHttp(r);
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  } catch (e) { console.error(e); res.writeHead(500); res.end(String(e)); }
}).listen(API_PORT, '127.0.0.1');

// frontend statis (seperti GitHub Pages)
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.gs': 'text/plain; charset=utf-8', '.xlsx': 'application/octet-stream', '.md': 'text/plain' };
http.createServer(async (req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  try { const d = await readFile(join(REPO, p)); res.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(d); }
  catch (e) { res.writeHead(404); res.end('not found'); }
}).listen(WEB_PORT, '127.0.0.1');
console.log('LMS uji lokal: API http://127.0.0.1:' + API_PORT + '/functions/v1/lms · web http://127.0.0.1:' + WEB_PORT + ' · bridge ' + BRIDGE);
