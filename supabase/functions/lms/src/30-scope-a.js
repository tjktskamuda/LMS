
  /* ===========================================================================
   *  LOGIKA LMS — dibuat per permintaan (DB = koneksi/transaksi permintaan itu)
   * ========================================================================= */
  function makeScope(DB, R) {
    // R = { root: makeDb(sql) di luar transaksi, token, meta }

    /* ---------- pengaturan & bentuk keluaran ---------- */
    async function getSettings_() { const o = {}; (await DB.all('Settings')).forEach(function (r) { o[r.key] = r.value; }); return o; }
    async function setSetting_(k, v) {
      if (await DB.get('Settings', k)) await DB.update('Settings', k, { value: v });
      else await DB.insert('Settings', { key: k, value: v });
    }
    function publicSettings_(s) {
      return {
        site_name: s.site_name || 'LMS Sekolah', school_name: s.school_name || '', tagline: s.tagline || '',
        academic_year: s.academic_year || '', allow_register: s.allow_register === '1', teacher_import: s.teacher_import !== '0', version: CONFIG.VERSION,
        backend: 'supabase', drive: !!s.drive_url
      };
    }
    function briefUser_(u) { return { id: u.id, name: u.name, color: u.color, kelas: u.kelas, role: u.role }; }
    function publicUser_(u) {
      return {
        id: u.id, username: u.username, name: u.name, email: u.email, role: u.role, kelas: u.kelas, nisn: u.nisn,
        color: u.color, status: u.status || 'active', created_at: num_(u.created_at), last_login: num_(u.last_login)
      };
    }
    function catOut_(c) { return { id: c.id, name: c.name, description: c.description, sort: num_(c.sort) }; }
    function secOut_(s, isT) {
      const o = { id: s.id, title: s.title, summary: s.summary, sort: num_(s.sort), visible: bool_(s.visible) };
      if (isT) o.access = access_(s.access);   // daftar siswa hanya untuk guru
      return o;
    }
    function modOut_(m, full, isT) {
      const cfg = json_(m.config, {});
      if (!full && m.type === 'page') delete cfg.body;
      if (cfg.exam_token) { cfg.has_token = true; if (!isT) delete cfg.exam_token; }   // token ujian tidak pernah dikirim ke siswa
      const o = {
        id: m.id, course_id: m.course_id, section_id: m.section_id, type: m.type, title: m.title,
        intro: (full || m.type === 'label') ? m.intro : '', config: cfg, sort: num_(m.sort), visible: bool_(m.visible),
        open_date: num_(m.open_date), due_date: num_(m.due_date), max_grade: num_(m.max_grade, 100), created_at: num_(m.created_at)
      };
      if (isT) o.access = access_(m.access);   // daftar siswa hanya untuk guru
      return o;
    }
    function courseOut_(c, isTeacher) {
      const o = {
        id: c.id, fullname: c.fullname, shortname: c.shortname, summary: c.summary, category_id: c.category_id,
        cover: num_(c.cover), visible: bool_(c.visible), start_date: num_(c.start_date), end_date: num_(c.end_date), hasKey: !!c.enrol_key
      };
      if (isTeacher) o.enrol_key = c.enrol_key;
      return o;
    }
    async function usersMap_() { return mapBy_(await DB.all('Users'), 'id'); }

    /* ===========================================================================
     *  AUTENTIKASI & HAK AKSES
     * ========================================================================= */
    async function auth_(token) {
      if (!token) fail_('AUTH: Silakan masuk terlebih dahulu.');
      const t = await verifyJwt_(token);
      const u = await R.root.find('Users', { auth_uid: t.sub });
      if (!u) fail_('AUTH: Akun tidak ditemukan.');
      if (!(await sessionAlive_(R.root, t.sid))) fail_('AUTH: Sesi Anda telah berakhir. Silakan masuk kembali.');
      if (u.status === 'suspended') fail_('AUTH: Akun Anda dinonaktifkan.');
      return u;
    }

    /** Akun baru. Password disimpan sebagai hash sementara; akun Supabase Auth dibuat saat login pertama. */
    async function createUser_(d, opts) {
      opts = opts || {};
      const username = str_(d.username).trim().toLowerCase();
      if (!/^[a-z0-9._-]{3,40}$/.test(username)) fail_('Username "' + username + '" tidak valid (3–40 karakter: huruf kecil, angka, titik, minus, garis bawah).');
      if (!opts.skipCheck && await DB.find('Users', { username: username })) fail_('Username "' + username + '" sudah digunakan.');
      const pw = str_(d.password);
      if (pw.length < 4) fail_('Password minimal 4 karakter.');
      if (pw.length > 64) fail_('Password maksimal 64 karakter.');
      const name = str_(d.name).trim();
      if (!name) fail_('Nama lengkap wajib diisi.');
      if (!opts.skipCheck && await nisnOwner_(d.nisn)) fail_('NISN ' + str_(d.nisn).trim() + ' sudah terdaftar pada akun lain.');
      const salt = newSalt_();
      const u = {
        id: uid_('u'), username: username, password_hash: await hash_(pw, salt), salt: salt, name: name.slice(0, 100),
        email: str_(d.email).trim().slice(0, 120), role: ROLES.indexOf(d.role) >= 0 ? d.role : 'student',
        kelas: str_(d.kelas).trim().slice(0, 40), nisn: str_(d.nisn).trim().slice(0, 30),
        color: d.color || COLORS[Math.floor(Math.random() * COLORS.length)], status: 'active', created_at: now_(), last_login: '', auth_uid: null
      };
      if (!opts.noInsert) await DB.insert('Users', u);
      return u;
    }

    /** Akun pemilik NISN (NISN unik per siswa). */
    async function nisnOwner_(nisn, exceptId) {
      const n = str_(nisn).trim();
      if (!n) return null;
      return DB.find('Users', { nisn: n }, function (u) { return u.id !== exceptId; });
    }
    /** Password LMS cocok? (akun aktif di Supabase Auth: dicek ke Auth; akun lama: hash). Mengembalikan token bila login Auth. */
    async function checkPassword_(u, pw) {
      if (u.auth_uid) return await gtPasswordGrant_(u, pw);
      if (!u.password_hash) return null;
      return (await hash_(pw, u.salt)) === u.password_hash ? { legacy: true } : null;
    }
    /** Ganti password: akun Auth → diperbarui di Supabase Auth; akun yang belum pernah login → hash sementara. */
    async function setPassword_(u, pw) {
      pw = str_(pw);
      if (pw.length < 4) fail_('Password minimal 4 karakter.');
      if (pw.length > 64) fail_('Password maksimal 64 karakter.');
      if (u.auth_uid) { await gtUpdateUser_(u.auth_uid, { password: authPw_(pw) }); return { password_hash: '', salt: '' }; }
      const salt = newSalt_();
      return { salt: salt, password_hash: await hash_(pw, salt) };
    }
    /** Aktifkan akun di Supabase Auth (login pertama akun hasil impor/migrasi). */
    async function activateAuth_(u, pw) {
      const authId = await gtCreateUser_(u, pw);
      await DB.update('Users', u.id, { auth_uid: authId, password_hash: '', salt: '' });
      u.auth_uid = authId;
      return authId;
    }

    async function userCourseRoles_(u) {
      const m = {};
      if (u.role === 'admin') { (await DB.all('Courses')).forEach(function (c) { m[c.id] = 'teacher'; }); return m; }
      (await DB.where('Enrolments', { user_id: u.id })).forEach(function (e) { m[e.course_id] = e.role === 'teacher' ? 'teacher' : 'student'; });
      return m;
    }
    async function courseAccess_(u, courseId) {
      const c = await DB.get('Courses', courseId);
      if (!c) fail_('Mapel tidak ditemukan.');
      if (u.role === 'admin') return { course: c, role: 'teacher' };
      const e = await DB.find('Enrolments', { course_id: c.id, user_id: u.id });
      if (!e) return { course: c, role: null };
      const role = e.role === 'teacher' ? 'teacher' : 'student';
      if (role === 'student' && !bool_(c.visible)) fail_('Mapel ini sedang disembunyikan oleh guru.');
      return { course: c, role: role };
    }
    async function requireCourse_(u, courseId, needTeacher) {
      const a = await courseAccess_(u, courseId);
      if (!a.role) fail_('Anda belum terdaftar di mata pelajaran ini.');
      if (needTeacher && a.role !== 'teacher') fail_('Hanya guru mata pelajaran yang dapat melakukan ini.');
      return a;
    }
    /* Visibilitas per siswa. access: null (= mengikuti "visible") atau
       { mode: 'only',   users: [...] } → hanya siswa terpilih yang melihat
       { mode: 'except', users: [...] } → semua siswa kecuali yang terpilih */
    function access_(v) {
      const a = json_(v, null);
      if (!a || (a.mode !== 'only' && a.mode !== 'except') || !Array.isArray(a.users)) return null;
      return { mode: a.mode, users: a.users.map(String) };
    }
    function accessOk_(v, uid) {
      const a = access_(v);
      if (!a) return true;
      const inList = a.users.indexOf(String(uid)) >= 0;
      return a.mode === 'only' ? inList : !inList;
    }
    function secVisible_(s, uid) { return bool_(s.visible) && accessOk_(s.access, uid); }
    async function sectionVis_(courseIds, uid) {
      const o = {};
      const rows = courseIds ? await DB.where('Sections', { course_id: courseIds }) : await DB.all('Sections');
      rows.forEach(function (s) { o[s.id] = secVisible_(s, uid); });
      return o;
    }
    function visibleForStudent_(m, secVis, uid) { return bool_(m.visible) && accessOk_(m.access, uid) && secVis[m.section_id] !== false; }
    /** Siswa yang dituju aktivitas (pembatasan siswa pada aktivitas & topiknya), untuk daftar di sisi guru. */
    async function audience_(m, sec) {
      sec = sec || await DB.get('Sections', m.section_id);
      return function (uid) { return accessOk_(m.access, uid) && (!sec || accessOk_(sec.access, uid)); };
    }
    async function moduleAccess_(u, moduleId, needTeacher) {
      const m = await DB.get('Modules', moduleId);
      if (!m) fail_('Aktivitas tidak ditemukan.');
      const a = await requireCourse_(u, m.course_id, needTeacher);
      if (a.role !== 'teacher' && !visibleForStudent_(m, await sectionVis_([m.course_id], u.id), u.id)) fail_('Aktivitas ini sedang tidak tersedia.');
      a.module = m;
      return a;
    }
    async function markComplete_(mid, uid) {
      if (!(await DB.find('Completions', { module_id: mid, user_id: uid }))) {
        await DB.insert('Completions', { id: uid_('cp'), module_id: mid, user_id: uid, completed_at: now_() }, { ignoreDup: true });
      }
    }
    async function completionSet_(uid) { const o = {}; (await DB.where('Completions', { user_id: uid })).forEach(function (c) { o[c.module_id] = num_(c.completed_at); }); return o; }

    /* ===========================================================================
     *  AKSI: SESI & PROFIL
     * ========================================================================= */
    async function actLogin_(ctx, p) {
      const username = str_(p.username).trim().toLowerCase(), pw = str_(p.password);
      if (!username || !pw) fail_('Masukkan username dan password.');
      if (pw.length > 200) fail_('Username atau password salah.');
      // penghitung salah password dicatat di luar transaksi (R.root) agar tidak ikut dibatalkan saat login gagal
      const fk = 'fail_' + username, fails = num_(await R.root.kvGet(fk));
      if (fails >= 8) fail_('Terlalu banyak percobaan gagal. Coba lagi dalam 5 menit.');
      const u = await DB.find('Users', { username: username });
      const res = u ? await checkPassword_(u, pw) : null;
      if (!u || !res) {
        await R.root.kvPut(fk, String(fails + 1), 300);
        fail_('Username atau password salah.');
      }
      if (u.status === 'suspended') { if (res.token) await gtLogout_(res.token); fail_('Akun Anda dinonaktifkan. Hubungi administrator.'); }
      let tok = res;
      if (res.legacy) {
        await activateAuth_(u, pw);
        tok = await gtPasswordGrant_(u, pw);
        if (!tok) fail_('Akun berhasil diaktifkan, tetapi login ke Supabase Auth gagal. Coba masuk sekali lagi.');
      }
      await R.root.kvDel(fk);
      const fresh = await DB.update('Users', u.id, { last_login: now_() });
      return Object.assign(tok, { boot: await bootData_(fresh) });
    }

    async function actRegister_(ctx, p) {
      if ((await getSettings_()).allow_register !== '1') fail_('Pendaftaran mandiri tidak diaktifkan. Hubungi administrator.');
      const u = await createUser_({ username: p.username, password: p.password, name: p.name, email: p.email, kelas: p.kelas, nisn: p.nisn, role: 'student' });
      await activateAuth_(u, p.password);
      const tok = await gtPasswordGrant_(u, p.password);
      if (!tok) fail_('Akun dibuat. Silakan masuk dengan username dan password Anda.');
      const fresh = await DB.update('Users', u.id, { last_login: now_() });
      return Object.assign(tok, { boot: await bootData_(fresh) });
    }

    async function actRefresh_(ctx, p) {
      if (!p.refresh_token) fail_('AUTH: Sesi Anda telah berakhir. Silakan masuk kembali.');
      return await gtRefresh_(p.refresh_token);
    }

    async function actLogout_(ctx) { await gtLogout_(ctx.token); return true; }

    async function bootData_(u) {
      return {
        user: publicUser_(u), settings: publicSettings_(await getSettings_()), courses: await myCourses_(u),
        categories: (await DB.all('Categories')).map(catOut_).sort(bySort_),
        openQuizzes: await openQuizzes_(u)          // kuis yang belum selesai → langsung dilanjutkan setelah login
      };
    }
    async function actBoot_(ctx) { return bootData_(ctx.user); }

    async function actSaveProfile_(ctx, p) {
      const name = str_(p.name).trim();
      if (!name) fail_('Nama wajib diisi.');
      const patch = { name: name.slice(0, 100), email: str_(p.email).trim().slice(0, 120) };
      if (p.color && /^#[0-9a-f]{6}$/i.test(p.color)) patch.color = p.color;
      return publicUser_(await DB.update('Users', ctx.user.id, patch));
    }

    async function actChangePassword_(ctx, p) {
      const u = ctx.user;
      const res = await checkPassword_(u, str_(p.old));
      if (!res) fail_('Password lama salah.');
      if (res.token) await gtLogout_(res.token);       // sesi uji password lama tidak dipakai
      if (str_(p.password).length < 4) fail_('Password baru minimal 4 karakter.');
      await DB.update('Users', u.id, await setPassword_(u, p.password));
      return true;
    }

    /* ===========================================================================
     *  AKSI: DASBOR, MAPEL SAYA, KATALOG
     * ========================================================================= */
    async function courseStatsCtx_(u, roles) {
      const cids = Object.keys(roles);
      const users = await usersMap_(), teachers = {}, studentCount = {};
      (await DB.where('Enrolments', { course_id: cids })).forEach(function (e) {
        if (e.role === 'teacher') {
          const t = users[e.user_id];
          if (t) (teachers[e.course_id] = teachers[e.course_id] || []).push({ id: t.id, name: t.name, color: t.color });
        } else if (users[e.user_id]) studentCount[e.course_id] = (studentCount[e.course_id] || 0) + 1;
      });
      const secVis = await sectionVis_(cids, u.id);
      const mods = await DB.where('Modules', { course_id: cids }, null, { light: true });
      const compl = await completionSet_(u.id);
      const toGrade = {};
      const tMods = mods.filter(function (m) { return roles[m.course_id] === 'teacher' && m.type === 'assign'; });
      const modById = mapBy_(mods, 'id');
      (await DB.where('Submissions', { module_id: tMods.map(function (m) { return m.id; }), status: 'submitted' })).forEach(function (s) {
        const m = modById[s.module_id];
        if (m && s.grade === '') toGrade[m.course_id] = (toGrade[m.course_id] || 0) + 1;
      });
      return { uid: u.id, teachers: teachers, studentCount: studentCount, secVis: secVis, mods: mods, compl: compl, toGrade: toGrade, users: users };
    }

    function progressFor_(courseId, x) {
      const list = x.mods.filter(function (m) { return m.course_id === courseId && m.type !== 'label' && visibleForStudent_(m, x.secVis, x.uid); });
      const done = list.filter(function (m) { return x.compl[m.id]; }).length;
      return { done: done, total: list.length, pct: list.length ? Math.round(done / list.length * 100) : 0 };
    }

    function courseCard_(c, role, cats, x) {
      const o = {
        id: c.id, fullname: c.fullname, shortname: c.shortname, category: (cats[c.category_id] || {}).name || '',
        category_id: c.category_id, cover: num_(c.cover), visible: bool_(c.visible), start_date: num_(c.start_date),
        end_date: num_(c.end_date), role: role || null
      };
      if (x) {
        o.summary = plain_(c.summary).slice(0, 220);
        o.teachers = x.teachers[c.id] || [];
        o.students = x.studentCount[c.id] || 0;
        if (role === 'student') o.progress = progressFor_(c.id, x);
        if (role === 'teacher') o.toGrade = x.toGrade[c.id] || 0;
      }
      return o;
    }

    async function myCourses_(u, detail) {
      const roles = await userCourseRoles_(u), cats = mapBy_(await DB.all('Categories'), 'id');
      const x = detail ? await courseStatsCtx_(u, roles) : null;
      return (await DB.all('Courses'))
        .filter(function (c) { return roles[c.id] && (roles[c.id] === 'teacher' || bool_(c.visible)); })
        .map(function (c) { return courseCard_(c, roles[c.id], cats, x); })
        .sort(function (a, b) { return a.fullname.localeCompare(b.fullname); });
    }
    async function actMyCourses_(ctx) { return myCourses_(ctx.user, true); }

    async function announcementsFor_(u, roles, courseId, limit) {
      roles = roles || await userCourseRoles_(u);
      const users = await usersMap_(), courses = mapBy_(await DB.all('Courses'), 'id');
      const rows = courseId ? await DB.where('Announcements', { course_id: courseId })
        : await DB.where('Announcements', { course_id: [''].concat(Object.keys(roles)) });
      return rows
        .filter(function (a) { return courseId ? a.course_id === courseId : (!a.course_id || roles[a.course_id]); })
        .map(function (a) {
          const au = users[a.user_id];
          return {
            id: a.id, course_id: a.course_id, course: a.course_id && courses[a.course_id] ? courses[a.course_id].fullname : '',
            title: a.title, message: a.message, created_at: num_(a.created_at), author: au ? briefUser_(au) : { name: 'Admin' }
          };
        })
        .sort(function (a, b) { return b.created_at - a.created_at; })
        .slice(0, limit || 50);
    }

    /** Kuis yang belum selesai milik siswa (mis. setelah PC mati listrik / internet putus) untuk tombol "Lanjutkan" di dasbor. */
    async function openQuizzes_(u, roles, x, cById) {
      const open = await DB.where('Attempts', { user_id: u.id, status: 'inprogress' }, function (t) { return !bool_(t.preview); });
      if (!open.length) return [];
      roles = roles || await userCourseRoles_(u);
      x = x || await courseStatsCtx_(u, roles);
      cById = cById || mapBy_((await DB.all('Courses')).filter(function (c) { return roles[c.id] && (roles[c.id] === 'teacher' || bool_(c.visible)); }), 'id');
      const now = now_(), modById = mapBy_(x.mods, 'id'), out = [];
      open.forEach(function (t) {
        const m = modById[t.module_id], c = m && cById[m.course_id];
        if (!m || !c || roles[m.course_id] !== 'student' || !visibleForStudent_(m, x.secVis, x.uid)) return;
        const cfg = json_(m.config, {}), o = {
          id: m.id, title: m.title, course: c.fullname, pause: pauseMode_(cfg), exam: !!cfg.exam,
          answered: Object.keys(json_(t.answers, {})).length, total: json_(t.layout, []).length,
          last_seen: num_(t.last_seen) || num_(t.started_at)
        };
        if (o.pause) o.remaining = Math.max(0, attemptRemaining_(cfg, attemptClock_(t, now).time_used));
        else {
          const dl = attemptDeadline_(t, m, cfg);
          if (dl && now > dl + 90000) return;        // waktu sudah habis; akan dinilai otomatis saat dibuka
          if (dl) o.remaining = Math.max(0, dl - now);
        }
        out.push(o);
      });
      return out.sort(function (a, b) { return b.last_seen - a.last_seen; });   // yang terakhir dikerjakan lebih dulu
    }

    async function actDashboard_(ctx) {
      const u = ctx.user, roles = await userCourseRoles_(u), x = await courseStatsCtx_(u, roles), cats = mapBy_(await DB.all('Categories'), 'id');
      const courses = (await DB.all('Courses'))
        .filter(function (c) { return roles[c.id] && (roles[c.id] === 'teacher' || bool_(c.visible)); })
        .map(function (c) { return courseCard_(c, roles[c.id], cats, x); })
        .sort(function (a, b) { return a.fullname.localeCompare(b.fullname); });
      const cById = mapBy_(courses, 'id'), now = now_();
      const gradableIds = x.mods.filter(function (m) { return GRADABLE.indexOf(m.type) >= 0; }).map(function (m) { return m.id; });
      const tModIds = x.mods.filter(function (m) { return roles[m.course_id] === 'teacher' && m.type === 'assign'; }).map(function (m) { return m.id; });
      const subs = (await DB.where('Submissions', { module_id: tModIds, status: 'submitted' }))
        .concat((await DB.where('Submissions', { user_id: u.id, module_id: gradableIds })).filter(function (s) { return tModIds.indexOf(s.module_id) < 0; }));
      const subCount = {}, need = {};
      subs.forEach(function (s) {
        if (s.status !== 'submitted') return;
        subCount[s.module_id] = (subCount[s.module_id] || 0) + 1;
        if (s.grade === '') need[s.module_id] = (need[s.module_id] || 0) + 1;
      });
      const timeline = [];
      x.mods.forEach(function (m) {
        if (GRADABLE.indexOf(m.type) < 0) return;
        const c = cById[m.course_id], due = num_(m.due_date);
        if (!c || !due) return;
        const role = roles[m.course_id];
        if (role === 'student') {
          if (!visibleForStudent_(m, x.secVis, x.uid) || x.compl[m.id] || due < now - 60 * 864e5) return;
        } else if (due < now - 7 * 864e5) return;
        timeline.push({
          id: m.id, type: m.type, exam: isExam_(m), title: m.title, course_id: c.id, course: c.fullname, due: due, overdue: due < now, role: role,
          need: need[m.id] || 0, submitted: subCount[m.id] || 0, students: x.studentCount[m.course_id] || 0
        });
      });
      timeline.sort(function (a, b) { return a.due - b.due; });

      const stats = {}, recent = [];
      const teacherCourses = courses.filter(function (c) { return c.role === 'teacher'; });
      const studentCourses = courses.filter(function (c) { return c.role === 'student'; });
      const modById = mapBy_(x.mods, 'id');
      if (u.role === 'admin') {
        const all = await DB.all('Users');
        stats.users = all.length;
        stats.teachers = all.filter(function (v) { return v.role === 'teacher'; }).length;
        stats.students = all.filter(function (v) { return v.role === 'student'; }).length;
        stats.courses = courses.length;
        stats.toGrade = teacherCourses.reduce(function (s, c) { return s + (c.toGrade || 0); }, 0);
      } else if (u.role === 'teacher' || teacherCourses.length) {
        const uniq = {};
        const tcids = Object.keys(roles).filter(function (k) { return roles[k] === 'teacher'; });
        (await DB.where('Enrolments', { course_id: tcids, role: 'student' })).forEach(function (e) { uniq[e.user_id] = 1; });
        stats.courses = teacherCourses.length;
        stats.students = Object.keys(uniq).length;
        stats.toGrade = teacherCourses.reduce(function (s, c) { return s + (c.toGrade || 0); }, 0);
        stats.activities = x.mods.filter(function (m) { return roles[m.course_id] === 'teacher' && m.type !== 'label'; }).length;
      }
      if (studentCourses.length) {
        stats.myCourses = studentCourses.length;
        stats.progress = studentCourses.length ? Math.round(studentCourses.reduce(function (s, c) { return s + c.progress.pct; }, 0) / studentCourses.length) : 0;
        stats.pending = timeline.filter(function (t) { return t.role === 'student' && !t.overdue; }).length;
        stats.overdue = timeline.filter(function (t) { return t.role === 'student' && t.overdue; }).length;
      }
      // Aktivitas terbaru
      if (teacherCourses.length) {
        subs.filter(function (s) { const m = modById[s.module_id]; return m && roles[m.course_id] === 'teacher' && s.status === 'submitted'; })
          .sort(function (a, b) { return num_(b.submitted_at) - num_(a.submitted_at); }).slice(0, 6)
          .forEach(function (s) {
            const m = modById[s.module_id], st = x.users[s.user_id];
            recent.push({ kind: 'submission', module_id: m.id, title: m.title, course: (cById[m.course_id] || {}).fullname, who: st ? st.name : '(dihapus)', color: st ? st.color : '#999', time: num_(s.submitted_at), graded: s.grade !== '' });
          });
      } else {
        subs.filter(function (s) { return s.user_id === u.id && s.grade !== '' && modById[s.module_id]; }).forEach(function (s) {
          const m = modById[s.module_id];
          recent.push({ kind: 'grade', module_id: m.id, title: m.title, course: (cById[m.course_id] || {}).fullname, grade: num_(s.grade), max: num_(m.max_grade, 100), time: num_(s.graded_at) });
        });
        (await DB.where('Attempts', { user_id: u.id, status: 'finished' })).filter(function (t) { return !bool_(t.preview) && modById[t.module_id]; }).forEach(function (t) {
          const m = modById[t.module_id];
          recent.push({ kind: 'quiz', module_id: m.id, attempt_id: t.id, title: m.title, course: (cById[m.course_id] || {}).fullname, grade: num_(t.grade), max: num_(m.max_grade, 100), time: num_(t.finished_at) });
        });
        recent.sort(function (a, b) { return b.time - a.time; });
        recent.splice(6);
      }
      return { courses: courses, timeline: timeline, announcements: await announcementsFor_(u, roles, null, 5), stats: stats, recent: recent, openQuizzes: await openQuizzes_(u, roles, x, cById) };
    }

    async function actCatalog_(ctx) {
      const u = ctx.user, roles = await userCourseRoles_(u), users = await usersMap_(), teachers = {}, count = {};
      (await DB.all('Enrolments')).forEach(function (e) {
        if (e.role === 'teacher' && users[e.user_id]) (teachers[e.course_id] = teachers[e.course_id] || []).push(users[e.user_id].name);
        if (e.role === 'student') count[e.course_id] = (count[e.course_id] || 0) + 1;
      });
      const courses = (await DB.all('Courses'))
        .filter(function (c) { return bool_(c.visible) || roles[c.id] === 'teacher'; })
        .map(function (c) {
          return {
            id: c.id, fullname: c.fullname, shortname: c.shortname, category_id: c.category_id, cover: num_(c.cover),
            summary: plain_(c.summary).slice(0, 220), teachers: teachers[c.id] || [], students: count[c.id] || 0,
            enrolled: !!roles[c.id], role: roles[c.id] || null, selfEnrol: !!c.enrol_key, visible: bool_(c.visible)
          };
        })
        .sort(function (a, b) { return a.fullname.localeCompare(b.fullname); });
      return { categories: (await DB.all('Categories')).map(catOut_).sort(bySort_), courses: courses };
    }

    /* ===========================================================================
     *  AKSI: HALAMAN MAPEL
     * ========================================================================= */
    function quizGrade_(atts, method) {
      if (!atts || !atts.length) return null;
      const sorted = atts.slice().sort(function (a, b) { return num_(a.started_at) - num_(b.started_at); });
      const g = sorted.map(function (t) { return num_(t.grade); });
      if (method === 'first') return g[0];
      if (method === 'last') return g[g.length - 1];
      if (method === 'average') return round2_(g.reduce(function (s, v) { return s + v; }, 0) / g.length);
      return Math.max.apply(null, g);
    }

    async function actCourse_(ctx, p) {
      const u = ctx.user, a = await courseAccess_(u, p.id), c = a.course;
      const users = await usersMap_();
      const enrols = await DB.where('Enrolments', { course_id: c.id });
      const teachers = enrols.filter(function (e) { return e.role === 'teacher'; }).map(function (e) { return users[e.user_id]; })
        .filter(Boolean).map(function (t) { return { id: t.id, name: t.name, color: t.color }; });
      const cat = await DB.get('Categories', c.category_id);
      const isT = a.role === 'teacher';
      const out = { course: courseOut_(c, isT), category: cat ? cat.name : '', teachers: teachers, role: a.role };
      if (!a.role) {
        if (!bool_(c.visible)) fail_('Mapel tidak tersedia.');
        out.needEnrol = true;
        out.selfEnrol = !!c.enrol_key;
        return out;
      }
      let sections = (await DB.where('Sections', { course_id: c.id })).sort(bySort_);
      const secVis = {};
      sections.forEach(function (s) { secVis[s.id] = isT ? bool_(s.visible) : secVisible_(s, u.id); });
      if (!isT) sections = sections.filter(function (s) { return secVis[s.id]; });
      let mods = (await DB.where('Modules', { course_id: c.id }, null, { light: true })).sort(bySort_);
      if (!isT) mods = mods.filter(function (m) { return visibleForStudent_(m, secVis, u.id); });
      const modIdList = mods.map(function (m) { return m.id; }), info = {}, compl = {};
      (await DB.where('Completions', { user_id: u.id, module_id: modIdList })).forEach(function (x) { compl[x.module_id] = 1; });
      const modType = {};
      mods.forEach(function (m) { modType[m.id] = m; });
      if (isT) {
        (await DB.where('Submissions', { module_id: modIdList, status: 'submitted' })).forEach(function (s) {
          const i = info[s.module_id] = info[s.module_id] || { submitted: 0, need: 0 };
          i.submitted++;
          if (s.grade === '') i.need++;
        });
        (await DB.where('Attempts', { module_id: modIdList, status: 'finished' })).forEach(function (t) {
          if (bool_(t.preview)) return;
          const i = info[t.module_id] = info[t.module_id] || {};
          i.attempts = (i.attempts || 0) + 1;
        });
        (await DB.where('Posts', { module_id: modIdList, parent_id: null })).forEach(function (t) {
          const i = info[t.module_id] = info[t.module_id] || {};
          i.discussions = (i.discussions || 0) + 1;
        });
        out.studentCount = enrols.filter(function (e) { return e.role === 'student' && users[e.user_id]; }).length;
      } else {
        (await DB.where('Submissions', { user_id: u.id, module_id: modIdList })).forEach(function (s) {
          info[s.module_id] = { status: s.status, grade: s.grade === '' ? null : num_(s.grade) };
        });
        const at = {};
        (await DB.where('Attempts', { user_id: u.id, module_id: modIdList, status: 'finished' })).forEach(function (t) {
          if (!bool_(t.preview)) (at[t.module_id] = at[t.module_id] || []).push(t);
        });
        Object.keys(at).forEach(function (mid) {
          info[mid] = { attempts: at[mid].length, grade: quizGrade_(at[mid], json_(modType[mid].config, {}).grade_method) };
        });
      }
      const outMods = mods.map(function (m) { const o = modOut_(m, false, isT); o.done = !!compl[m.id]; o.info = info[m.id] || null; return o; });
      out.sections = sections.map(function (s) {
        const so = secOut_(s, isT);
        so.modules = outMods.filter(function (m) { return m.section_id === s.id; });
        return so;
      });
      if (!isT) {
        const track = outMods.filter(function (m) { return m.type !== 'label'; });
        const done = track.filter(function (m) { return m.done; }).length;
        out.progress = { done: done, total: track.length, pct: track.length ? Math.round(done / track.length * 100) : 0 };
      }
      out.announcements = await announcementsFor_(u, null, c.id, 3);
      return out;
    }

    async function actEnrolSelf_(ctx, p) {
      const u = ctx.user, c = await DB.get('Courses', p.id);
      if (!c || !bool_(c.visible)) fail_('Mapel tidak tersedia.');
      if (await DB.find('Enrolments', { course_id: c.id, user_id: u.id })) return true;
      if (!c.enrol_key) fail_('Mapel ini tidak membuka pendaftaran mandiri. Hubungi guru pengampu.');
      if (str_(p.key).trim() !== str_(c.enrol_key).trim()) fail_('Kunci pendaftaran salah.');
      await DB.insert('Enrolments', { id: uid_('e'), course_id: c.id, user_id: u.id, role: 'student', created_at: now_() }, { ignoreDup: true });
      return true;
    }

    async function actSaveCourse_(ctx, p) {
      const u = ctx.user;
      const fullname = str_(p.fullname).trim().slice(0, 150), shortname = str_(p.shortname).trim().slice(0, 40);
      if (!fullname) fail_('Nama lengkap mata pelajaran wajib diisi.');
      if (!shortname) fail_('Nama singkat mata pelajaran wajib diisi.');
      if ((await DB.all('Courses')).some(function (c) { return c.shortname.toLowerCase() === shortname.toLowerCase() && c.id !== p.id; })) fail_('Nama singkat "' + shortname + '" sudah dipakai mata pelajaran lain.');
      const rec = {
        category_id: str_(p.category_id), fullname: fullname, shortname: shortname, summary: limit_(p.summary, 40000, 'Ringkasan'),
        enrol_key: str_(p.enrol_key).trim().slice(0, 60), cover: num_(p.cover), visible: p.visible === false ? '0' : '1',
        start_date: num_(p.start_date) || '', end_date: num_(p.end_date) || ''
      };
      if (p.id) {
        await requireCourse_(u, p.id, true);
        await DB.update('Courses', p.id, rec);
        return { id: p.id };
      }
      if (u.role === 'student') fail_('Hanya guru atau admin yang dapat membuat mata pelajaran.');
      const id = uid_('c');
      rec.id = id; rec.created_by = u.id; rec.created_at = now_();
      await DB.insert('Courses', rec);
      const n = Math.max(0, Math.min(52, num_(p.sections, 4)));
      const secs = [{ id: uid_('s'), course_id: id, title: 'Umum', summary: '', sort: 0, visible: '1' }];
      for (let i = 1; i <= n; i++) secs.push({ id: uid_('s') + i, course_id: id, title: 'Topik ' + i, summary: '', sort: i, visible: '1' });
      await DB.insertMany('Sections', secs);
      if (u.role === 'teacher') await DB.insert('Enrolments', { id: uid_('e'), course_id: id, user_id: u.id, role: 'teacher', created_at: now_() });
      return { id: id };
    }

    async function deleteModulesData_(ids) {
      const list = Object.keys(ids);
      if (!list.length) return;
      for (const t of ['Questions', 'Attempts', 'Submissions', 'Posts', 'Completions']) {
        await DB.removeWhere(t, { module_id: list });
      }
      await DB.run('delete from lms.exam_seen where module_id = any($1::text[])', [list]);
    }

    async function actDeleteCourse_(ctx, p) {
      await requireCourse_(ctx.user, p.id, true);
      const ids = idSet_(await DB.where('Modules', { course_id: p.id }, null, { light: true }));
      await deleteModulesData_(ids);
      await DB.removeWhere('Modules', { course_id: p.id });
      await DB.removeWhere('Sections', { course_id: p.id });
      await DB.removeWhere('Enrolments', { course_id: p.id });
      await DB.removeWhere('Announcements', { course_id: p.id });
      await DB.remove('Courses', p.id);
      return true;
    }

    /* ---------- Topik (Section) ---------- */
    async function actSaveSection_(ctx, p) {
      const u = ctx.user, title = str_(p.title).trim().slice(0, 150), summary = limit_(p.summary, 40000, 'Ringkasan');
      if (p.id) {
        const s = await DB.get('Sections', p.id);
        if (!s) fail_('Topik tidak ditemukan.');
        await requireCourse_(u, s.course_id, true);
        await DB.update('Sections', p.id, { title: title || s.title, summary: summary, visible: p.visible === false ? '0' : '1' });
        return { id: p.id };
      }
      await requireCourse_(u, p.course_id, true);
      const sort = (await DB.where('Sections', { course_id: p.course_id })).reduce(function (mx, s) { return Math.max(mx, num_(s.sort)); }, -1) + 1;
      const id = uid_('s');
      await DB.insert('Sections', { id: id, course_id: p.course_id, title: title || ('Topik ' + sort), summary: summary, sort: sort, visible: p.visible === false ? '0' : '1' });
      return { id: id };
    }

    async function actDeleteSection_(ctx, p) {
      const s = await DB.get('Sections', p.id);
      if (!s) fail_('Topik tidak ditemukan.');
      await requireCourse_(ctx.user, s.course_id, true);
      const secs = (await DB.where('Sections', { course_id: s.course_id })).sort(bySort_);
      if (secs[0] && secs[0].id === s.id) fail_('Topik pertama ("Umum") tidak dapat dihapus.');
      const ids = idSet_(await DB.where('Modules', { section_id: s.id }, null, { light: true }));
      await deleteModulesData_(ids);
      await DB.removeWhere('Modules', { section_id: s.id });
      await DB.remove('Sections', s.id);
      return true;
    }

    async function actMoveSection_(ctx, p) {
      const s = await DB.get('Sections', p.id);
      if (!s) fail_('Topik tidak ditemukan.');
      await requireCourse_(ctx.user, s.course_id, true);
      const secs = (await DB.where('Sections', { course_id: s.course_id })).sort(bySort_);
      const i = secs.findIndex(function (x) { return x.id === s.id; }), j = i + (num_(p.dir) < 0 ? -1 : 1);
      if (i <= 0 || j <= 0 || j >= secs.length) return false;
      const t = secs[i]; secs[i] = secs[j]; secs[j] = t;
      for (let k = 0; k < secs.length; k++) if (num_(secs[k].sort) !== k) await DB.update('Sections', secs[k].id, { sort: k });
      return true;
    }

    async function actToggleSection_(ctx, p) {
      const s = await DB.get('Sections', p.id);
      if (!s) fail_('Topik tidak ditemukan.');
      await requireCourse_(ctx.user, s.course_id, true);
      const r = await DB.update('Sections', s.id, { visible: bool_(s.visible) ? '0' : '1' });
      return { visible: bool_(r.visible) };
    }

    /* ---------- Aktivitas & Sumber Daya (Module) ---------- */
    async function nextModSort_(secId) {
      return (await DB.where('Modules', { section_id: secId }, null, { light: true })).reduce(function (mx, m) { return Math.max(mx, num_(m.sort)); }, -1) + 1;
    }

    function buildConfig_(t, c) {
      c = c || {};
      switch (t) {
        case 'page': return { body: str_(c.body) };
        case 'url': {
          let url = str_(c.url).trim();
          if (!url) fail_('URL wajib diisi.');
          if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
          return { url: url };
        }
        case 'assign': {
          const types = (Array.isArray(c.types) ? c.types : ['text', 'file']).filter(function (x) { return x === 'text' || x === 'file'; });
          if (!types.length) fail_('Pilih minimal satu jenis kiriman (teks daring atau unggah berkas).');
          return { types: types, max_files: Math.max(1, Math.min(10, num_(c.max_files, 3))), allow_late: c.allow_late !== false };
        }
        case 'quiz': return {
          time_limit: Math.max(0, Math.min(600, num_(c.time_limit))), attempts: Math.max(0, Math.min(50, num_(c.attempts, 1))),
          grade_method: ['highest', 'average', 'first', 'last'].indexOf(c.grade_method) >= 0 ? c.grade_method : 'highest',
          shuffle: !!c.shuffle, shuffle_options: !!c.shuffle_options, review: c.review !== false,
          pick: Math.max(0, Math.min(500, Math.floor(num_(c.pick)))),  // 0 = semua soal; N = ambil N soal acak dari bank per percobaan
          pause_offline: c.pause_offline !== false,                      // waktu dijeda saat koneksi siswa terputus
          // --- Mode ujian (anti-curang) ---
          exam: !!c.exam,
          exam_token: str_(c.exam_token).replace(/\s+/g, '').toUpperCase().slice(0, 20),
          exam_max: Math.max(1, Math.min(50, Math.floor(num_(c.exam_max, 3)))),          // batas pelanggaran
          exam_action: ['lock', 'submit', 'log'].indexOf(c.exam_action) >= 0 ? c.exam_action : 'lock',
          exam_fullscreen: c.exam_fullscreen !== false,
          exam_copy: c.exam_copy !== false,          // blokir salin/tempel/cetak
          exam_watermark: c.exam_watermark !== false,
          exam_single: c.exam_single !== false,      // satu perangkat/tab
          exam_lockpages: c.exam_lockpages !== false, // halaman lain LMS terkunci selama ujian
          grade_only: !!c.grade_only                   // setelah selesai siswa hanya melihat nilai (tanpa soal/jawaban/kunci)
        };
        case 'forum': return { teacher_only: !!c.teacher_only };
      }
      return {};
    }

    async function actSaveModule_(ctx, p) {
      const u = ctx.user;
      let m = null, courseId, type;
      if (p.id) {
        m = await DB.get('Modules', p.id);
        if (!m) fail_('Aktivitas tidak ditemukan.');
        courseId = m.course_id; type = m.type;
      } else {
        type = str_(p.type);
        if (MOD_TYPES.indexOf(type) < 0) fail_('Jenis aktivitas tidak dikenal.');
        courseId = str_(p.course_id);
      }
      await requireCourse_(u, courseId, true);
      const sec = await DB.get('Sections', p.section_id || (m && m.section_id));
      if (!sec || sec.course_id !== courseId) fail_('Topik tujuan tidak valid.');
      const title = str_(p.title).trim().slice(0, 200);
      if (!title && type !== 'label') fail_('Judul wajib diisi.');
      const old = m ? json_(m.config, {}) : {};
      const cfg = buildConfig_(type, p.config);
      if (type === 'file') {
        if (p.upload && p.upload.ref) cfg.file = await takeUpload_(u, p.upload.ref, 'material');
        else if (p.upload && p.upload.data) cfg.file = await saveUpload_(p.upload, 'Materi');
        else if (old.file) cfg.file = old.file;
        if (!cfg.file) fail_('Pilih berkas untuk diunggah.');
      }
      const rec = {
        section_id: sec.id, title: title || 'Teks & Media', intro: limit_(p.intro, 45000, 'Deskripsi/isi'),
        config: JSON.stringify(cfg), visible: p.visible === false ? '0' : '1',
        open_date: num_(p.open_date) || '', due_date: num_(p.due_date) || '',
        max_grade: GRADABLE.indexOf(type) >= 0 ? Math.max(1, Math.min(1000, num_(p.max_grade, 100))) : ''
      };
      if (rec.config.length > 45000) fail_('Isi materi terlalu panjang (maks ±45.000 karakter). Bagi menjadi beberapa halaman.');
      if (rec.open_date && rec.due_date && rec.due_date < rec.open_date) fail_('Batas waktu harus setelah tanggal dibuka.');
      if (m) {
        if (m.section_id !== sec.id) rec.sort = await nextModSort_(sec.id);
        await DB.update('Modules', m.id, rec);
        return { id: m.id };
      }
      rec.id = uid_('m'); rec.course_id = courseId; rec.type = type; rec.sort = await nextModSort_(sec.id); rec.created_at = now_();
      await DB.insert('Modules', rec);
      return { id: rec.id };
    }

    async function actDeleteModule_(ctx, p) {
      const m = await DB.get('Modules', p.id);
      if (!m) fail_('Aktivitas tidak ditemukan.');
      await requireCourse_(ctx.user, m.course_id, true);
      const ids = {}; ids[m.id] = 1;
      await deleteModulesData_(ids);
      await DB.remove('Modules', m.id);
      return true;
    }

    async function actMoveModule_(ctx, p) {
      const m = await DB.get('Modules', p.id);
      if (!m) fail_('Aktivitas tidak ditemukan.');
      await requireCourse_(ctx.user, m.course_id, true);
      const list = (await DB.where('Modules', { section_id: m.section_id }, null, { light: true })).sort(bySort_);
      const i = list.findIndex(function (x) { return x.id === m.id; }), j = i + (num_(p.dir) < 0 ? -1 : 1);
      if (j < 0 || j >= list.length) return false;
      const t = list[i]; list[i] = list[j]; list[j] = t;
      for (let k = 0; k < list.length; k++) if (num_(list[k].sort) !== k) await DB.update('Modules', list[k].id, { sort: k });
      return true;
    }

    /** "Sembunyikan…": semua siswa / tidak ada siswa / hanya siswa terpilih / semua kecuali siswa terpilih. */
    async function actSetAccess_(ctx, p) {
      const isSec = p.kind === 'section', table = isSec ? 'Sections' : 'Modules';
      const row = await DB.get(table, p.id);
      if (!row) fail_(isSec ? 'Topik tidak ditemukan.' : 'Aktivitas tidak ditemukan.');
      await requireCourse_(ctx.user, row.course_id, true);
      const mode = ['all', 'none', 'only', 'except'].indexOf(p.mode) >= 0 ? p.mode : fail_('Pilihan visibilitas tidak valid.');
      let access = '';
      if (mode === 'only' || mode === 'except') {
        const enrolled = {};
        (await DB.where('Enrolments', { course_id: row.course_id, role: 'student' })).forEach(function (e) { enrolled[e.user_id] = 1; });
        const seen = {}, users = (Array.isArray(p.users) ? p.users : []).map(String).filter(function (id) {
          if (!enrolled[id] || seen[id]) return false;
          seen[id] = 1; return true;
        }).slice(0, 5000);
        if (!users.length) fail_('Pilih minimal satu siswa.');
        access = JSON.stringify({ mode: mode, users: users });
      }
      const r = await DB.update(table, row.id, { visible: mode === 'none' ? '0' : '1', access: access });
      return { visible: bool_(r.visible), access: access_(r.access) };
    }

    async function actToggleModule_(ctx, p) {
      const m = await DB.get('Modules', p.id);
      if (!m) fail_('Aktivitas tidak ditemukan.');
      await requireCourse_(ctx.user, m.course_id, true);
      const r = await DB.update('Modules', m.id, { visible: bool_(m.visible) ? '0' : '1' });
      return { visible: bool_(r.visible) };
    }

    async function actDuplicateModule_(ctx, p) {
      const m = await DB.get('Modules', p.id);
      if (!m) fail_('Aktivitas tidak ditemukan.');
      await requireCourse_(ctx.user, m.course_id, true);
      const id = uid_('m');
      const copy = Object.assign({}, m, { id: id, title: (m.title + ' (salinan)').slice(0, 200), sort: num_(m.sort) + 0.5, created_at: now_() });
      await DB.insert('Modules', copy);
      const list = (await DB.where('Modules', { section_id: m.section_id }, null, { light: true })).sort(bySort_);
      for (let k = 0; k < list.length; k++) if (num_(list[k].sort) !== k) await DB.update('Modules', list[k].id, { sort: k });
      if (m.type === 'quiz') {
        await DB.insertMany('Questions', (await DB.where('Questions', { module_id: m.id })).sort(bySort_).map(function (q, k) {
          return Object.assign({}, q, { id: uid_('q') + k, module_id: id });
        }));
      }
      return { id: id };
    }

    async function actToggleCompletion_(ctx, p) {
      const u = ctx.user, a = await moduleAccess_(u, p.id);
      if (a.role !== 'student') fail_('Penanda selesai hanya untuk siswa.');
      if (GRADABLE.indexOf(a.module.type) >= 0) fail_('Aktivitas ini selesai otomatis setelah dikerjakan.');
      const c = await DB.find('Completions', { module_id: p.id, user_id: u.id });
      if (c) { await DB.remove('Completions', c.id); return { done: false }; }
      await markComplete_(p.id, u.id);
      return { done: true };
    }

    /* ---------- Halaman aktivitas ---------- */
    async function actModule_(ctx, p) {
      const u = ctx.user, a = await moduleAccess_(u, p.id), m = a.module, c = a.course, isT = a.role === 'teacher';
      const cfg = json_(m.config, {}), sec = await DB.get('Sections', m.section_id);
      const out = {
        module: modOut_(m, true, isT), course: { id: c.id, fullname: c.fullname, shortname: c.shortname, cover: num_(c.cover) },
        section: sec ? { id: sec.id, title: sec.title } : null, role: a.role
      };
      const secs = (await DB.where('Sections', { course_id: c.id })).sort(bySort_);
      const secOrder = {}, secVis = {};
      secs.forEach(function (s, i) { secOrder[s.id] = i; secVis[s.id] = secVisible_(s, u.id); });
      let list = (await DB.where('Modules', { course_id: c.id }, null, { light: true })).filter(function (x) { return x.type !== 'label' && secOrder[x.section_id] !== undefined; });
      if (!isT) list = list.filter(function (x) { return visibleForStudent_(x, secVis, u.id); });
      list.sort(function (x, y) { return (secOrder[x.section_id] - secOrder[y.section_id]) || (num_(x.sort) - num_(y.sort)); });
      const i = list.findIndex(function (x) { return x.id === m.id; });
      const nav = function (x) { return x ? { id: x.id, title: x.title, type: x.type, exam: isExam_(x) } : null; };
      out.prev = nav(list[i - 1]);
      out.next = nav(list[i + 1]);
      out.jump = list.map(nav);
      out.done = !!(await DB.find('Completions', { module_id: m.id, user_id: u.id }));
      if (!isT && ['page', 'url', 'file'].indexOf(m.type) >= 0 && !out.done) { await markComplete_(m.id, u.id); out.done = true; }
      if (m.type === 'assign') Object.assign(out, await assignView_(u, m, cfg, isT, c, sec));
      if (m.type === 'quiz') Object.assign(out, await quizView_(u, m, cfg, isT, c, sec));
      if (m.type === 'forum') Object.assign(out, await forumView_(u, m, cfg, isT));
      return out;
    }
