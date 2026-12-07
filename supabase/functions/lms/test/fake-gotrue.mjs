// Tiruan Supabase Auth (GoTrue) untuk uji lokal: admin users, token password/refresh, logout, JWKS (ES256).
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function startGoTrue({ port, secret, publishable, sql, issuer }) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const kid = randomUUID();
  const pub = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const jwks = { keys: [Object.assign({}, pub, { kid, alg: 'ES256', use: 'sig', key_ops: ['verify'] })] };
  const S = { users: new Map(), byEmail: new Map(), refresh: new Map(), expSec: 3600, calls: [], failNext: 0, grantCount: 0 };

  async function sign(payload) {
    const h = b64u(JSON.stringify({ alg: 'ES256', kid, typ: 'JWT' })), p = b64u(JSON.stringify(payload));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(h + '.' + p));
    return h + '.' + p + '.' + b64u(sig);
  }
  async function session(u, sid) {
    sid = sid || randomUUID();
    if (sql) await sql`insert into auth.sessions (id, user_id) values (${sid}, ${u.id}) on conflict do nothing`;
    const now = Math.floor(Date.now() / 1000);
    const access = await sign({ iss: issuer, sub: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, session_id: sid, iat: now, exp: now + S.expSec });
    const rt = randomUUID().replace(/-/g, '');
    S.refresh.set(rt, { uid: u.id, sid });
    return { access_token: access, token_type: 'bearer', expires_in: S.expSec, expires_at: now + S.expSec, refresh_token: rt, user: { id: u.id, email: u.email } };
  }
  function decode(tok) { try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()); } catch (e) { return null; } }

  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch (e) { body = {}; }
    const url = new URL(req.url, 'http://x'), path = url.pathname.replace(/^\/auth\/v1/, '');
    const send = (st, o) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const apikey = req.headers.apikey || '';
    S.calls.push(req.method + ' ' + path);
    try {
      if (S.failNext > 0) { S.failNext--; return send(503, { msg: 'unavailable' }); }
      if (path === '/.well-known/jwks.json') return send(200, jwks);
      if (path.startsWith('/admin/')) {
        if (apikey !== secret) return send(401, { msg: 'invalid api key' });
        if (req.method === 'POST' && path === '/admin/users') {
          const email = String(body.email || '').toLowerCase();
          if (S.byEmail.has(email)) return send(422, { code: 'email_exists', msg: 'A user with this email address has already been registered' });
          if (String(body.password || '').length < 6) return send(422, { code: 'weak_password', msg: 'Password should be at least 6 characters.' });
          const u = { id: randomUUID(), email, password: body.password, meta: body.user_metadata || {} };
          S.users.set(u.id, u); S.byEmail.set(email, u.id);
          return send(200, { id: u.id, email });
        }
        if (req.method === 'GET' && path === '/admin/users') {
          const page = Number(url.searchParams.get('page') || 1), per = Number(url.searchParams.get('per_page') || 50);
          const all = [...S.users.values()].slice((page - 1) * per, page * per).map((u) => ({ id: u.id, email: u.email }));
          return send(200, { users: all });
        }
        const m = /^\/admin\/users\/([\w-]+)$/.exec(path);
        if (m) {
          const u = S.users.get(m[1]);
          if (!u) return send(404, { msg: 'User not found' });
          if (req.method === 'PUT') {
            if (body.password !== undefined) { if (String(body.password).length < 6) return send(422, { code: 'weak_password' }); u.password = body.password; }
            if (body.email) { S.byEmail.delete(u.email); u.email = String(body.email).toLowerCase(); S.byEmail.set(u.email, u.id); }
            return send(200, { id: u.id, email: u.email });
          }
          if (req.method === 'DELETE') {
            S.users.delete(u.id); S.byEmail.delete(u.email);
            if (sql) await sql`delete from auth.sessions where user_id = ${u.id}`;
            for (const [k, v] of S.refresh) if (v.uid === u.id) S.refresh.delete(k);
            return send(200, {});
          }
        }
        return send(404, { msg: 'not found' });
      }
      if (apikey !== publishable && apikey !== secret) return send(401, { msg: 'No API key found in request' });
      if (path === '/token' && url.searchParams.get('grant_type') === 'password') {
        S.grantCount++;
        const id = S.byEmail.get(String(body.email || '').toLowerCase()), u = id && S.users.get(id);
        if (!u || u.password !== body.password) return send(400, { code: 'invalid_credentials', msg: 'Invalid login credentials' });
        return send(200, await session(u));
      }
      if (path === '/token' && url.searchParams.get('grant_type') === 'refresh_token') {
        const r = S.refresh.get(String(body.refresh_token || ''));
        if (!r || !S.users.get(r.uid)) return send(400, { code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
        S.refresh.delete(body.refresh_token);
        if (sql) { const alive = await sql`select 1 from auth.sessions where id = ${r.sid}`; if (!alive.length) return send(400, { code: 'session_not_found' }); }
        return send(200, await session(S.users.get(r.uid), r.sid));
      }
      if (path === '/logout') {
        const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), p = decode(tok);
        if (p && p.session_id && sql) await sql`delete from auth.sessions where id = ${p.session_id}`;
        for (const [k, v] of S.refresh) if (p && v.sid === p.session_id) S.refresh.delete(k);
        res.writeHead(204); return res.end();
      }
      if (path === '/user') {
        const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), p = decode(tok);
        const u = p && S.users.get(p.sub);
        return u ? send(200, { id: u.id, email: u.email }) : send(401, { msg: 'invalid' });
      }
      send(404, { msg: 'not found ' + path });
    } catch (e) { send(500, { msg: String(e) }); }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    S, jwks, server,
    reset() { S.users.clear(); S.byEmail.clear(); S.refresh.clear(); S.expSec = 3600; S.calls.length = 0; S.failNext = 0; S.grantCount = 0; },
    close() { server.close(); }
  };
}
