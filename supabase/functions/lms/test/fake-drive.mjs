// Tiruan jembatan Apps Script (Drive.gs) untuk uji lokal: pair, ping, upload, trash — perilakunya sama dengan Drive.gs.
import http from 'node:http';
import { createHash } from 'node:crypto';

export async function startDrive({ port }) {
  const S = { secret: '', api: '', files: new Map(), seq: 0, calls: [], sheets: null };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let b = {}; try { b = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch (e) { b = {}; }
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    S.calls.push(b.op);
    if (b.op === 'pair') {
      if (S.secret && S.secret !== b.secret) return send({ ok: false, error: 'Jembatan ini sudah dipasangkan dengan LMS lain. Jalankan fungsi lepasPasangan() di Apps Script lalu coba lagi.' });
      S.secret = b.secret; S.api = b.api;
      return send({ ok: true, data: { folder: 'LMS Sekolah - Unggahan', account: 'guru@sekolah.test' } });
    }
    if (!S.secret || b.secret !== S.secret) return send({ ok: false, error: 'Kode jembatan tidak cocok.' });
    if (b.op === 'ping') return send({ ok: true, data: { folder: 'LMS Sekolah - Unggahan', account: 'guru@sekolah.test' } });
    if (b.op === 'upload') {
      const bytes = Buffer.from(String(b.data || ''), 'base64');
      const id = 'f' + (++S.seq) + 'x' + Date.now().toString(36);
      S.files.set(id, { name: b.name, mime: b.mime, size: bytes.length, folder: b.folder, trashed: false, sha: createHash('sha256').update(bytes).digest('hex') });
      return send({ ok: true, data: { id, name: b.name, mime: b.mime, size: bytes.length, url: 'https://drive.google.com/file/d/' + id + '/view' } });
    }
    if (b.op === 'trash') { const f = S.files.get(b.id); if (!f) return send({ ok: true, data: false }); f.trashed = true; return send({ ok: true, data: true }); }
    if (b.op === 'info') {
      const tabs = {};
      if (S.sheets) Object.keys(S.sheets).forEach((t) => { tabs[t] = S.sheets[t].rows.length; });
      return send({ ok: true, data: { spreadsheet: S.sheets ? 'Database LMS' : '', tabs } });
    }
    if (b.op === 'export') {
      const t = S.sheets && S.sheets[b.table];
      if (!t) return send({ ok: true, data: { headers: [], rows: [], total: 0 } });
      const off = Math.max(0, Number(b.offset) || 0), lim = Math.max(1, Math.min(1000, Number(b.limit) || 400));
      return send({ ok: true, data: { headers: t.headers, rows: t.rows.slice(off, off + lim), total: t.rows.length } });
    }
    send({ ok: false, error: 'Operasi tidak dikenal.' });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { S, server, reset() { S.secret = ''; S.api = ''; S.files.clear(); S.calls.length = 0; S.sheets = null; } };
}
