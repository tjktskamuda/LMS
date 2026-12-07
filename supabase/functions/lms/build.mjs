// Gabungkan src/*.js → index.ts (deploy ke Supabase, 1 berkas) dan dist/core.mjs (uji di Node).
// Jalankan: node supabase/functions/lms/build.mjs
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, 'src');
const parts = readdirSync(src).filter((f) => f.endsWith('.js')).sort().map((f) => readFileSync(join(src, f), 'utf8'));
const core = parts.join('\n');

mkdirSync(join(here, 'dist'), { recursive: true });
writeFileSync(join(here, 'dist', 'core.mjs'), core);

const deno = `// @ts-nocheck
// LMS Sekolah — Supabase Edge Function "lms" (berkas hasil build.mjs; sunting src/, bukan berkas ini).
// Deploy: Supabase → Edge Functions → lms → Code → tempel seluruh isi berkas ini → Deploy.
// Pengaturan function: "Verify JWT" = OFF (token Supabase Auth diverifikasi di dalam kode ini).
import postgres from 'npm:postgres@3.4.5';

${core.replace(/^export (const|function) /gm, '$1 ')}

const env = Deno.env.toObject();
const sql = postgres(env.SUPABASE_DB_URL, { max: 6, prepare: false, idle_timeout: 60, connect_timeout: 15, onnotice: () => {} });
const lms = createLms({ sql, env, fetch: globalThis.fetch });
Deno.serve((req) => lms.handleHttp(req));
`;
writeFileSync(join(here, 'index.ts'), deno);

// Uji langsung (opsional): function sementara "lms-selftest" yang menguji function "lms" di proyek asli.
const selftest = `// @ts-nocheck
// UJI LANGSUNG SEMENTARA — deploy sebagai "lms-selftest", panggil sekali, lalu hapus function ini.
import postgres from 'npm:postgres@3.4.5';
${core.replace(/^export (const|function) /gm, '$1 ')}
${readFileSync(join(here, 'test', 'live-selftest.js'), 'utf8')}
const env = Deno.env.toObject();
const sql = postgres(env.SUPABASE_DB_URL, { max: 6, prepare: false, onnotice: () => {} });
const lms = createLms({ sql, env, fetch: globalThis.fetch });
let running = false;
Deno.serve(async (req) => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Headers': 'content-type' } });
  if (running) return new Response(JSON.stringify({ ok: false, error: 'sedang berjalan' }), { headers: cors });
  running = true;
  try { return new Response(JSON.stringify({ ok: true, data: await liveSelftest(sql, env, lms) }, null, 1), { headers: cors }); }
  catch (e) { return new Response(JSON.stringify({ ok: false, error: String(e && e.stack || e) }), { headers: cors }); }
  finally { running = false; }
});
`;
mkdirSync(join(here, 'dist'), { recursive: true });
writeFileSync(join(here, 'dist', 'selftest.ts'), selftest);
console.log('index.ts', deno.length, 'bytes;', 'dist/core.mjs', core.length, 'bytes');
