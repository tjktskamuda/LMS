
    /* ===========================================================================
     *  AKSI: TUGAS (ASSIGNMENT)
     * ========================================================================= */
    function subOut_(s, users) {
      const g = users && users[s.graded_by];
      return {
        id: s.id, user_id: s.user_id, text: s.text, files: json_(s.files, []), status: s.status,
        submitted_at: num_(s.submitted_at), grade: s.grade === '' || s.grade === undefined ? null : num_(s.grade),
        feedback: s.feedback || '', graded_at: num_(s.graded_at), graded_by: g ? g.name : ''
      };
    }

    function assignState_(m, cfg, s) {
      const now = now_(), open = num_(m.open_date), due = num_(m.due_date);
      if (open && now < open) return { can: false, reason: 'Tugas belum dibuka.' };
      if (s && s.grade !== '') return { can: false, reason: 'Kiriman sudah dinilai sehingga tidak dapat diubah lagi.' };
      if (due && now > due && cfg.allow_late === false) return { can: false, reason: 'Batas waktu pengiriman telah berakhir.' };
      return { can: true, reason: '' };
    }

    async function assignView_(u, m, cfg, isT, c, sec) {
      const users = await usersMap_();
      const subs = await DB.where('Submissions', { module_id: m.id });
      if (!isT) {
        const s = subs.filter(function (x) { return x.user_id === u.id; })[0];
        const st = assignState_(m, cfg, s);
        return { submission: s ? subOut_(s, users) : null, canSubmit: st.can, reason: st.reason };
      }
      const byUser = mapBy_(subs, 'user_id'), aud = await audience_(m, sec);
      const rows = (await DB.where('Enrolments', { course_id: c.id, role: 'student' }))
        .map(function (e) { return users[e.user_id]; }).filter(function (st) { return st && (aud(st.id) || byUser[st.id]); }).sort(byName_)
        .map(function (st) { return { user: briefUser_(st), sub: byUser[st.id] ? subOut_(byUser[st.id], users) : null }; });
      return {
        rows: rows,
        summary: {
          participants: rows.length,
          submitted: rows.filter(function (r) { return r.sub && r.sub.status === 'submitted'; }).length,
          need: rows.filter(function (r) { return r.sub && r.sub.status === 'submitted' && r.sub.grade === null; }).length
        }
      };
    }

    async function actSubmitAssign_(ctx, p) {
      const u = ctx.user, a = await moduleAccess_(u, p.id), m = a.module;
      if (a.role !== 'student') fail_('Hanya siswa yang dapat mengirim tugas.');
      if (m.type !== 'assign') fail_('Bukan aktivitas tugas.');
      const cfg = json_(m.config, {});
      await DB.lock('sub:' + m.id + ':' + u.id);
      const s = await DB.find('Submissions', { module_id: m.id, user_id: u.id });
      const st = assignState_(m, cfg, s);
      if (!st.can) fail_(st.reason);
      const types = cfg.types || ['text', 'file'], maxFiles = cfg.max_files || 3;
      const text = types.indexOf('text') >= 0 ? limit_(p.text, 45000, 'Teks jawaban') : '';
      let files = s ? json_(s.files, []) : [];
      const keep = Array.isArray(p.keep) ? p.keep : files.map(function (f) { return f.id; });
      const removed = files.filter(function (f) { return keep.indexOf(f.id) < 0; });
      files = files.filter(function (f) { return keep.indexOf(f.id) >= 0; });
      const uploads = Array.isArray(p.files) ? p.files : [];
      if (uploads.length && types.indexOf('file') < 0) fail_('Tugas ini tidak menerima unggahan berkas.');
      if (files.length + uploads.length > maxFiles) fail_('Maksimal ' + maxFiles + ' berkas per kiriman.');
      if (!hasContent_(text) && !files.length && !uploads.length) fail_('Kiriman masih kosong. Tulis jawaban atau unggah berkas.');
      uploads.forEach(function (f) { if (!(f && f.ref)) checkUpload_(f); });
      for (const f of uploads) files.push(f && f.ref ? await takeUpload_(u, f.ref, 'assign') : await saveUpload_(f, 'Tugas'));
      for (const f of removed) await trashFile_(f.id);
      const rec = { text: text, files: JSON.stringify(files), status: 'submitted', submitted_at: now_() };
      const out = s ? await DB.update('Submissions', s.id, rec)
        : await DB.insert('Submissions', Object.assign({ id: uid_('sb'), module_id: m.id, user_id: u.id, grade: '', feedback: '', graded_by: '', graded_at: '' }, rec));
      await markComplete_(m.id, u.id);
      return subOut_(out, null);
    }

    async function actGrade_(ctx, p) {
      const u = ctx.user, a = await moduleAccess_(u, p.module_id, true), m = a.module;
      if (m.type !== 'assign') fail_('Bukan aktivitas tugas.');
      const target = await DB.get('Users', p.user_id);
      if (!target) fail_('Siswa tidak ditemukan.');
      const max = num_(m.max_grade, 100);
      let grade = '';
      if (p.grade !== '' && p.grade !== null && p.grade !== undefined) {
        grade = Number(p.grade);
        if (isNaN(grade) || grade < 0 || grade > max) fail_('Nilai harus antara 0 dan ' + max + '.');
        grade = round2_(grade);
      }
      await DB.lock('sub:' + m.id + ':' + target.id);
      const rec = { grade: grade, feedback: limit_(p.feedback, 20000, 'Umpan balik'), graded_by: u.id, graded_at: now_() };
      const s = await DB.find('Submissions', { module_id: m.id, user_id: target.id });
      const out = s ? await DB.update('Submissions', s.id, rec)
        : await DB.insert('Submissions', Object.assign({ id: uid_('sb'), module_id: m.id, user_id: target.id, text: '', files: '[]', status: '', submitted_at: '' }, rec));
      const users = {}; users[u.id] = u;
      return subOut_(Object.assign({}, out, { grade: str_(out.grade) }), users);
    }

    /* ===========================================================================
     *  AKSI: KUIS
     * ========================================================================= */
    function qOut_(q) {
      return { id: q.id, type: q.type, text: q.text, options: json_(q.options, []), answer: json_(q.answer, null), points: num_(q.points, 1), sort: num_(q.sort) };
    }

    function attOut_(t, users, cfg) {
      const o = {
        id: t.id, user_id: t.user_id, started_at: num_(t.started_at), finished_at: num_(t.finished_at), status: t.status,
        score: num_(t.score), max_score: num_(t.max_score), grade: num_(t.grade), preview: bool_(t.preview),
        time_used: num_(t.time_used), pause_count: num_(t.pause_count), pause_ms: num_(t.pause_ms),
        violations: num_(t.violations), strikes: num_(t.strikes), locked: bool_(t.locked)
      };
      if (users) o.qn = json_(t.layout, []).length;      // jumlah soal (untuk guru: rata-rata detik per soal)
      if (users) o.vlog = json_(t.vlog, []);            // log pelanggaran: hanya untuk guru
      if (cfg && t.status === 'inprogress') {
        o.last_seen = num_(t.last_seen) || num_(t.started_at);
        o.idle_ms = Math.max(0, now_() - o.last_seen);
        o.offline = o.idle_ms > CONFIG.QUIZ_OFFLINE_SEC * 1000;
        if (pauseMode_(cfg)) o.remaining = Math.max(0, attemptRemaining_(cfg, attemptClock_(t, now_()).time_used));
      }
      if (users) { const x = users[t.user_id]; o.user = x ? briefUser_(x) : { name: '(dihapus)' }; }
      return o;
    }

    function quizState_(m, cfg, used, hasInprog, qCount) {
      const now = now_(), open = num_(m.open_date), close = num_(m.due_date);
      if (!qCount) return { can: false, reason: 'Kuis belum memiliki soal.' };
      if (hasInprog && pauseMode_(cfg)) return { can: true, reason: '' };   // percobaan yang terputus tetap bisa dilanjutkan
      if (open && now < open) return { can: false, reason: 'Kuis belum dibuka.' };
      if (close && now > close) return { can: false, reason: 'Kuis sudah ditutup.' };
      if (hasInprog) return { can: true, reason: '' };
      if (cfg.attempts && used >= cfg.attempts) return { can: false, reason: 'Anda sudah menggunakan semua kesempatan mengerjakan.' };
      return { can: true, reason: '' };
    }

    /** Jumlah soal yang tampil per percobaan (0 = semua soal di bank). */
    function quizPick_(cfg, total) {
      const n = Math.floor(num_(cfg.pick));
      return n > 0 && n < total ? n : 0;
    }

    /** Ambil n soal acak dari bank; bila urutan tidak diacak, soal tetap mengikuti urutan bank. */
    function pickQuestions_(qs, n, keepOrder) {
      const ids = shuffle_(qs.map(function (q) { return q.id; })).slice(0, n);
      if (!keepOrder) return ids;
      const chosen = {};
      ids.forEach(function (id) { chosen[id] = 1; });
      return qs.filter(function (q) { return chosen[q.id]; }).map(function (q) { return q.id; });
    }

    async function quizView_(u, m, cfg, isT, c, sec) {
      const qs = await DB.where('Questions', { module_id: m.id });
      const pick = quizPick_(cfg, qs.length), pts = qs.map(function (q) { return num_(q.points, 1); });
      const samePts = pts.every(function (x) { return x === pts[0]; });
      const base = {
        questionCount: qs.length, totalPoints: round2_(pts.reduce(function (s, x) { return s + x; }, 0)),
        pick: pick, shownCount: pick || qs.length, pauseOffline: pauseMode_(cfg), exam: examInfo_(cfg),
        shownPoints: pick ? (samePts && pts.length ? round2_(pts[0] * pick) : null) : round2_(pts.reduce(function (s, x) { return s + x; }, 0))
      };
      if (isT) {
        const atts = await DB.where('Attempts', { module_id: m.id });
        const users = await usersMap_();
        const list = atts.filter(function (t) { return !bool_(t.preview); }).map(function (t) { return attOut_(t, users, cfg); })
          .sort(function (a, b) { return b.started_at - a.started_at; });
        const fin = list.filter(function (x) { return x.status === 'finished'; }), uniq = {};
        fin.forEach(function (x) { uniq[x.user_id] = 1; });
        return Object.assign(base, {
          attempts: list,
          summary: {
            students: await (async function () { const aud = await audience_(m, sec); return (await DB.where('Enrolments', { course_id: c.id, role: 'student' })).filter(function (e) { return aud(e.user_id); }).length; })(),
            attempted: Object.keys(uniq).length, attempts: fin.length,
            average: fin.length ? round2_(fin.reduce(function (s, x) { return s + x.grade; }, 0) / fin.length) : null
          }
        });
      }
      const mine = (await DB.where('Attempts', { module_id: m.id, user_id: u.id })).filter(function (t) { return !bool_(t.preview); })
        .sort(function (a, b) { return num_(a.started_at) - num_(b.started_at); });
      const fin = mine.filter(function (t) { return t.status === 'finished'; });
      const inprog = mine.filter(function (t) { return t.status === 'inprogress'; })[0];
      const st = quizState_(m, cfg, fin.length, !!inprog, qs.length);
      return Object.assign(base, {
        attempts: mine.map(function (t) { return attOut_(t, null, cfg); }), grade: quizGrade_(fin, cfg.grade_method),
        canAttempt: st.can, reason: st.reason, inprogress: inprog ? inprog.id : null,
        resume: inprog && pauseMode_(cfg) ? { remaining: Math.max(0, attemptRemaining_(cfg, attemptClock_(inprog, now_()).time_used)) } : null
      });
    }

    async function actQuestions_(ctx, p) {
      await moduleAccess_(ctx.user, p.module_id, true);
      return (await DB.where('Questions', { module_id: p.module_id })).sort(bySort_).map(qOut_);
    }

    function validateQuestion_(p) {
      const type = p.type;
      if (Q_TYPES.indexOf(type) < 0) fail_('Jenis soal tidak dikenal.');
      const text = limit_(p.text, 20000, 'Teks soal');
      if (!hasContent_(text)) fail_('Teks soal wajib diisi.');
      const points = Math.max(0.5, Math.min(100, num_(p.points, 1)));
      let opts = [], ans;
      if (type === 'mc' || type === 'multi') {
        opts = (Array.isArray(p.options) ? p.options : []).map(function (o) { return str_(o).trim().slice(0, 2000); });
        if (opts.some(function (o) { return !o; })) fail_('Opsi jawaban tidak boleh kosong.');
        if (opts.length < 2) fail_('Minimal 2 opsi jawaban.');
        if (opts.length > 10) fail_('Maksimal 10 opsi jawaban.');
        if (type === 'mc') {
          ans = num_(p.answer, -1);
          if (ans < 0 || ans >= opts.length || ans % 1) fail_('Tentukan satu jawaban benar.');
        } else {
          ans = (Array.isArray(p.answer) ? p.answer : []).map(Number).filter(function (i, k, arr) { return i >= 0 && i < opts.length && arr.indexOf(i) === k; }).sort();
          if (!ans.length) fail_('Tentukan minimal satu jawaban benar.');
        }
      } else if (type === 'tf') {
        ans = p.answer === true || p.answer === 'true';
      } else {
        ans = (Array.isArray(p.answer) ? p.answer : str_(p.answer).split(/\n|\|/)).map(function (s) { return str_(s).trim().slice(0, 300); }).filter(Boolean);
        if (!ans.length) fail_('Isi minimal satu kunci jawaban.');
      }
      return { type: type, text: text, options: JSON.stringify(opts), answer: JSON.stringify(ans), points: points };
    }

    async function actSaveQuestion_(ctx, p) {
      const v = validateQuestion_(p);
      if (p.id) {
        const q = await DB.get('Questions', p.id);
        if (!q) fail_('Soal tidak ditemukan.');
        await moduleAccess_(ctx.user, q.module_id, true);
        return qOut_(await DB.update('Questions', q.id, v));
      }
      const a = await moduleAccess_(ctx.user, p.module_id, true);
      if (a.module.type !== 'quiz') fail_('Bukan kuis.');
      v.id = uid_('q'); v.module_id = a.module.id;
      v.sort = (await DB.where('Questions', { module_id: a.module.id })).reduce(function (mx, q) { return Math.max(mx, num_(q.sort)); }, -1) + 1;
      await DB.insert('Questions', v);
      return qOut_(await DB.get('Questions', v.id));
    }

    async function actImportQuestions_(ctx, p) {
      const a = await moduleAccess_(ctx.user, p.module_id, true);
      if (a.module.type !== 'quiz') fail_('Bukan kuis.');
      const list = (Array.isArray(p.questions) ? p.questions : []).slice(0, 300);
      if (!list.length) fail_('Tidak ada soal untuk diimpor.');
      let sort = (await DB.where('Questions', { module_id: a.module.id })).reduce(function (mx, q) { return Math.max(mx, num_(q.sort)); }, -1);
      const rows = list.map(function (q, i) {
        let v;
        try { v = validateQuestion_(q); } catch (e) { fail_('Soal nomor ' + (i + 1) + ': ' + e.message); }
        v.id = uid_('q') + i; v.module_id = a.module.id; v.sort = ++sort;
        return v;
      });
      await DB.insertMany('Questions', rows);
      return { added: rows.length };
    }

    async function actDeleteQuestion_(ctx, p) {
      const q = await DB.get('Questions', p.id);
      if (!q) fail_('Soal tidak ditemukan.');
      await moduleAccess_(ctx.user, q.module_id, true);
      await DB.remove('Questions', q.id);
      return true;
    }

    async function actMoveQuestion_(ctx, p) {
      const q = await DB.get('Questions', p.id);
      if (!q) fail_('Soal tidak ditemukan.');
      await moduleAccess_(ctx.user, q.module_id, true);
      const list = (await DB.where('Questions', { module_id: q.module_id })).sort(bySort_);
      const i = list.findIndex(function (x) { return x.id === q.id; }), j = i + (num_(p.dir) < 0 ? -1 : 1);
      if (j < 0 || j >= list.length) return false;
      const t = list[i]; list[i] = list[j]; list[j] = t;
      for (let k = 0; k < list.length; k++) if (num_(list[k].sort) !== k) await DB.update('Questions', list[k].id, { sort: k });
      return true;
    }

    /** Nilai 0–1 untuk satu soal. Hanya bentuk jawaban yang sah yang dinilai, sehingga kiriman buatan
     *  (mis. opsi yang diulang-ulang, larik di soal pilihan ganda) tidak bisa menaikkan nilai. */
    function scoreQuestion_(q, a) {
      const ans = json_(q.answer, null);
      if (a === undefined || a === null || a === '') return 0;
      const isIdx = function (x) { return typeof x === 'number' && isFinite(x) && Math.floor(x) === x && x >= 0; };
      let fr = 0;
      switch (q.type) {
        case 'mc': fr = isIdx(a) && a === Number(ans) ? 1 : 0; break;
        case 'tf': {
          const v = a === true || a === 'true' ? true : a === false || a === 'false' ? false : null;
          fr = v !== null && v === (ans === true || ans === 'true') ? 1 : 0;
          break;
        }
        case 'multi': {
          if (!Array.isArray(a)) return 0;
          const n = json_(q.options, []).length, right = (Array.isArray(ans) ? ans : []).map(Number), seen = {};
          if (!right.length) return 0;
          let ok = 0, bad = 0;
          a.forEach(function (i) {
            if (!isIdx(i) || i >= n || seen[i]) return;      // opsi ganda/di luar daftar diabaikan
            seen[i] = 1;
            if (right.indexOf(i) >= 0) ok++; else bad++;
          });
          fr = (ok - bad) / right.length;
          break;
        }
        case 'short': {
          if (typeof a !== 'string' && typeof a !== 'number') return 0;
          const norm = function (s) { return str_(s).trim().toLowerCase().replace(/\s+/g, ' '); };
          const v = norm(a);
          fr = v && (Array.isArray(ans) ? ans : []).some(function (x) { return norm(x) === v; }) ? 1 : 0;
          break;
        }
      }
      return Math.max(0, Math.min(1, fr || 0));
    }

    function cleanAnswers_(a) {
      const o = {};
      if (a && typeof a === 'object') {
        Object.keys(a).slice(0, 500).forEach(function (k) {
          const v = a[k];
          if (Array.isArray(v)) o[k] = v.slice(0, 20).map(Number).filter(function (x, i, arr) { return isFinite(x) && arr.indexOf(x) === i; });
          else if (typeof v === 'boolean' || typeof v === 'number') o[k] = v;
          else if (v !== null && v !== undefined) o[k] = str_(v).slice(0, 1000);
        });
      }
      return o;
    }

    async function finishAttemptInternal_(t, m, qs, answers, extra) {
      if (!bool_(t.preview)) await examUnflag_(t.user_id);
      const qById = mapBy_(qs, 'id');
      let score = 0, max = 0;
      json_(t.layout, []).forEach(function (L) {
        const q = qById[L.q];
        if (!q) return;
        const pts = num_(q.points, 1);
        max += pts;
        score += pts * scoreQuestion_(q, answers[q.id]);
      });
      score = Math.min(score, max);
      const grade = max ? round2_(Math.min(1, score / max) * num_(m.max_grade, 100)) : 0;
      await DB.update('Attempts', t.id, Object.assign({ answers: JSON.stringify(answers), finished_at: now_(), score: round2_(score), max_score: round2_(max), grade: grade, status: 'finished' }, extra || {}));
      if (!bool_(t.preview)) await markComplete_(m.id, t.user_id);
    }

    function attemptDeadline_(att, m, cfg) {
      const started = num_(att.started_at);
      let dl = cfg.time_limit ? started + cfg.time_limit * 60000 : 0;
      const close = num_(m.due_date);
      if (close && !bool_(att.preview) && (!dl || close < dl)) dl = close;
      return dl;
    }

    /* --- Jam kuis yang bisa dijeda ------------------------------------------------
     * Waktu pengerjaan dihitung dari laporan (heartbeat) perangkat siswa ke server.
     * Jeda antar-laporan ≤ QUIZ_OFFLINE_SEC dihitung penuh. Jeda yang lebih lama berarti
     * siswa terputus: hanya QUIZ_HEARTBEAT_SEC yang dihitung, sisanya tidak memotong waktu.
     * Jadi siswa yang internetnya putus 15 menit atau lebih tetap mendapat soal dan
     * sisa waktu yang sama ketika kembali. Setiap jeda dicatat untuk guru. */
    function pauseMode_(cfg) { return num_(cfg.time_limit) > 0 && cfg.pause_offline !== false; }

    function attemptClock_(t, now, awayMs, netLost) {
      const hb = CONFIG.QUIZ_HEARTBEAT_SEC * 1000, gap = CONFIG.QUIZ_OFFLINE_SEC * 1000;
      const last = num_(t.last_seen) || num_(t.started_at), d = Math.max(0, now - last);
      let used = num_(t.time_used), pc = num_(t.pause_count), pm = num_(t.pause_ms);
      if (d <= gap) used += d;
      else if (!netLost && num_(t.left_at) && num_(t.left_at) >= last) used += d;   // keluar dengan sengaja saat masih online → waktu tetap berjalan
      else {
        // terputus: hanya waktu yang pasti dipakai (1 interval laporan + waktu pindah aplikasi saat online) yang dihitung.
        // netLost: siswa kembali ke kuis dalam keadaan internet putus → seluruh jeda dianggap gangguan jaringan.
        const counted = Math.min(d, hb + (netLost ? 0 : Math.min(Math.max(0, num_(awayMs)), 12 * 3600000)));
        used += counted;
        if (d - counted > 1000) { pc += 1; pm += d - counted; }
      }
      return { time_used: used, last_seen: now, pause_count: pc, pause_ms: pm, left_at: '' };
    }

    /* --- Ujian: membedakan "terputus sendirian" dari gangguan bersama ------------------------------
     * Jeda waktu dibuat untuk gangguan listrik/router di lab: semua peserta terputus bersamaan.
     * Tanpa pemeriksaan ini, siswa bisa sengaja memutus Wi-Fi-nya sendiri (waktu dijeda), lalu mengerjakan
     * di luar waktu (mis. memotret soal & mencari jawaban di HP) — nilai tinggi dengan "waktu pengerjaan" singkat.
     * Server mencatat kapan setiap peserta ujian melapor (tabel lms.exam_seen). Saat seorang siswa kembali
     * dari jeda, bagian jeda ketika sebagian besar peserta lain tetap online DIHITUNG sebagai waktu pengerjaan
     * dan, bila ≥ 2 menit, dicatat sebagai pelanggaran. Bagian ketika peserta lain ikut terputus tetap dijeda. */
    const EXAM_SEEN_TTL_MS = 6 * 3600000;   // 6 jam
    async function examSeen_(m, t, now) {
      if (bool_(t.preview)) return;
      try {
        const last = await DB.run('select max(ts) as ts from lms.exam_seen where module_id = $1::text and user_id = $2::text and ts > $3::float8', [m.id, t.user_id, now - 60000]);
        if (last.length && last[0].ts !== null && now - Number(last[0].ts) < 15000) return;     // cukup satu catatan per 15 detik
        await DB.run('insert into lms.exam_seen (module_id, user_id, ts) values ($1::text, $2::text, $3::float8)', [m.id, t.user_id, now]);
        if (Math.random() < 0.02) await DB.run('delete from lms.exam_seen where ts < $1::float8', [now - EXAM_SEEN_TTL_MS]);
      } catch (e) { logErr('examSeen', e && e.message); }
    }
    /** Berapa ms dari jeda [last, now] yang terjadi saat sebagian besar peserta lain tetap online. null = tidak bisa dibandingkan. */
    async function soloOfflineMs_(mid, uid, last, now) {
      try {
        const b0 = Math.floor((last - 120000) / 60000), b1 = Math.floor(now / 60000);
        if (b1 - b0 > 400) return null;
        const lo = Math.max(b0 * 60000, now - EXAM_SEEN_TTL_MS), hi = (b1 + 1) * 60000;
        const rows = await DB.run('select user_id, ts from lms.exam_seen where module_id = $1::text and user_id <> $2::text and ts >= $3::float8 and ts < $4::float8',
          [mid, uid, lo, hi]);
        const ts = {};
        rows.forEach(function (r) { (ts[r.user_id] = ts[r.user_id] || []).push(Number(r.ts)); });
        // pembanding: peserta yang masih melapor sesaat sebelum siswa ini terputus
        const peers = Object.keys(ts).filter(function (u) { return ts[u].some(function (x) { return x >= last - 120000 && x <= last + 20000; }); });
        if (peers.length < 2) return null;
        // laporan dihitung "online" hanya bila peserta itu juga melapor ≤ 75 detik sebelumnya (tersambung terus),
        // jadi laporan pertama sesudah gangguan bersama (semua menyambung kembali hampir bersamaan) tidak dihitung.
        const live = {};
        peers.forEach(function (u) {
          const a = ts[u].slice().sort(function (x, y) { return x - y; });
          live[u] = a.filter(function (x, i) { return i > 0 && x - a[i - 1] <= 75000; });
        });
        // mulai 45 dtk setelah laporan terakhir siswa ini: sebelum itu ia memang belum wajib melapor lagi,
        // dan gangguan bersama bisa saja baru mulai setelah sebagian peserta lain sempat melapor.
        let solo = 0;
        for (let w = last + 45000; w < now; w += 60000) {
          const we = Math.min(now, w + 60000);
          if (we - w < 30000) break;
          const on = peers.filter(function (u) { return live[u].some(function (x) { return x > w && x <= we; }); }).length;
          if (on / peers.length >= 0.5) solo += we - w;
        }
        return Math.min(solo, now - last);
      } catch (e) { logErr('soloOffline', e && e.message); return null; }
    }
    /** Jam percobaan + (untuk ujian) pemeriksaan terputus sendirian. Mengembalikan { clk, ev }. */
    async function clockFor_(t, m, cfg, now, awayMs, netLost) {
      const clk = attemptClock_(t, now, awayMs, netLost), out = { clk: clk, ev: null };
      if (!isExam_(m) || bool_(t.preview)) return out;
      const paused = num_(clk.pause_ms) - num_(t.pause_ms);
      if (paused <= 1000) return out;
      const last = num_(t.last_seen) || num_(t.started_at), gap = Math.max(0, now - last);
      const solo = await soloOfflineMs_(m.id, t.user_id, last, now);
      if (solo === null) {
        out.ev = { t: last, type: 'pause', d: 'Terputus ' + durTxt_(gap) + ' — waktu dijeda (peserta lain terlalu sedikit untuk dibandingkan)' };
        return out;
      }
      const add = Math.min(paused, solo), still = paused - add;
      if (add > 0) {
        clk.time_used = num_(clk.time_used) + add;
        clk.pause_ms = num_(t.pause_ms) + still;
        if (still <= 1000) { clk.pause_count = num_(t.pause_count); clk.pause_ms = num_(t.pause_ms); }
      }
      if (add >= 120000 && add >= 0.6 * gap) out.ev = { t: last, type: 'offline', d: 'Terputus ' + durTxt_(gap) + ' sendirian saat peserta lain tetap online — waktu tetap dihitung', v: 1 };
      else if (still > 1000) out.ev = { t: last, type: 'outage', d: 'Gangguan bersama ' + durTxt_(still) + ' (listrik/jaringan) — waktu dijeda' + (add >= 1000 ? '; ' + durTxt_(add) + ' tetap dihitung' : '') };
      else if (add >= 1000) out.ev = { t: last, type: 'pause', d: 'Terputus ' + durTxt_(gap) + ' saat peserta lain online — waktu tetap dihitung' };
      return out;
    }
    /** Catat entri dari server ke log ujian (patch diubah). Pelanggaran ikut dihitung; 'submit' = harus dikirim otomatis. */
    function examServerEvent_(t, cfg, patch, ev, now, allowAction) {
      if (!ev) return '';
      const log = json_(patch.vlog !== undefined ? patch.vlog : t.vlog, []);
      log.push(ev);
      let res = '';
      if (ev.v) {
        const locked = bool_(patch.locked !== undefined ? patch.locked : t.locked);
        let strikes = num_(patch.strikes !== undefined ? patch.strikes : t.strikes);
        if (!locked) strikes++;
        patch.violations = num_(patch.violations !== undefined ? patch.violations : t.violations) + 1;
        patch.strikes = strikes;
        if (allowAction && !locked && !bool_(t.preview) && strikes >= num_(cfg.exam_max, 3)) {
          if (cfg.exam_action === 'lock') { patch.locked = '1'; log.push({ t: now, type: 'lock' }); }
          else if (cfg.exam_action === 'submit') { log.push({ t: now, type: 'submit', d: 'Dikirim otomatis karena melewati batas pelanggaran' }); res = 'submit'; }
        }
      }
      patch.vlog = JSON.stringify(log.slice(-300));
      return res;
    }

    function attemptRemaining_(cfg, used) { return num_(cfg.time_limit) * 60000 - used; }

    const QUIZ_GRACE_MS = 60000;   // toleransi keterlambatan kiriman setelah waktu habis

    async function actStartAttempt_(ctx, p) {
      const u = ctx.user, a = await moduleAccess_(u, p.id), m = a.module;
      if (m.type !== 'quiz') fail_('Bukan kuis.');
      await DB.lock('att:' + m.id + ':' + u.id);
      const cfg = json_(m.config, {}), isT = a.role === 'teacher';
      const qs = (await DB.where('Questions', { module_id: m.id })).sort(bySort_);
      const mine = await DB.where('Attempts', { module_id: m.id, user_id: u.id });
      let att;
      if (isT) {
        if (!qs.length) fail_('Kuis belum memiliki soal.');
        att = mine.filter(function (t) { return bool_(t.preview) && t.status === 'inprogress'; })[0];
      } else {
        att = mine.filter(function (t) { return !bool_(t.preview) && t.status === 'inprogress'; })[0];
        if (att && !pauseMode_(cfg)) {
          const dl = attemptDeadline_(att, m, cfg);
          if (dl && now_() > dl + 90000) {          // waktu habis → kirim otomatis jawaban terakhir
            await finishAttemptInternal_(att, m, qs, json_(att.answers, {}));
            return { finished: true, attempt_id: att.id };
          }
        }
        if (!att && p.resume_only) return { none: true };   // hanya melanjutkan; jangan memulai percobaan baru
        const used = mine.filter(function (t) { return !bool_(t.preview) && t.status === 'finished'; }).length;
        const st = quizState_(m, cfg, used, !!att, qs.length);
        if (!st.can) fail_(st.reason);
        if (!att && isExam_(m) && cfg.exam_token) {        // token hanya diminta saat memulai, tidak saat melanjutkan
          const tk = str_(p.token).replace(/\s+/g, '').toUpperCase();
          if (!tk) return { need_token: true };
          if (tk !== cfg.exam_token) fail_('Token ujian salah. Tanyakan token kepada guru/pengawas.');
        }
      }
      if (!att) {
        const pick = quizPick_(cfg, qs.length);
        let order = pick ? pickQuestions_(qs, pick, !cfg.shuffle) : qs.map(function (q) { return q.id; });
        if (cfg.shuffle) order = shuffle_(order);
        const qById = mapBy_(qs, 'id');
        const layout = order.map(function (id) {
          const q = qById[id], n = json_(q.options, []).length;
          let o = [];
          for (let k = 0; k < n; k++) o.push(k);
          if (cfg.shuffle_options && (q.type === 'mc' || q.type === 'multi')) o = shuffle_(o);
          return { q: id, o: o, p: 1 };   // p: siswa hanya menerima nomor urut tampilan opsi (lihat clientOpts_)
        });
        const t0 = now_();
        const rec = {
          id: uid_('at'), module_id: m.id, user_id: u.id, started_at: t0, finished_at: '', layout: JSON.stringify(layout),
          answers: '{}', score: '', max_score: '', grade: '', status: 'inprogress', preview: isT ? '1' : '',
          time_used: 0, last_seen: t0, saved_at: '', pause_count: 0, pause_ms: 0, left_at: '',
          violations: 0, strikes: 0, vlog: '[]', locked: '', session: str_(p.session).slice(0, 40)
        };
        await DB.insert('Attempts', rec);
        att = await DB.get('Attempts', rec.id);
      } else {
        if (isExam_(m)) att = await examTakeover_(att, cfg, p.session);   // satu perangkat: sesi terbaru mengambil alih
        if (pauseMode_(cfg)) {
          // melanjutkan percobaan: waktu selama gangguan listrik/jaringan tidak dihitung
          const now = now_(), ck = await clockFor_(att, m, cfg, now), clk = ck.clk;
          const act = examServerEvent_(att, cfg, clk, ck.ev, now, true);
          if (attemptRemaining_(cfg, clk.time_used) <= -QUIZ_GRACE_MS || act === 'submit') {
            await finishAttemptInternal_(att, m, qs, json_(att.answers, {}), clk);
            return { finished: true, attempt_id: att.id };
          }
          att = await DB.update('Attempts', att.id, clk);
          if (isExam_(m)) await examSeen_(m, att, now);
        }
      }
      if (isExam_(m) && !isT) await examFlag_(u.id, m, att.id);
      const qById2 = mapBy_(qs, 'id');
      const questions = json_(att.layout, []).map(function (L) {
        const q = qById2[L.q];
        if (!q) return null;
        return {
          id: q.id, type: q.type, text: q.text, points: num_(q.points, 1),
          options: (q.type === 'mc' || q.type === 'multi') ? clientOpts_(L, json_(q.options, [])) : []
        };
      }).filter(Boolean);
      const info = attemptInfo_(att, m, cfg);
      info.answers = ansToClient_(att, qById2, info.answers);
      return {
        attempt: info,
        quiz: { id: m.id, title: m.title, course_id: m.course_id, course: a.course.fullname, time_limit: cfg.time_limit || 0, exam: examInfo_(cfg) },
        questions: questions
      };
    }

    /** Urutan opsi percobaan, disesuaikan bila guru menghapus/menambah opsi setelah percobaan dimulai. */
    function layoutOpts_(order, opts) {
      const seen = {}, out = [];
      (Array.isArray(order) ? order : []).forEach(function (i) { i = Number(i); if (i >= 0 && i < opts.length && !seen[i]) { seen[i] = 1; out.push({ i: i, t: opts[i] }); } });
      for (let i = 0; i < opts.length; i++) if (!seen[i]) out.push({ i: i, t: opts[i] });
      return out;
    }

    /* Opsi untuk siswa yang sedang mengerjakan. Pada percobaan baru (L.p) siswa hanya menerima nomor urut
     * tampilan (0,1,2,…), bukan nomor opsi asli yang ditulis guru — kalau tidak, urutan asli (mis. guru selalu
     * menulis jawaban benar di opsi pertama sebelum diacak) bisa dibaca dari data halaman. Server yang
     * menerjemahkan kembali ke nomor asli saat menyimpan, jadi kunci & penilaian tetap memakai nomor asli. */
    function clientOpts_(L, opts) {
      const list = layoutOpts_(L.o, opts);
      return L.p ? list.map(function (x, k) { return { i: k, t: x.t }; }) : list;
    }
    function ansMaps_(att, qById) {
      const maps = {};
      json_(att.layout, []).forEach(function (L) {
        const q = qById[L.q];
        if (!q || !L.p || (q.type !== 'mc' && q.type !== 'multi')) return;
        maps[q.id] = layoutOpts_(L.o, json_(q.options, [])).map(function (x) { return x.i; });   // posisi → nomor asli
      });
      return maps;
    }
    /** Jawaban dari siswa (nomor urut tampilan) → nomor asli. Jawaban untuk soal di luar percobaan dibuang. */
    function ansFromClient_(att, qs, answers) {
      const qById = mapBy_(qs, 'id'), maps = ansMaps_(att, qById), inAtt = {}, out = {};
      json_(att.layout, []).forEach(function (L) { inAtt[L.q] = 1; });
      Object.keys(answers || {}).forEach(function (id) {
        if (!inAtt[id] || !qById[id]) return;
        const v = answers[id], mp = maps[id];
        if (!mp) { out[id] = v; return; }
        const conv = function (x) { return typeof x === 'number' && x >= 0 && x < mp.length && Math.floor(x) === x ? mp[x] : null; };
        if (qById[id].type === 'mc') { const c = conv(v); if (c !== null) out[id] = c; }
        else if (Array.isArray(v)) out[id] = v.map(conv).filter(function (x) { return x !== null; });
      });
      return out;
    }
    /** Jawaban tersimpan (nomor asli) → nomor urut tampilan untuk dikirim kembali ke siswa. */
    function ansToClient_(att, qById, answers) {
      const maps = ansMaps_(att, qById), out = {};
      Object.keys(answers || {}).forEach(function (id) {
        const v = answers[id], mp = maps[id];
        if (!mp) { out[id] = v; return; }
        const back = function (x) { const k = mp.indexOf(Number(x)); return k >= 0 ? k : null; };
        if (Array.isArray(v)) out[id] = v.map(back).filter(function (x) { return x !== null; });
        else { const k = back(v); if (k !== null) out[id] = k; }
      });
      return out;
    }

    function attemptInfo_(att, m, cfg) {
      const pm = pauseMode_(cfg), o = {
        id: att.id, started_at: num_(att.started_at), answers: json_(att.answers, {}), saved_at: num_(att.saved_at),
        preview: bool_(att.preview), now: now_(), pause: pm, heartbeat: CONFIG.QUIZ_HEARTBEAT_SEC * 1000,
        pause_count: num_(att.pause_count), pause_ms: num_(att.pause_ms)
      };
      if (pm) o.remaining = Math.max(0, attemptRemaining_(cfg, num_(att.time_used)));
      else o.deadline = attemptDeadline_(att, m, cfg);
      if (isExam_(m)) Object.assign(o, examStatus_(att, cfg));
      return o;
    }

    /** Percobaan milik pengguna ini + kunci baris (percobaan yang sama tidak diubah bersamaan). */
    async function ownAttempt_(u, id) {
      let t = await DB.get('Attempts', id);
      if (!t || t.user_id !== u.id) fail_('Percobaan tidak ditemukan.');
      await DB.lock('att:' + t.module_id + ':' + t.user_id);
      DB.forget('Attempts');
      t = await DB.get('Attempts', id);
      if (!t) fail_('Percobaan tidak ditemukan.');
      return t;
    }
    async function lockedAttempt_(id) {
      let t = await DB.get('Attempts', id);
      if (!t) fail_('Percobaan tidak ditemukan.');
      await DB.lock('att:' + t.module_id + ':' + t.user_id);
      DB.forget('Attempts');
      t = await DB.get('Attempts', id);
      if (!t) fail_('Percobaan tidak ditemukan.');
      return t;
    }

    /** Simpan jawaban sementara. Untuk kuis berwaktu, sekaligus menjadi laporan "masih terhubung". */
    async function actSaveAttempt_(ctx, p) {
      const t = await ownAttempt_(ctx.user, p.id);
      if (t.status !== 'inprogress') return { finished: true, attempt_id: t.id };
      const m = await DB.get('Modules', t.module_id), cfg = json_(m.config, {}), now = now_();
      const patch = {}, exam = isExam_(m);
      if (exam && examKicked_(t, cfg, p.session)) return { kicked: true };
      if (exam && bool_(t.locked)) p.answers = undefined;     // ujian terkunci: jawaban tidak bisa diubah
      if (exam && !bool_(t.preview)) await examFlag_(t.user_id, m, t.id);
      let qs = null;
      const getQs = async function () { return qs || (qs = await DB.where('Questions', { module_id: m.id })); };
      if (p.answers !== undefined && p.answers !== null) {
        const ans = JSON.stringify(ansFromClient_(t, await getQs(), cleanAnswers_(p.answers)));
        if (ans.length > 45000) fail_('Jawaban terlalu panjang.');
        patch.answers = ans; patch.saved_at = now;
      }
      if (!pauseMode_(cfg)) {
        const rec = patch.answers ? await DB.update('Attempts', t.id, patch) : t;
        return exam ? Object.assign({ saved: now }, examStatus_(rec, cfg)) : { saved: now };
      }
      const ck = await clockFor_(t, m, cfg, now, p.away, !!p.net_lost), clk = ck.clk, left = attemptRemaining_(cfg, clk.time_used);
      const act = examServerEvent_(t, cfg, patch, ck.ev, now, true);
      if (left <= -QUIZ_GRACE_MS) {               // waktu sudah habis → nilai dengan jawaban tersimpan sebelumnya
        await finishAttemptInternal_(t, m, await getQs(), json_(t.answers, {}), Object.assign(clk, pick_(patch, ['vlog', 'violations', 'strikes', 'locked'])));
        await examSeen_(m, t, now);
        return { finished: true, attempt_id: t.id };
      }
      if (act === 'submit') {
        await finishAttemptInternal_(t, m, await getQs(), json_(patch.answers || t.answers, {}), Object.assign(clk, pick_(patch, ['vlog', 'violations', 'strikes'])));
        return { finished: true, attempt_id: t.id, auto: true };
      }
      const rec = await DB.update('Attempts', t.id, Object.assign(patch, clk));
      if (exam) await examSeen_(m, t, now);
      const out = { saved: now, remaining: Math.max(0, left), now: now };
      if (exam) Object.assign(out, examStatus_(rec, cfg));
      return out;
    }

    async function actFinishAttempt_(ctx, p) {
      const t = await ownAttempt_(ctx.user, p.id);
      if (t.status !== 'inprogress') return { id: t.id, already: true };
      const m = await DB.get('Modules', t.module_id), cfg = json_(m.config, {});
      if (isExam_(m)) {
        if (examKicked_(t, cfg, p.session)) fail_('Ujian ini sedang dibuka di perangkat/tab lain. Lanjutkan di sana.');
        if (bool_(t.locked) && !p.auto) fail_('Ujian dikunci karena pelanggaran. Minta guru/pengawas membuka kunci.');
      }
      const qs = await DB.where('Questions', { module_id: m.id });
      let answers = p.answers ? ansFromClient_(t, qs, cleanAnswers_(p.answers)) : json_(t.answers, {}), extra = null;
      if (isExam_(m) && bool_(t.locked)) answers = json_(t.answers, {});        // terkunci & waktu habis: pakai jawaban tersimpan
      if (pauseMode_(cfg)) {
        const now = now_(), ck = await clockFor_(t, m, cfg, now);
        extra = ck.clk;
        examServerEvent_(t, cfg, extra, ck.ev, now, false);     // dicatat; ujian tetap dikirim
        if (attemptRemaining_(cfg, extra.time_used) <= -QUIZ_GRACE_MS) answers = json_(t.answers, {});   // kiriman terlambat tidak diterima
        extra.time_used = Math.min(extra.time_used, num_(cfg.time_limit) * 60000);
      }
      await finishAttemptInternal_(t, m, qs, answers, extra);
      return { id: t.id };
    }

    /** Siswa meninggalkan kuis dengan sengaja (menutup halaman/keluar) saat masih online: waktu tetap berjalan. */
    async function actLeaveAttempt_(ctx, p) {
      const t = await ownAttempt_(ctx.user, p.id);
      if (t.status !== 'inprogress') return { finished: true };
      const m = await DB.get('Modules', t.module_id), cfg = json_(m.config, {}), now = now_(), patch = {};
      if (isExam_(m) && examKicked_(t, cfg, p.session)) return { kicked: true };
      if (isExam_(m) && bool_(t.locked)) p.answers = undefined;
      if (p.answers !== undefined && p.answers !== null) {
        const qs = await DB.where('Questions', { module_id: m.id });
        const ans = JSON.stringify(ansFromClient_(t, qs, cleanAnswers_(p.answers)));
        if (ans.length <= 45000) { patch.answers = ans; patch.saved_at = now; }
      }
      if (pauseMode_(cfg)) {
        const ck = await clockFor_(t, m, cfg, now, p.away);
        examServerEvent_(t, cfg, patch, ck.ev, now, false);
        Object.assign(patch, ck.clk, { left_at: now });
        if (isExam_(m)) await examSeen_(m, t, now);
      }
      if (Object.keys(patch).length) await DB.update('Attempts', t.id, patch);
      return { ok: true };
    }

    /* ===========================================================================
     *  MODE UJIAN (ANTI-CURANG)
     *  Perangkat siswa mendeteksi pelanggaran (keluar aplikasi/tab, pindah jendela, keluar layar penuh,
     *  layar terbagi, salin/tempel, pintasan DevTools/cetak/tangkapan layar) lalu melaporkannya ke sini.
     *  Server mencatat log, menghitung pelanggaran, dan mengunci/mengirim ujian sesuai pengaturan guru.
     * ========================================================================= */
    const EXAM_EVENTS = {
      hidden: 'Keluar dari halaman ujian (pindah aplikasi/tab, layar dikunci)',
      blur: 'Berpindah ke jendela atau aplikasi lain',
      fullscreen: 'Keluar dari mode layar penuh',
      split: 'Layar dibagi / jendela mengambang',
      copy: 'Mencoba menyalin atau memotong teks',
      paste: 'Mencoba menempel teks',
      devtools: 'Mencoba membuka alat pengembang (DevTools)',
      screenshot: 'Menekan tombol tangkapan layar',
      print: 'Mencoba mencetak halaman',
      leave: 'Mencoba membuka halaman lain di LMS',
      tab2: 'Ujian dibuka di dua tab sekaligus',
      device: 'Ujian dibuka di perangkat lain saat masih aktif'
    };

    function isExam_(m) { return !!(m && m.type === 'quiz' && json_(m.config, {}).exam); }
    function examInfo_(cfg) {
      if (!cfg.exam) return null;
      return {
        on: true, token: !!cfg.exam_token, max: num_(cfg.exam_max, 3), action: cfg.exam_action || 'lock',
        fullscreen: cfg.exam_fullscreen !== false, copy: cfg.exam_copy !== false, watermark: cfg.exam_watermark !== false,
        single: cfg.exam_single !== false, lockpages: cfg.exam_lockpages !== false, gradeOnly: !!cfg.grade_only
      };
    }
    function examStatus_(t, cfg) {
      return { violations: num_(t.violations), strikes: num_(t.strikes), locked: bool_(t.locked), max: num_(cfg.exam_max, 3), action: cfg.exam_action || 'lock' };
    }
    function examLog_(t, entries) {
      const log = json_(t.vlog, []);
      entries.forEach(function (e) { log.push(e); });
      return JSON.stringify(log.slice(-300));
    }
    /** Satu perangkat: sesi lama "ditendang" bila ujian dibuka di tempat lain. */
    function examKicked_(t, cfg, session) {
      return cfg.exam_single !== false && !!session && !!t.session && str_(session) !== str_(t.session);
    }
    async function examTakeover_(t, cfg, session) {
      session = str_(session).slice(0, 40);
      if (!session || session === str_(t.session)) return t;
      const patch = { session: session }, now = now_();
      const lastSeen = num_(t.last_seen) || num_(t.started_at);
      if (t.session && cfg.exam_single !== false && now - lastSeen < CONFIG.QUIZ_OFFLINE_SEC * 1000 && !num_(t.left_at) && !bool_(t.preview)) {
        // perangkat lama masih aktif → pelanggaran
        patch.vlog = examLog_(t, [{ t: now, type: 'device', v: 1 }]);
        patch.violations = num_(t.violations) + 1;
        patch.strikes = num_(t.strikes) + 1;
        if (cfg.exam_action === 'lock' && patch.strikes >= num_(cfg.exam_max, 3)) { patch.locked = '1'; patch.vlog = examLog_({ vlog: patch.vlog }, [{ t: now, type: 'lock' }]); }
      } else if (t.session) {
        patch.vlog = examLog_(t, [{ t: now, type: 'resume' }]);
      }
      return DB.update('Attempts', t.id, patch);
    }
    /** Penanda "sedang ujian" untuk mengunci halaman lain LMS selama ujian. */
    async function examFlag_(uid, m, aid) {
      const cfg = json_(m.config, {});
      if (cfg.exam_lockpages === false) return;
      try { await DB.kvPut('exam_' + uid, m.id + '|' + aid + '|' + str_(m.title).replace(/\|/g, ' ').slice(0, 80), 21600); } catch (e) { logErr('examFlag', e && e.message); }
    }
    async function examUnflag_(uid) { await DB.kvDel('exam_' + uid); }
    const EXAM_ALLOWED = ['boot', 'ping', 'settings', 'logout', 'refresh', 'startAttempt', 'saveAttempt', 'finishAttempt', 'leaveAttempt', 'examEvent', 'notifications', 'changePassword'];
    async function examPageLock_(u, action, p) {
      if (u.role !== 'student' || EXAM_ALLOWED.indexOf(action) >= 0) return;
      const v = await R.root.kvGet('exam_' + u.id);
      if (!v) return;
      const parts = v.split('|'), mid = parts[0], aid = parts[1], title = parts.slice(2).join('|');
      if (action === 'module' && p.id === mid) return;
      const t = await R.root.get('Attempts', aid);
      if (!t || t.status !== 'inprogress') { await R.root.kvDel('exam_' + u.id); return; }     // ujian sudah selesai/dihapus
      fail_('EXAM:' + mid + ': Anda sedang mengikuti ujian “' + title + '”. Halaman lain LMS dikunci sampai ujian selesai.');
    }

    /** Laporan pelanggaran dari perangkat siswa (bisa beberapa sekaligus, mis. setelah offline). */
    async function actExamEvent_(ctx, p) {
      const t = await ownAttempt_(ctx.user, p.id);
      if (t.status !== 'inprogress') return { finished: true, attempt_id: t.id };
      const m = await DB.get('Modules', t.module_id), cfg = json_(m.config, {});
      if (!isExam_(m)) return { ok: true };
      if (examKicked_(t, cfg, p.session)) return { kicked: true };
      const now = now_(), preview = bool_(t.preview), log = json_(t.vlog, []);
      let viol = num_(t.violations), strikes = num_(t.strikes), locked = bool_(t.locked), added = 0;
      (Array.isArray(p.events) ? p.events : []).slice(0, 30).forEach(function (e) {
        const type = str_(e && e.type);
        if (!EXAM_EVENTS[type]) return;
        const at = Math.min(now, Math.max(num_(t.started_at), num_(e.t) || now));
        const last = log[log.length - 1];
        if (last && last.type === type && Math.abs(at - num_(last.t)) < 2000) return;   // dobel
        log.push({ t: at, type: type, d: str_(e.d).slice(0, 120) || undefined, v: 1 });
        viol++; added++;
        if (!locked) strikes++;
      });
      const patch = {};
      if (added) {
        patch.violations = viol; patch.strikes = strikes;
        if (!preview && !locked && strikes >= num_(cfg.exam_max, 3)) {
          if (cfg.exam_action === 'lock') { locked = true; patch.locked = '1'; log.push({ t: now, type: 'lock' }); }
          else if (cfg.exam_action === 'submit') {
            log.push({ t: now, type: 'submit', d: 'Dikirim otomatis karena melewati batas pelanggaran' });
            patch.vlog = JSON.stringify(log.slice(-300));
            const qs = await DB.where('Questions', { module_id: m.id });
            const extra = {};
            if (pauseMode_(cfg)) { const ck = await clockFor_(t, m, cfg, now); Object.assign(extra, ck.clk); examServerEvent_(t, cfg, patch, ck.ev, now, false); }
            await finishAttemptInternal_(t, m, qs, json_(t.answers, {}), Object.assign(extra, patch));
            return { finished: true, attempt_id: t.id, auto: true, violations: viol, strikes: strikes, max: num_(cfg.exam_max, 3) };
          }
        }
        patch.vlog = JSON.stringify(log.slice(-300));
      }
      if (pauseMode_(cfg)) {
        const ck = await clockFor_(t, m, cfg, now);
        if (examServerEvent_(t, cfg, patch, ck.ev, now, true) === 'submit') {
          const qs = await DB.where('Questions', { module_id: m.id });
          await finishAttemptInternal_(t, m, qs, json_(t.answers, {}), Object.assign(ck.clk, patch));
          return { finished: true, attempt_id: t.id, auto: true, violations: num_(patch.violations), strikes: num_(patch.strikes), max: num_(cfg.exam_max, 3) };
        }
        Object.assign(patch, ck.clk);
        await examSeen_(m, t, now);
      }
      const rec = Object.keys(patch).length ? await DB.update('Attempts', t.id, patch) : t;
      return Object.assign({ ok: true, preview: preview }, examStatus_(rec, cfg));
    }

    /** Guru membuka kunci ujian siswa; hitungan menuju kunci berikutnya dimulai dari nol. */
    async function actUnlockAttempt_(ctx, p) {
      const t = await lockedAttempt_(p.id);
      await moduleAccess_(ctx.user, t.module_id, true);
      if (t.status !== 'inprogress') fail_('Percobaan sudah selesai.');
      await DB.update('Attempts', t.id, { locked: '', strikes: 0, vlog: examLog_(t, [{ t: now_(), type: 'unlock', d: ctx.user.name }]) });
      return { ok: true };
    }

    /** Guru mengakhiri percobaan siswa yang masih terbuka (mis. siswa tidak kembali setelah terputus). */
    async function actEndAttempt_(ctx, p) {
      const t = await lockedAttempt_(p.id);
      const m = (await moduleAccess_(ctx.user, t.module_id, true)).module;
      if (t.status !== 'inprogress') return { id: t.id, already: true };
      const qs = await DB.where('Questions', { module_id: m.id });
      await finishAttemptInternal_(t, m, qs, json_(t.answers, {}));
      return { id: t.id };
    }

    async function actReview_(ctx, p) {
      const u = ctx.user, t = await DB.get('Attempts', p.id);
      if (!t) fail_('Percobaan tidak ditemukan.');
      const a = await moduleAccess_(u, t.module_id), m = a.module, isT = a.role === 'teacher';
      if (!isT && t.user_id !== u.id) fail_('Anda tidak berhak melihat percobaan ini.');
      if (t.status !== 'finished') fail_('Percobaan belum selesai.');
      // "Tampilkan kunci jawaban" dimatikan → siswa hanya menerima nilai akhir dan jawabannya sendiri.
      // Tanda benar/salah & poin per soal juga tidak dikirim, karena dari situ kunci jawaban bisa ditebak
      // (mis. soal Benar/Salah, atau dibandingkan antar-percobaan).
      const cfg = json_(m.config, {}), gradeOnly = !!cfg.grade_only, studentSees = cfg.review !== false && !gradeOnly, showAns = isT || studentSees;
      const owner = await DB.get('Users', t.user_id);
      const head = {
        attempt: attOut_(t, isT ? {} : null), user: owner ? briefUser_(owner) : null, role: a.role,
        quiz: { id: m.id, title: m.title, course_id: m.course_id, max_grade: num_(m.max_grade, 100), exam: isExam_(m) },
        showAnswers: showAns, studentSees: studentSees, gradeOnly: gradeOnly
      };
      // "Siswa hanya melihat nilai": soal, jawaban siswa, dan kunci tidak dikirim sama sekali ke siswa.
      if (gradeOnly && !isT) return Object.assign(head, { items: [] });
      const qById = mapBy_(await DB.where('Questions', { module_id: m.id }), 'id');
      const answers = json_(t.answers, {});
      const items = json_(t.layout, []).map(function (L) {
        const q = qById[L.q];
        if (!q) return null;
        const opts = json_(q.options, []), pts = num_(q.points, 1);
        const o = {
          id: q.id, type: q.type, text: q.text, points: pts,
          response: answers[q.id] === undefined ? null : answers[q.id],
          options: (q.type === 'mc' || q.type === 'multi') ? layoutOpts_(L.o, opts) : []
        };
        if (showAns) {
          const fr = scoreQuestion_(q, answers[q.id]);
          o.score = round2_(fr * pts); o.fraction = fr; o.correct = json_(q.answer, null);
        }
        return o;
      }).filter(Boolean);
      return Object.assign(head, { items: items });
    }

    async function actDeleteAttempt_(ctx, p) {
      const t = await lockedAttempt_(p.id);
      await moduleAccess_(ctx.user, t.module_id, true);
      if (t.status === 'inprogress' && !bool_(t.preview)) await examUnflag_(t.user_id);
      await DB.remove('Attempts', t.id);
      return true;
    }
