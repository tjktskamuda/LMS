
    /* ===========================================================================
     *  AKSI: FORUM
     * ========================================================================= */
    async function forumView_(u, m, cfg, isT) {
      const users = await usersMap_();
      const posts = await DB.where('Posts', { module_id: m.id });
      const byDisc = {};
      posts.forEach(function (x) { (byDisc[x.discussion_id] = byDisc[x.discussion_id] || []).push(x); });
      const discussions = posts.filter(function (x) { return !x.parent_id; }).map(function (r) {
        const list = byDisc[r.id] || [r];
        const last = list.reduce(function (mx, x) { return num_(x.created_at) > num_(mx.created_at) ? x : mx; }, r);
        const au = users[r.user_id], lu = users[last.user_id];
        return {
          id: r.id, subject: r.subject, excerpt: plain_(r.message).slice(0, 180), author: au ? briefUser_(au) : { name: '(dihapus)' },
          created_at: num_(r.created_at), replies: list.length - 1, last_at: num_(last.created_at), last_by: lu ? lu.name : ''
        };
      }).sort(function (a, b) { return b.last_at - a.last_at; });
      return { discussions: discussions, canStart: isT || !cfg.teacher_only };
    }

    async function actDiscussion_(ctx, p) {
      const u = ctx.user, root = await DB.get('Posts', p.id);
      if (!root || root.parent_id) fail_('Diskusi tidak ditemukan.');
      const a = await moduleAccess_(u, root.module_id), users = await usersMap_();
      const raw = await DB.where('Posts', { discussion_id: root.id });
      const posts = raw
        .sort(function (x, y) { return num_(x.created_at) - num_(y.created_at); })
        .map(function (x) {
          const au = users[x.user_id];
          return {
            id: x.id, parent_id: x.parent_id, subject: x.subject, message: x.message, created_at: num_(x.created_at),
            author: au ? briefUser_(au) : { name: '(dihapus)' }, mine: x.user_id === u.id,
            canDelete: a.role === 'teacher' || (x.user_id === u.id && !othersReplied_(raw, x, u.id))
          };
        });
      return {
        module: { id: a.module.id, title: a.module.title }, course: { id: a.course.id, fullname: a.course.fullname },
        discussion: { id: root.id, subject: root.subject }, posts: posts, role: a.role
      };
    }

    /** Apakah pesan x (beserta turunannya) sudah dibalas oleh pengguna lain? */
    function postTree_(all, x) {
      const del = {};
      del[x.id] = 1;
      if (!x.parent_id) { all.forEach(function (r) { del[r.id] = 1; }); return del; }
      let grew = true;
      while (grew) {
        grew = false;
        all.forEach(function (r) { if (!del[r.id] && del[r.parent_id]) { del[r.id] = 1; grew = true; } });
      }
      return del;
    }
    function othersReplied_(all, x, uid) {
      const t = postTree_(all, x);
      return all.some(function (r) { return t[r.id] && r.id !== x.id && r.user_id !== uid; });
    }

    async function actForumPost_(ctx, p) {
      const u = ctx.user;
      let root = null, modId = p.module_id;
      if (p.discussion_id) {
        root = await DB.get('Posts', p.discussion_id);
        if (!root) fail_('Diskusi tidak ditemukan.');
        modId = root.module_id;
      }
      const a = await moduleAccess_(u, modId), m = a.module;
      if (m.type !== 'forum') fail_('Bukan forum.');
      const cfg = json_(m.config, {});
      const message = limit_(p.message, 30000, 'Pesan');
      if (!hasContent_(message)) fail_('Pesan tidak boleh kosong.');
      const id = uid_('p');
      if (!root) {
        if (cfg.teacher_only && a.role !== 'teacher') fail_('Hanya guru yang dapat memulai diskusi di forum ini.');
        const subject = str_(p.subject).trim().slice(0, 200);
        if (!subject) fail_('Judul diskusi wajib diisi.');
        await DB.insert('Posts', { id: id, module_id: m.id, discussion_id: id, parent_id: '', user_id: u.id, subject: subject, message: message, created_at: now_() });
      } else {
        const parent = p.parent_id ? await DB.get('Posts', p.parent_id) : root;
        if (!parent || parent.discussion_id !== root.id) fail_('Pesan yang dibalas tidak ditemukan.');
        await DB.insert('Posts', { id: id, module_id: m.id, discussion_id: root.id, parent_id: parent.id, user_id: u.id, subject: 'Re: ' + root.subject, message: message, created_at: now_() });
      }
      if (a.role === 'student') await markComplete_(m.id, u.id);
      return { id: id, discussion_id: root ? root.id : id };
    }

    async function actDeletePost_(ctx, p) {
      const u = ctx.user, x = await DB.get('Posts', p.id);
      if (!x) fail_('Pesan tidak ditemukan.');
      const a = await moduleAccess_(u, x.module_id);
      if (x.user_id !== u.id && a.role !== 'teacher') fail_('Anda tidak berhak menghapus pesan ini.');
      const disc = await DB.where('Posts', { discussion_id: x.discussion_id });
      if (a.role !== 'teacher' && othersReplied_(disc, x, u.id)) fail_('Pesan yang sudah dibalas orang lain tidak dapat dihapus. Minta guru bila perlu dihapus.');
      if (!x.parent_id) {
        await DB.removeWhere('Posts', { discussion_id: x.id });
        return { discussionDeleted: true };
      }
      const del = postTree_(disc, x);
      await DB.removeWhere('Posts', { id: Object.keys(del) });
      return { discussionDeleted: false };
    }

    /* ===========================================================================
     *  AKSI: PESERTA
     * ========================================================================= */
    async function actParticipants_(ctx, p) {
      const a = await requireCourse_(ctx.user, p.course_id), isT = a.role === 'teacher', users = await usersMap_();
      const list = (await DB.where('Enrolments', { course_id: p.course_id })).map(function (e) {
        const x = users[e.user_id];
        if (!x) return null;
        const o = { id: x.id, name: x.name, color: x.color, role: e.role, kelas: x.kelas, enrolled_at: num_(e.created_at) };
        if (isT) { o.username = x.username; o.email = x.email; o.nisn = x.nisn; o.last_login = num_(x.last_login); }
        return o;
      }).filter(Boolean).sort(function (a, b) { return a.role === b.role ? a.name.localeCompare(b.name) : (a.role === 'teacher' ? -1 : 1); });
      return { participants: list, canManage: isT };
    }

    async function actEnrolCandidates_(ctx, p) {
      await requireCourse_(ctx.user, p.course_id, true);
      const enrolled = {};
      (await DB.where('Enrolments', { course_id: p.course_id })).forEach(function (e) { enrolled[e.user_id] = 1; });
      const all = (await DB.all('Users')).filter(function (x) { return x.status !== 'suspended' && x.role !== 'admin'; });
      const kelas = {};
      all.forEach(function (x) { if (x.role === 'student' && x.kelas) kelas[x.kelas] = (kelas[x.kelas] || 0) + (enrolled[x.id] ? 0 : 1); });
      return {
        users: all.filter(function (x) { return !enrolled[x.id]; })
          .map(function (x) { return { id: x.id, name: x.name, username: x.username, kelas: x.kelas, role: x.role, color: x.color }; }).sort(byName_),
        kelas: Object.keys(kelas).sort().map(function (k) { return { name: k, available: kelas[k] }; })
      };
    }

    async function actEnrolUsers_(ctx, p) {
      await requireCourse_(ctx.user, p.course_id, true);
      const role = p.role === 'teacher' ? 'teacher' : 'student', enrolled = {}, allUsers = await DB.all('Users'), valid = mapBy_(allUsers, 'id');
      (await DB.where('Enrolments', { course_id: p.course_id })).forEach(function (e) { enrolled[e.user_id] = 1; });
      let ids = (Array.isArray(p.user_ids) ? p.user_ids : []).filter(function (id) { return valid[id]; });
      if (p.kelas) ids = ids.concat(allUsers.filter(function (x) { return x.role === 'student' && x.status !== 'suspended' && x.kelas === p.kelas; }).map(function (x) { return x.id; }));
      const rows = [];
      ids.forEach(function (id, k) {
        if (enrolled[id]) return;
        enrolled[id] = 1;
        rows.push({ id: uid_('e') + k, course_id: p.course_id, user_id: id, role: role, created_at: now_() });
      });
      await DB.insertMany('Enrolments', rows, { ignoreDup: true });
      return { added: rows.length };
    }

    async function actUnenrol_(ctx, p) {
      await requireCourse_(ctx.user, p.course_id, true);
      if (p.user_id === ctx.user.id) fail_('Anda tidak dapat mengeluarkan diri sendiri.');
      await DB.removeWhere('Enrolments', { course_id: str_(p.course_id), user_id: str_(p.user_id) });
      return true;
    }

    async function actSetEnrolRole_(ctx, p) {
      await requireCourse_(ctx.user, p.course_id, true);
      if (p.user_id === ctx.user.id) fail_('Anda tidak dapat mengubah peran diri sendiri.');
      const e = await DB.find('Enrolments', { course_id: str_(p.course_id), user_id: str_(p.user_id) });
      if (!e) fail_('Peserta tidak ditemukan.');
      await DB.update('Enrolments', e.id, { role: p.role === 'teacher' ? 'teacher' : 'student' });
      return true;
    }

    /* ===========================================================================
     *  AKSI: NILAI
     * ========================================================================= */
    async function gradeItems_(courseId, includeHidden, uid) {
      const secs = (await DB.where('Sections', { course_id: courseId })).sort(bySort_), order = {}, vis = {};
      secs.forEach(function (s, i) { order[s.id] = i; vis[s.id] = secVisible_(s, uid); });
      return (await DB.where('Modules', { course_id: courseId, type: GRADABLE }, function (m) {
        return order[m.section_id] !== undefined && (includeHidden || visibleForStudent_(m, vis, uid));
      }, { light: true })).sort(function (a, b) { return (order[a.section_id] - order[b.section_id]) || (num_(a.sort) - num_(b.sort)); });
    }

    async function gradeMatrix_(items, userIds) {
      const itemIds = items.map(function (m) { return m.id; }), uset = {}, g = {}, cfg = {};
      userIds.forEach(function (id) { uset[id] = 1; g[id] = {}; });
      items.forEach(function (m) { cfg[m.id] = json_(m.config, {}); });
      const one = userIds.length === 1 ? { user_id: userIds[0] } : {};
      (await DB.where('Submissions', Object.assign({ module_id: itemIds }, one))).forEach(function (s) {
        if (uset[s.user_id] && s.grade !== '') g[s.user_id][s.module_id] = num_(s.grade);
      });
      const atts = {};
      (await DB.where('Attempts', Object.assign({ module_id: itemIds, status: 'finished' }, one))).forEach(function (t) {
        if (uset[t.user_id] && !bool_(t.preview)) {
          const k = t.user_id + '|' + t.module_id;
          (atts[k] = atts[k] || []).push(t);
        }
      });
      Object.keys(atts).forEach(function (k) {
        const i = k.indexOf('|'), uid = k.slice(0, i), mid = k.slice(i + 1);
        g[uid][mid] = quizGrade_(atts[k], cfg[mid].grade_method);
      });
      return g;
    }

    function courseTotal_(items, row) {
      let got = 0, max = 0, graded = 0;
      items.forEach(function (m) {
        const v = row[m.id];
        if (v !== undefined && v !== null) { got += v; max += num_(m.max_grade, 100); graded++; }
      });
      return { got: round2_(got), max: max, pct: max ? round2_(got / max * 100) : null, graded: graded, items: items.length };
    }

    async function actGradebook_(ctx, p) {
      const a = await requireCourse_(ctx.user, p.course_id, true), users = await usersMap_();
      const items = await gradeItems_(p.course_id, true);
      const students = (await DB.where('Enrolments', { course_id: p.course_id, role: 'student' }))
        .map(function (e) { return users[e.user_id]; }).filter(Boolean).sort(byName_);
      const g = await gradeMatrix_(items, students.map(function (s) { return s.id; })), totals = {};
      students.forEach(function (s) { totals[s.id] = courseTotal_(items, g[s.id]); });
      const secById = mapBy_(await DB.where('Sections', { course_id: p.course_id }), 'id');
      return {
        course: { id: a.course.id, fullname: a.course.fullname, shortname: a.course.shortname },
        items: items.map(function (m) {
          const o = { id: m.id, title: m.title, type: m.type, exam: isExam_(m), max_grade: num_(m.max_grade, 100), visible: bool_(m.visible) };
          const sec = secById[m.section_id];
          if (access_(m.access) || (sec && access_(sec.access))) {   // siswa yang tidak dituju aktivitas ini
            o.na = students.filter(function (s) { return !(accessOk_(m.access, s.id) && (!sec || accessOk_(sec.access, s.id))); }).map(function (s) { return s.id; });
          }
          return o;
        }),
        students: students.map(function (s) { return { id: s.id, name: s.name, username: s.username, kelas: s.kelas, nisn: s.nisn, color: s.color }; }),
        grades: g, totals: totals
      };
    }

    async function actMyGrades_(ctx, p) {
      const u = ctx.user, roles = await userCourseRoles_(u);
      const fb = {};
      (await DB.where('Submissions', { user_id: u.id })).forEach(function (s) { fb[s.module_id] = { feedback: s.feedback, graded_at: num_(s.graded_at) }; });
      const courses = (await DB.all('Courses')).filter(function (c) {
        return roles[c.id] === 'student' && bool_(c.visible) && (!p.course_id || c.id === p.course_id);
      });
      const out = [];
      for (const c of courses) {
        const items = await gradeItems_(c.id, false, u.id), row = (await gradeMatrix_(items, [u.id]))[u.id];
        out.push({
          course: { id: c.id, fullname: c.fullname, shortname: c.shortname, cover: num_(c.cover) },
          items: items.map(function (m) {
            const v = row[m.id];
            return {
              id: m.id, title: m.title, type: m.type, exam: isExam_(m), max_grade: num_(m.max_grade, 100), grade: v === undefined ? null : v,
              feedback: fb[m.id] ? fb[m.id].feedback : '', graded_at: fb[m.id] ? fb[m.id].graded_at : 0
            };
          }),
          total: courseTotal_(items, row)
        });
      }
      return out.sort(function (a, b) { return a.course.fullname.localeCompare(b.course.fullname); });
    }

    /* ===========================================================================
     *  AKSI: KALENDER, NOTIFIKASI, PENGUMUMAN, PENCARIAN
     * ========================================================================= */
    async function actCalendar_(ctx) {
      const u = ctx.user, roles = await userCourseRoles_(u), cids = Object.keys(roles), secVis = await sectionVis_(cids, u.id), compl = await completionSet_(u.id);
      const courses = mapBy_((await DB.all('Courses')).filter(function (c) { return roles[c.id] && (roles[c.id] === 'teacher' || bool_(c.visible)); }), 'id');
      const ev = [];
      (await DB.where('Modules', { course_id: cids, type: GRADABLE }, null, { light: true })).forEach(function (m) {
        const c = courses[m.course_id];
        if (!c || GRADABLE.indexOf(m.type) < 0) return;
        if (roles[m.course_id] === 'student' && !visibleForStudent_(m, secVis, u.id)) return;
        const due = num_(m.due_date), open = num_(m.open_date);
        const base = { module_id: m.id, type: m.type, exam: isExam_(m), title: m.title, course: c.fullname, course_id: c.id, done: !!compl[m.id], role: roles[m.course_id] };
        if (due) ev.push(Object.assign({ id: m.id + '-d', time: due, kind: 'due' }, base));
        if (open) ev.push(Object.assign({ id: m.id + '-o', time: open, kind: 'open' }, base));
      });
      return { events: ev.sort(function (a, b) { return a.time - b.time; }) };
    }

    async function actNotifications_(ctx) {
      const u = ctx.user, roles = await userCourseRoles_(u), cids = Object.keys(roles), users = await usersMap_(), now = now_();
      const courses = mapBy_(await DB.all('Courses'), 'id');
      const modList = await DB.where('Modules', { course_id: cids }, null, { light: true });
      const mods = mapBy_(modList, 'id');
      const cname = function (id) { return courses[id] ? courses[id].fullname : ''; };
      const secVis = await sectionVis_(cids, u.id);
      const seen = function (m) { return roles[m.course_id] !== 'student' || visibleForStudent_(m, secVis, u.id); };   // siswa: hanya aktivitas yang boleh ia lihat
      const out = [];
      (await announcementsFor_(u, roles, null, 12)).forEach(function (a) {
        if (now - a.created_at < 30 * 864e5) out.push({ kind: 'announce', title: a.title, text: plain_(a.message).slice(0, 140), time: a.created_at, link: a.course_id ? '/course/' + a.course_id + '/announcements' : '/dashboard', course: a.course });
      });
      const sMods = modList.filter(function (m) { return roles[m.course_id] === 'student' && m.type === 'assign'; }).map(function (m) { return m.id; });
      const tMods = modList.filter(function (m) { return roles[m.course_id] === 'teacher' && m.type === 'assign'; }).map(function (m) { return m.id; });
      const subs = (await DB.where('Submissions', { module_id: sMods, user_id: u.id })).concat(await DB.where('Submissions', { module_id: tMods, status: 'submitted' }));
      subs.forEach(function (s) {
        const m = mods[s.module_id];
        if (!m || !seen(m)) return;
        const role = roles[m.course_id];
        if (role === 'student' && s.user_id === u.id && s.grade !== '' && now - num_(s.graded_at) < 30 * 864e5) {
          out.push({ kind: 'grade', title: 'Tugas dinilai: ' + m.title, text: 'Nilai ' + s.grade + ' dari ' + num_(m.max_grade, 100), time: num_(s.graded_at), link: '/mod/' + m.id, course: cname(m.course_id) });
        }
        if (role === 'teacher' && s.status === 'submitted' && s.grade === '' && now - num_(s.submitted_at) < 14 * 864e5) {
          const st = users[s.user_id];
          out.push({ kind: 'submission', title: (st ? st.name : 'Siswa') + ' mengirim tugas', text: m.title, time: num_(s.submitted_at), link: '/mod/' + m.id + '/submissions', course: cname(m.course_id) });
        }
      });
      const compl = await completionSet_(u.id);
      Object.keys(mods).forEach(function (id) {
        const m = mods[id], due = num_(m.due_date);
        if (roles[m.course_id] !== 'student' || GRADABLE.indexOf(m.type) < 0 || compl[id] || !visibleForStudent_(m, secVis, u.id)) return;
        if (due > now && due - now < 3 * 864e5) out.push({ kind: 'due', title: 'Segera berakhir: ' + m.title, text: '', due: due, time: due - 3 * 864e5, link: '/mod/' + m.id, course: cname(m.course_id) });
      });
      const fMods = modList.filter(function (m) { return m.type === 'forum'; }).map(function (m) { return m.id; });
      if (fMods.length) {
        const rows = await DB.run('select * from lms.posts where module_id = any($1::text[]) and created_at >= $2::float8 and user_id <> $3::text', [fMods, now - 7 * 864e5, u.id]);
        rows.map(function (r) { return fromDb_(TABLES.Posts, r); }).forEach(function (x) {
          const m = mods[x.module_id];
          if (!m || !seen(m) || x.user_id === u.id || now - num_(x.created_at) > 7 * 864e5) return;
          const au = users[x.user_id];
          out.push({ kind: 'post', title: (au ? au.name : 'Seseorang') + (x.parent_id ? ' membalas diskusi' : ' memulai diskusi'), text: x.subject, time: num_(x.created_at), link: '/discussion/' + x.discussion_id, course: cname(m.course_id) });
        });
      }
      out.sort(function (a, b) { return b.time - a.time; });
      return out.slice(0, 40);
    }

    async function actAnnouncements_(ctx, p) {
      if (p.course_id) await requireCourse_(ctx.user, p.course_id);
      let list = await announcementsFor_(ctx.user, null, p.course_id || null, 100);
      if (p.site) list = list.filter(function (a) { return !a.course_id; });
      return list;
    }

    async function actSaveAnnouncement_(ctx, p) {
      const u = ctx.user, courseId = str_(p.course_id);
      if (courseId) await requireCourse_(u, courseId, true);
      else if (u.role !== 'admin') fail_('Hanya administrator yang dapat membuat pengumuman situs.');
      const title = str_(p.title).trim().slice(0, 200);
      if (!title) fail_('Judul pengumuman wajib diisi.');
      const message = limit_(p.message, 30000, 'Isi pengumuman');
      if (p.id) {
        const a = await DB.get('Announcements', p.id);
        if (!a) fail_('Pengumuman tidak ditemukan.');
        // hanya pengumuman di mapel/situs yang memang boleh diubah oleh pengguna ini
        if (a.course_id) await requireCourse_(u, a.course_id, true);
        else if (u.role !== 'admin') fail_('Hanya administrator yang dapat mengubah pengumuman situs.');
        await DB.update('Announcements', a.id, { title: title, message: message });
        return { id: a.id };
      }
      const id = uid_('an');
      await DB.insert('Announcements', { id: id, course_id: courseId, user_id: u.id, title: title, message: message, created_at: now_() });
      return { id: id };
    }

    async function actDeleteAnnouncement_(ctx, p) {
      const a = await DB.get('Announcements', p.id);
      if (!a) fail_('Pengumuman tidak ditemukan.');
      if (a.course_id) await requireCourse_(ctx.user, a.course_id, true);
      else if (ctx.user.role !== 'admin') fail_('Hanya administrator yang dapat menghapus pengumuman situs.');
      await DB.remove('Announcements', a.id);
      return true;
    }

    async function actSearch_(ctx, p) {
      const q = str_(p.q).trim().toLowerCase();
      if (q.length < 2) return { courses: [], modules: [], users: [] };
      const u = ctx.user, roles = await userCourseRoles_(u), cids = Object.keys(roles), secVis = await sectionVis_(cids, u.id), allCourses = await DB.all('Courses'), cmap = mapBy_(allCourses, 'id');
      const courses = allCourses.filter(function (c) {
        return (bool_(c.visible) || roles[c.id] === 'teacher') && (c.fullname + ' ' + c.shortname).toLowerCase().indexOf(q) >= 0;
      }).slice(0, 8).map(function (c) { return { id: c.id, fullname: c.fullname, shortname: c.shortname, cover: num_(c.cover), enrolled: !!roles[c.id] }; });
      const modules = (await DB.where('Modules', { course_id: cids }, null, { light: true })).filter(function (m) {
        const role = roles[m.course_id], c = cmap[m.course_id];
        if (!role || !c || m.type === 'label') return false;
        if (role === 'student' && (!bool_(c.visible) || !visibleForStudent_(m, secVis, u.id))) return false;
        return m.title.toLowerCase().indexOf(q) >= 0;
      }).slice(0, 10).map(function (m) { return { id: m.id, title: m.title, type: m.type, exam: isExam_(m), course: cmap[m.course_id].fullname }; });
      const users = u.role === 'admin' ? (await DB.all('Users')).filter(function (x) {
        return (x.name + ' ' + x.username + ' ' + x.kelas).toLowerCase().indexOf(q) >= 0;
      }).slice(0, 6).map(function (x) { const b = briefUser_(x); b.username = x.username; return b; }) : [];
      return { courses: courses, modules: modules, users: users };
    }

    /* ===========================================================================
     *  AKSI: ADMINISTRASI SITUS
     * ========================================================================= */
    async function actAdminOverview_() {
      const users = await DB.all('Users'), cnt = function (fn) { return users.filter(fn).length; };
      const c = (await DB.run('select (select count(*) from lms.courses)::int as courses, (select count(*) from lms.categories)::int as categories, (select count(*) from lms.modules)::int as modules, (select count(*) from lms.submissions where status = \'submitted\')::int as submissions, (select count(*) from lms.attempts where status = \'finished\' and not coalesce(preview, false))::int as attempts'))[0];
      return {
        counts: {
          users: users.length, admins: cnt(function (u) { return u.role === 'admin'; }), teachers: cnt(function (u) { return u.role === 'teacher'; }),
          students: cnt(function (u) { return u.role === 'student'; }), suspended: cnt(function (u) { return u.status === 'suspended'; }),
          courses: c.courses, categories: c.categories, modules: c.modules, submissions: c.submissions, attempts: c.attempts,
          activated: cnt(function (u) { return !!u.auth_uid; })
        },
        recent: users.filter(function (u) { return num_(u.last_login); }).sort(function (a, b) { return num_(b.last_login) - num_(a.last_login); })
          .slice(0, 8).map(publicUser_),
        version: CONFIG.VERSION
      };
    }

    async function actUsers_() { return (await DB.all('Users')).map(publicUser_).sort(byName_); }

    async function actSaveUser_(ctx, p) {
      if (!p.id) return publicUser_(await createUser_(p));
      const x = await DB.get('Users', p.id);
      if (!x) fail_('Pengguna tidak ditemukan.');
      const patch = {
        name: str_(p.name).trim().slice(0, 100) || x.name, email: str_(p.email).trim().slice(0, 120),
        role: ROLES.indexOf(p.role) >= 0 ? p.role : x.role, kelas: str_(p.kelas).trim().slice(0, 40), nisn: str_(p.nisn).trim().slice(0, 30),
        status: p.status === 'suspended' ? 'suspended' : 'active'
      };
      const username = str_(p.username).trim().toLowerCase();
      if (username && username !== x.username) {
        if (!/^[a-z0-9._-]{3,40}$/.test(username)) fail_('Username tidak valid.');
        if (await DB.find('Users', { username: username })) fail_('Username sudah digunakan.');
        patch.username = username;
      }
      if (patch.nisn && patch.nisn !== str_(x.nisn).trim()) { const o = await nisnOwner_(patch.nisn, x.id); if (o) fail_('NISN ' + patch.nisn + ' sudah dipakai oleh ' + o.name + ' (@' + o.username + ').'); }
      if (x.id === ctx.user.id && patch.role !== 'admin') fail_('Anda tidak dapat menurunkan peran akun Anda sendiri.');
      if (x.id === ctx.user.id && patch.status === 'suspended') fail_('Anda tidak dapat menonaktifkan akun Anda sendiri.');
      if (p.password) Object.assign(patch, await setPassword_(x, p.password));
      return publicUser_(await DB.update('Users', x.id, patch));
    }

    async function actDeleteUsers_(ctx, p) {
      const ids = (Array.isArray(p.ids) ? p.ids : []).map(String);
      if (ids.indexOf(ctx.user.id) >= 0) fail_('Anda tidak dapat menghapus akun Anda sendiri.');
      if (!ids.length) return { deleted: 0 };
      const gone = await DB.where('Users', { id: ids });
      const n = await DB.removeWhere('Users', { id: ids });
      for (const t of ['Enrolments', 'Completions', 'Submissions', 'Attempts']) await DB.removeWhere(t, { user_id: ids });
      R.after.push(async function () { for (const u of gone) if (u.auth_uid) await gtDeleteUser_(u.auth_uid); });
      return { deleted: n };
    }

    async function actBulkUsers_(ctx, p) {
      const status = p.action === 'suspend' ? 'suspended' : 'active';
      let n = 0;
      for (const id of (Array.isArray(p.ids) ? p.ids : [])) {
        if (id === ctx.user.id) continue;
        const u = await DB.get('Users', id);
        if (u && u.status !== status) { await DB.update('Users', id, { status: status }); n++; }
      }
      return { updated: n };
    }

    function mapRole_(r) {
      r = str_(r).trim().toLowerCase();
      if (r === 'admin' || r === 'administrator') return 'admin';
      if (r === 'guru' || r === 'teacher' || r === 'pengajar') return 'teacher';
      return 'student';
    }

    /** Ubah teks bebas menjadi username valid: huruf kecil, spasi → titik. */
    function normUsername_(v) {
      return str_(v).trim().toLowerCase().replace(/\s+/g, '.').replace(/[^a-z0-9._-]/g, '');
    }

    /**
     * Inti impor pengguna dari Excel/CSV (dipakai admin & guru).
     * opt: { courseId, defaultPassword, allowCreate, studentOnly }
     */
    async function importRows_(rows, opt) {
      rows = (Array.isArray(rows) ? rows : []).slice(0, 3000);
      const byName = {}, byNisn = {}, enrolled = {}, seen = {};
      (await DB.all('Users')).forEach(function (u) { byName[u.username] = u; const n = str_(u.nisn).trim(); if (n && !byNisn[n]) byNisn[n] = u; });
      if (opt.courseId) (await DB.where('Enrolments', { course_id: opt.courseId })).forEach(function (e) { enrolled[e.user_id] = 1; });
      const created = [], toEnrol = [], skipped = [];
      let already = 0, existingCount = 0;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i] || {};
        const line = num_(r._row, i + 2);
        const uname = normUsername_(r.username || r.nisn);
        if (!uname) { skipped.push({ row: line, username: '', reason: 'Username dan NISN kosong' }); continue; }
        const nisn = str_(r.nisn).trim();
        // siswa yang sudah punya akun dikenali dari username ATAU NISN-nya (mis. akun "siswa1" dengan NISN yang sama)
        let u = byName[uname] || (nisn && byNisn[nisn]) || null;
        const key = u ? 'id:' + u.id : uname;
        if (seen[key] || (nisn && seen['nisn:' + nisn])) { skipped.push({ row: line, username: u ? u.username : uname, reason: 'Siswa ganda di dalam berkas (username/NISN sama)' }); continue; }
        seen[key] = 1; if (nisn) seen['nisn:' + nisn] = 1;
        if (u) {
          existingCount++;
          if (!opt.courseId) { skipped.push({ row: line, username: u.username, reason: u.username === uname ? 'Username sudah ada' : 'NISN sudah terdaftar atas akun @' + u.username }); continue; }
          if (u.role !== 'student') { skipped.push({ row: line, username: u.username, reason: 'Akun sudah ada dan bukan akun siswa' }); continue; }
        } else {
          if (!opt.allowCreate) { skipped.push({ row: line, username: uname, reason: 'Akun belum ada — minta admin membuatnya' }); continue; }
          const pw = str_(r.password).trim() || str_(opt.defaultPassword).trim() || str_(r.nisn).trim();
          if (pw.length < 4) { skipped.push({ row: line, username: uname, reason: 'Akun baru butuh password min. 4 karakter (kolom password, password bawaan, atau NISN)' }); continue; }
          try {
            u = await createUser_({
              username: uname, password: pw,
              name: r.name, email: r.email, kelas: r.kelas, nisn: r.nisn,
              role: opt.studentOnly ? 'student' : mapRole_(r.role)
            }, { noInsert: true, skipCheck: true });
          } catch (e) { if (!e.user) throw e; skipped.push({ row: line, username: uname, reason: e.message }); continue; }
          u.id = u.id + i;
          byName[uname] = u;
          if (nisn) byNisn[nisn] = u;
          created.push(u);
        }
        if (opt.courseId && u.role === 'student') {
          if (enrolled[u.id]) { already++; continue; }
          enrolled[u.id] = 1;
          toEnrol.push({ id: uid_('e') + i, course_id: opt.courseId, user_id: u.id, role: 'student', created_at: now_() });
        }
      }
      await DB.insertMany('Users', created);
      await DB.insertMany('Enrolments', toEnrol, { ignoreDup: true });
      return { created: created.length, enrolled: toEnrol.length, already: already, existing: existingCount, skipped: skipped };
    }

    async function actImportUsers_(ctx, p) {
      if (p.course_id && !(await DB.get('Courses', p.course_id))) fail_('Mapel tujuan tidak ditemukan.');
      return importRows_(p.rows, { courseId: str_(p.course_id), defaultPassword: p.default_password, allowCreate: true, studentOnly: false });
    }

    /** Guru mengimpor daftar siswa dari Excel langsung ke mata pelajarannya. */
    async function actImportToCourse_(ctx, p) {
      await requireCourse_(ctx.user, p.course_id, true);
      const allowCreate = ctx.user.role === 'admin' || (await getSettings_()).teacher_import !== '0';
      return importRows_(p.rows, { courseId: str_(p.course_id), defaultPassword: p.default_password, allowCreate: allowCreate, studentOnly: true });
    }

    async function actCategories_() { return (await DB.all('Categories')).map(catOut_).sort(bySort_); }

    async function actSaveCategory_(ctx, p) {
      const name = str_(p.name).trim().slice(0, 120);
      if (!name) fail_('Nama kategori wajib diisi.');
      const rec = { name: name, description: str_(p.description).slice(0, 2000) };
      if (p.id) { await DB.update('Categories', p.id, rec); return { id: p.id }; }
      rec.id = uid_('k');
      rec.sort = (await DB.all('Categories')).reduce(function (mx, c) { return Math.max(mx, num_(c.sort)); }, -1) + 1;
      await DB.insert('Categories', rec);
      return { id: rec.id };
    }

    async function actDeleteCategory_(ctx, p) {
      for (const c of await DB.where('Courses', { category_id: str_(p.id) })) await DB.update('Courses', c.id, { category_id: '' });
      await DB.remove('Categories', p.id);
      return true;
    }

    async function actAllCourses_() {
      const users = await usersMap_(), cats = mapBy_(await DB.all('Categories'), 'id'), teachers = {}, students = {}, mods = {};
      (await DB.all('Enrolments')).forEach(function (e) {
        if (e.role === 'teacher' && users[e.user_id]) (teachers[e.course_id] = teachers[e.course_id] || []).push(users[e.user_id].name);
        if (e.role === 'student') students[e.course_id] = (students[e.course_id] || 0) + 1;
      });
      (await DB.run('select course_id, count(*)::int as n from lms.modules group by course_id')).forEach(function (r) { mods[r.course_id] = r.n; });
      return (await DB.all('Courses')).map(function (c) {
        return {
          id: c.id, fullname: c.fullname, shortname: c.shortname, category: cats[c.category_id] ? cats[c.category_id].name : '',
          cover: num_(c.cover), visible: bool_(c.visible), teachers: teachers[c.id] || [], students: students[c.id] || 0,
          modules: mods[c.id] || 0, created_at: num_(c.created_at)
        };
      }).sort(function (a, b) { return a.fullname.localeCompare(b.fullname); });
    }

    async function actSaveSettings_(ctx, p) {
      const keys = { site_name: 80, school_name: 120, tagline: 200, academic_year: 20 };
      for (const k of Object.keys(keys)) if (p[k] !== undefined) await setSetting_(k, str_(p[k]).trim().slice(0, keys[k]));
      if (p.allow_register !== undefined) await setSetting_('allow_register', p.allow_register ? '1' : '0');
      if (p.teacher_import !== undefined) await setSetting_('teacher_import', p.teacher_import ? '1' : '0');
      return publicSettings_(await getSettings_());
    }

    /* ===========================================================================
     *  UNGGAH BERKAS → Google Drive (lewat jembatan Apps Script "Drive.gs")
     *  Edge Function meneruskan berkas ke Web App Apps Script milik sekolah; Apps Script
     *  menyimpannya di folder Drive "LMS Sekolah - Unggahan" dan membagikan tautan lihat.
     * ========================================================================= */
    async function driveCall_(op, body, opts) {
      const s = await getSettings_();
      const url = (opts && opts.url) || s.drive_url, secret = (opts && opts.secret) || s.drive_secret;
      if (!url || !secret) fail_('Penyimpanan Google Drive belum dihubungkan. Admin: buka Admin › Pengaturan › Google Drive.');
      let r, txt = '';
      try {
        r = await fetchFn(url, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(Object.assign({ op: op, secret: secret }, body || {})) });
        txt = await r.text();
      } catch (e) { fail_('Google Drive tidak dapat dihubungi. Coba lagi.'); }
      let j = null;
      try { j = JSON.parse(txt); } catch (e) { j = null; }
      if (!j) fail_(/<html|<!doctype/i.test(txt) ? 'Jembatan Google Drive membalas halaman web, bukan data. Pastikan Web App Apps Script diatur akses "Siapa saja".' : 'Jawaban jembatan Google Drive tidak valid.');
      if (!j.ok) fail_(j.error || 'Google Drive menolak permintaan.');
      return j.data;
    }
    function uploadBytes_(f) {
      const b64 = String(f.data || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
      const pad = /==$/.test(b64) ? 2 : /=$/.test(b64) ? 1 : 0;
      return { b64: b64, size: Math.max(0, Math.floor(b64.length * 3 / 4) - pad) };
    }
    function checkUpload_(f, maxMb) {
      if (!f || !f.data) fail_('Berkas kosong.');
      const name = str_(f.name).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 150) || 'berkas';
      const b = uploadBytes_(f);
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b.b64)) fail_('Berkas "' + name + '" rusak.');
      if (b.size > (maxMb || CONFIG.MAX_UPLOAD_MB) * 1048576) fail_('Ukuran berkas "' + name + '" melebihi ' + (maxMb || CONFIG.MAX_UPLOAD_MB) + ' MB.');
      return { name: name, b: b };
    }
    /* Jenis berkas dari ekstensi bila perangkat tidak mengirimkannya (sering terjadi pada iPad/HP untuk .ppt/.pptx),
       supaya Google Drive mengenali berkas & pratinjaunya tampil. */
    const MIME_BY_EXT = {
      ppt: 'application/vnd.ms-powerpoint', pps: 'application/vnd.ms-powerpoint', pot: 'application/vnd.ms-powerpoint',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
      potx: 'application/vnd.openxmlformats-officedocument.presentationml.template',
      pptm: 'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
      odp: 'application/vnd.oasis.opendocument.presentation', key: 'application/vnd.apple.keynote',
      pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv', txt: 'text/plain',
      odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
      zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic',
      mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav'
    };
    function mimeOf_(name, mime) {
      mime = str_(mime).trim().slice(0, 120);
      if (mime && mime !== 'application/octet-stream') return mime;
      const ext = (str_(name).split('.').pop() || '').toLowerCase();
      return MIME_BY_EXT[ext] || 'application/octet-stream';
    }
    async function saveUpload_(f, sub, maxMb) {
      const c = checkUpload_(f, maxMb);
      const d = await driveCall_('upload', { name: c.name, mime: mimeOf_(c.name, f.mime), data: c.b.b64, folder: sub || '' });
      if (!d || !d.id) fail_('Gagal menyimpan berkas ke Google Drive.');
      return { id: d.id, name: d.name || c.name, mime: d.mime || f.mime || '', size: num_(d.size, c.b.size), url: d.url || ('https://drive.google.com/file/d/' + d.id + '/view') };
    }
    async function trashFile_(id) { try { await driveCall_('trash', { id: str_(id) }); } catch (e) { /* abaikan */ } }

    async function actUploadImage_(ctx, p) {
      if (!/^image\//.test(str_(p.mime))) fail_('Hanya berkas gambar yang dapat disisipkan.');
      return saveUpload_(p, 'Gambar', 5);
    }

    /* ---------------------------------------------------------------- unggah bertahap (berkas besar, mis. PowerPoint)
       Gerbang Supabase menolak satu permintaan yang sangat besar, jadi berkas dikirim per potongan (±3 MB):
       uploadBegin → uploadPart × n → uploadEnd (digabung & disimpan ke Google Drive) → { ref }.
       ref lalu dipakai oleh submitAssign (files: [{ ref }]) atau saveModule (upload: { ref }). */
    const UPLOAD_FOLDER_BY_PURPOSE = { assign: 'Tugas', material: 'Materi' };
    async function ownUpload_(u, id) {
      const r = (await DB.run('select * from lms.uploads where id = $1', [str_(id)]))[0];
      if (!r || r.user_id !== u.id) fail_('Unggahan tidak ditemukan atau sudah kedaluwarsa. Pilih berkasnya lagi.');
      return r;
    }
    async function cleanupUploads_() {
      const old = await DB.run('select id, file from lms.uploads where created_at < $1 limit 20', [now_() - 864e5]);
      for (const r of old) {
        const f = json_(r.file, null);
        if (f && f.id) { try { await trashFile_(f.id); } catch (e) { /* tetap dibersihkan */ } }
        await DB.run('delete from lms.upload_parts where upload_id = $1', [r.id]);
        await DB.run('delete from lms.uploads where id = $1', [r.id]);
      }
    }
    async function actUploadBegin_(ctx, p) {
      const u = ctx.user, purpose = p.purpose === 'material' ? 'material' : 'assign';
      if (purpose === 'material' && u.role === 'student') fail_('Hanya guru yang dapat mengunggah materi.');
      const name = str_(p.name).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 150) || 'berkas';
      const size = Math.floor(num_(p.size, 0));
      if (!(size > 0)) fail_('Berkas "' + name + '" kosong.');
      if (size > CONFIG.MAX_UPLOAD_MB * 1048576) fail_('Ukuran berkas "' + name + '" melebihi ' + CONFIG.MAX_UPLOAD_MB + ' MB.');
      try { await cleanupUploads_(); } catch (e) { logErr('cleanupUploads', e && e.message); }
      const recent = (await DB.run('select count(*)::int as n from lms.uploads where user_id = $1 and created_at > $2', [u.id, now_() - 3600e3]))[0].n;
      if (recent >= 40) fail_('Terlalu banyak unggahan dalam satu jam. Coba lagi nanti.');
      const id = uid_('up'), b64len = Math.ceil(size / 3) * 4, parts = Math.ceil(b64len / CONFIG.UPLOAD_PART_B64);
      await DB.run('insert into lms.uploads (id, user_id, name, mime, size, purpose, parts, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)',
        [id, u.id, name, mimeOf_(name, p.mime), size, purpose, parts, now_()]);
      return { id: id, part: CONFIG.UPLOAD_PART_B64, parts: parts };
    }
    async function actUploadPart_(ctx, p) {
      const up = await ownUpload_(ctx.user, p.id);
      if (json_(up.file, null)) return { i: num_(p.i) };   // sudah digabung / sedang disimpan: potongan tidak berubah lagi
      const i = Math.floor(num_(p.i, -1)), parts = num_(up.parts);
      if (!(i >= 0 && i < parts)) fail_('Potongan berkas tidak valid.');
      const total = Math.ceil(num_(up.size) / 3) * 4, want = i < parts - 1 ? CONFIG.UPLOAD_PART_B64 : total - CONFIG.UPLOAD_PART_B64 * (parts - 1);
      const d = String(p.data || '');
      if (d.length !== want || !/^[A-Za-z0-9+/]*={0,2}$/.test(d)) fail_('Potongan berkas rusak saat dikirim. Coba unggah ulang.');
      await DB.run('insert into lms.upload_parts (upload_id, idx, data) values ($1, $2, $3) on conflict (upload_id, idx) do update set data = excluded.data', [up.id, i, d]);
      return { i: i };
    }
    async function actUploadEnd_(ctx, p) {
      const up = await ownUpload_(ctx.user, p.id), done = json_(up.file, null);
      const brief = function (f) { return { ref: up.id, name: f.name, size: num_(f.size), mime: f.mime }; };
      if (done && done.id) return brief(done);   // diulang (mis. koneksi putus setelah selesai) → hasil yang sama
      const rows = await DB.run('select idx, data from lms.upload_parts where upload_id = $1 order by idx', [up.id]);
      if (rows.length !== num_(up.parts) || rows.some(function (r, k) { return Number(r.idx) !== k; })) fail_('Sebagian berkas belum terkirim. Coba unggah ulang.');
      const b64 = rows.map(function (r) { return r.data; }).join('');
      const c = checkUpload_({ name: up.name, data: b64 }, CONFIG.MAX_UPLOAD_MB);
      if (c.b.size !== num_(up.size)) fail_('Ukuran berkas tidak cocok. Coba unggah ulang.');
      // klaim: hanya satu permintaan yang menyimpan ke Drive (permintaan ulang saat masih diproses menunggu)
      const t = now_();
      const claim = await DB.run('update lms.uploads set file = $2::text::jsonb where id = $1 and (file is null or (file->>\'id\' is null and coalesce((file->>\'saving\')::float8, 0) < $3)) returning id',
        [up.id, JSON.stringify({ saving: t }), t - 170000]);
      if (!claim.length) {
        const again = json_((await DB.run('select file from lms.uploads where id = $1', [up.id]))[0].file, null);
        if (again && again.id) return brief(again);
        fail_('BUSY: Berkas masih diproses. Tunggu sebentar.');
      }
      let f;
      try { f = await saveUpload_({ name: up.name, mime: up.mime, data: b64 }, UPLOAD_FOLDER_BY_PURPOSE[up.purpose] || 'Tugas', CONFIG.MAX_UPLOAD_MB); }
      catch (e) { await DB.run('update lms.uploads set file = null where id = $1', [up.id]); throw e; }
      await DB.run('update lms.uploads set file = $2::text::jsonb where id = $1', [up.id, JSON.stringify(f)]);
      await DB.run('delete from lms.upload_parts where upload_id = $1', [up.id]);
      return brief(f);
    }
    /** Ambil hasil unggah bertahap milik pengguna (sekali pakai). */
    async function takeUpload_(u, ref, purpose) {
      const up = await ownUpload_(u, ref), f = json_(up.file, null);
      if (!f || !f.id) fail_('Berkas "' + up.name + '" belum selesai diunggah. Coba lagi.');
      if (up.purpose !== purpose) fail_('Unggahan tidak valid untuk tujuan ini.');
      await DB.run('delete from lms.uploads where id = $1', [up.id]);
      return f;
    }

    /** Admin: status & penghubungan jembatan Google Drive. */
    async function actDriveStatus_() {
      const s = await getSettings_();
      const out = { connected: !!(s.drive_url && s.drive_secret), url: s.drive_url || '', function_url: FN_URL, paired_at: num_(s.drive_paired_at) };
      if (out.connected) {
        try { const d = await driveCall_('ping', {}); out.ok = true; out.folder = d && d.folder; out.account = d && d.account; }
        catch (e) { out.ok = false; out.error = e.message; }
      }
      return out;
    }
    async function actSaveDrive_(ctx, p) {
      const url = str_(p.url).trim().replace(/[?#].*$/, '');
      if (!url) {   // putuskan
        for (const k of ['drive_url', 'drive_paired_at']) await DB.removeWhere('Settings', { key: k });   // rahasia disimpan: menghubungkan ulang ke jembatan yang sama tetap bisa
        return { connected: false };
      }
      if (!/^https:\/\/script\.google\.com\/(?:a\/macros\/[^/]+|macros)\/s\/[\w-]{20,}\/exec$/.test(url)) fail_('URL harus URL Web App Apps Script yang berakhiran /exec.');
      const s = await getSettings_();
      const secret = s.drive_secret || randomSecret_(24);
      const d = await driveCall_('pair', { api: FN_URL }, { url: url, secret: secret });
      await setSetting_('drive_url', url);
      await setSetting_('drive_secret', secret);
      await setSetting_('drive_paired_at', String(now_()));
      return { connected: true, folder: d && d.folder, account: d && d.account };
    }

    /* ===========================================================================
     *  MIGRASI dari Google Sheets (database lama) — dijalankan admin dari Admin › Pengaturan.
     *  Edge Function mengambil isi setiap tab lewat jembatan Drive.gs (yang terpasang di Apps Script
     *  milik spreadsheet lama), lalu menyimpannya ke PostgreSQL. Password lama tetap berlaku:
     *  akun Supabase Auth dibuat otomatis saat pengguna pertama kali masuk.
     * ========================================================================= */
    const MIGRATE_TABLES = ['Settings', 'Users', 'Categories', 'Courses', 'Enrolments', 'Sections', 'Modules', 'Questions', 'Attempts', 'Submissions', 'Posts', 'Completions', 'Announcements'];
    async function migKey_(key) {
      const v = key ? await DB.kvGet('mig_' + str_(key)) : null;
      if (!v) fail_('Sesi pemindahan data sudah berakhir. Mulai lagi dari Admin › Pengaturan.');
      return JSON.parse(v);
    }
    async function actMigrateBegin_(ctx, p) {
      const info = await driveCall_('info', {});      // jembatan siap & spreadsheet lama terbaca?
      const tabs = (info && info.tabs) || {};
      if (!tabs.Users) fail_('Spreadsheet lama tidak terbaca lewat jembatan (tab Users tidak ada). Pastikan Drive.gs dipasang di Apps Script milik spreadsheet LMS lama.');
      const real = (await DB.run('select (select count(*) from lms.attempts)::int + (select count(*) from lms.submissions)::int + (select count(*) from lms.posts)::int + (select count(*) from lms.courses)::int as n, (select count(*) from lms.users)::int as u'))[0];
      if ((real.n > 0 || real.u > 1) && !p.force) {
        return { needForce: true, users: real.u, items: real.n, source: tabs };
      }
      const authIds = (await DB.all('Users')).map(function (u) { return u.auth_uid; }).filter(Boolean);
      for (const name of MIGRATE_TABLES) {
        if (name === 'Settings') await DB.run('delete from lms.settings where key not like \'drive\\_%\' and key <> \'schema_version\'');
        else await DB.run('delete from lms.' + TABLES[name].t);
      }
      await DB.run('delete from lms.kv where k not like \'mig\\_%\'');
      await DB.run('delete from lms.exam_seen');
      const key = randomSecret_(16);
      await DB.kvPut('mig_' + key, JSON.stringify({ by: ctx.user.name, auth: authIds, at: now_() }), 7200);
      return { key: key, tables: MIGRATE_TABLES.filter(function (t) { return tabs[t] !== undefined; }), source: tabs };
    }
    function migRow_(name, m, r) {
      const o = {};
      Object.keys(m.cols).forEach(function (c) { o[c] = r[c] === undefined || r[c] === null ? '' : r[c]; });
      if (name === 'Users') { o.auth_uid = null; o.username = str_(o.username).trim().toLowerCase(); if (!o.status) o.status = 'active'; }
      if (name === 'Settings' && (/^drive_/.test(o.key) || o.key === 'schema_version')) return null;
      return o;
    }
    async function actMigrateStep_(ctx, p) {
      await migKey_(p.key);
      const name = str_(p.table), m = TABLES[name];
      if (!m || MIGRATE_TABLES.indexOf(name) < 0) fail_('Tabel tidak dikenal: ' + name);
      const offset = Math.max(0, Math.floor(num_(p.offset))), limit = 400;
      const d = await driveCall_('export', { table: name, offset: offset, limit: limit });
      const head = (d && d.headers) || [], raw = (d && d.rows) || [];
      const rows = raw.map(function (arr) { const r = {}; head.forEach(function (h, i) { r[h] = arr[i]; }); return r; })
        .filter(function (r) { return r[m.key] !== undefined && str_(r[m.key]) !== ''; })
        .map(function (r) { return migRow_(name, m, r); }).filter(Boolean);
      const uniq = {};
      rows.forEach(function (r) { uniq[r[m.key]] = r; });
      const list = Object.keys(uniq).map(function (k) { return uniq[k]; });
      if (name === 'Users') {   // username ganda di Sheets: yang berikutnya diberi akhiran agar tetap bisa masuk
        const taken = {};
        (await DB.all('Users')).forEach(function (u) { taken[u.username] = u.id; });
        list.forEach(function (u) { let n = u.username || ('user' + u.id), k = 2; const base = n; while (taken[n] && taken[n] !== u.id) n = base + '.' + (k++); u.username = n; taken[n] = u.id; });
      }
      await DB.insertMany(name, list, name === 'Enrolments' || name === 'Completions' ? { ignoreDup: true } : { upsert: true });
      const total = num_(d && d.total);
      return { table: name, saved: list.length, next: offset + raw.length, total: total, done: !raw.length || offset + raw.length >= total };
    }
    async function actMigrateEnd_(ctx, p) {
      const info = await migKey_(p.key);
      const counts = {};
      for (const name of MIGRATE_TABLES) counts[name] = await DB.count(name, {});
      if (!(await DB.find('Users', { role: 'admin' }))) await createUser_({ username: 'admin', password: 'admin123', name: 'Administrator', role: 'admin' }, { skipCheck: true });
      await DB.kvDel('mig_' + str_(p.key));
      R.after.push(async function () { for (const id of (info.auth || [])) await gtDeleteUser_(id); });
      return { ok: true, counts: counts };
    }

    async function actPing_() {
      const s = await getSettings_();
      return { app: 'LMS Sekolah API', version: CONFIG.VERSION, backend: 'supabase', site_name: s.site_name || 'LMS Sekolah', time: now_() };
    }
    async function actSettings_() { return publicSettings_(await getSettings_()); }

    /* ===========================================================================
     *  DAFTAR AKSI API
     *  w: mengubah data (dijalankan dalam transaksi) · lock: 'global' = berurutan seperti LockService
     * ========================================================================= */
    const ACTIONS = {
      ping: { pub: true, fn: actPing_ },
      settings: { pub: true, fn: actSettings_ },
      login: { pub: true, fn: actLogin_ },   // tanpa transaksi: banyak siswa masuk bersamaan tidak saling menunggu koneksi
      register: { pub: true, w: true, lock: 'global', fn: actRegister_ },
      refresh: { pub: true, fn: actRefresh_ },
      migrateStep: { pub: true, w: true, lock: 'global', fn: actMigrateStep_ },
      migrateEnd: { pub: true, w: true, lock: 'global', fn: actMigrateEnd_ },
      logout: { fn: actLogout_ },
      boot: { fn: actBoot_ },
      saveProfile: { w: true, fn: actSaveProfile_ },
      changePassword: { w: true, fn: actChangePassword_ },
      dashboard: { fn: actDashboard_ },
      myCourses: { fn: actMyCourses_ },
      catalog: { fn: actCatalog_ },
      course: { fn: actCourse_ },
      enrolSelf: { w: true, fn: actEnrolSelf_ },
      saveCourse: { w: true, lock: 'global', fn: actSaveCourse_ },
      deleteCourse: { w: true, lock: 'global', fn: actDeleteCourse_ },
      saveSection: { w: true, lock: 'global', fn: actSaveSection_ },
      deleteSection: { w: true, lock: 'global', fn: actDeleteSection_ },
      moveSection: { w: true, lock: 'global', fn: actMoveSection_ },
      toggleSection: { w: true, lock: 'global', fn: actToggleSection_ },
      saveModule: { w: true, lock: 'global', fn: actSaveModule_ },
      deleteModule: { w: true, lock: 'global', fn: actDeleteModule_ },
      moveModule: { w: true, lock: 'global', fn: actMoveModule_ },
      toggleModule: { w: true, lock: 'global', fn: actToggleModule_ },
      setAccess: { w: true, lock: 'global', fn: actSetAccess_ },
      uploadBegin: { fn: actUploadBegin_ },     // tanpa transaksi: potongan & penyimpanan ke Drive bisa lama
      uploadPart: { fn: actUploadPart_ },
      uploadEnd: { fn: actUploadEnd_ },
      duplicateModule: { w: true, lock: 'global', fn: actDuplicateModule_ },
      toggleCompletion: { w: true, fn: actToggleCompletion_ },
      module: { fn: actModule_ },
      submitAssign: { w: true, fn: actSubmitAssign_ },
      grade: { w: true, fn: actGrade_ },
      questions: { fn: actQuestions_ },
      saveQuestion: { w: true, lock: 'global', fn: actSaveQuestion_ },
      importQuestions: { w: true, lock: 'global', fn: actImportQuestions_ },
      deleteQuestion: { w: true, lock: 'global', fn: actDeleteQuestion_ },
      moveQuestion: { w: true, lock: 'global', fn: actMoveQuestion_ },
      startAttempt: { w: true, fn: actStartAttempt_ },
      saveAttempt: { w: true, fn: actSaveAttempt_ },
      finishAttempt: { w: true, fn: actFinishAttempt_ },
      review: { fn: actReview_ },
      deleteAttempt: { w: true, fn: actDeleteAttempt_ },
      endAttempt: { w: true, fn: actEndAttempt_ },
      examEvent: { w: true, fn: actExamEvent_ },
      unlockAttempt: { w: true, fn: actUnlockAttempt_ },
      leaveAttempt: { w: true, fn: actLeaveAttempt_ },
      discussion: { fn: actDiscussion_ },
      forumPost: { w: true, fn: actForumPost_ },
      deletePost: { w: true, lock: 'global', fn: actDeletePost_ },
      participants: { fn: actParticipants_ },
      enrolCandidates: { fn: actEnrolCandidates_ },
      enrolUsers: { w: true, lock: 'global', fn: actEnrolUsers_ },
      unenrol: { w: true, lock: 'global', fn: actUnenrol_ },
      setEnrolRole: { w: true, lock: 'global', fn: actSetEnrolRole_ },
      gradebook: { fn: actGradebook_ },
      myGrades: { fn: actMyGrades_ },
      calendar: { fn: actCalendar_ },
      notifications: { fn: actNotifications_ },
      announcements: { fn: actAnnouncements_ },
      saveAnnouncement: { w: true, fn: actSaveAnnouncement_ },
      deleteAnnouncement: { w: true, fn: actDeleteAnnouncement_ },
      categories: { fn: actCategories_ },
      search: { fn: actSearch_ },
      uploadImage: { fn: actUploadImage_ },
      adminOverview: { admin: true, fn: actAdminOverview_ },
      users: { admin: true, fn: actUsers_ },
      saveUser: { admin: true, w: true, lock: 'global', fn: actSaveUser_ },
      deleteUsers: { admin: true, w: true, lock: 'global', fn: actDeleteUsers_ },
      bulkUsers: { admin: true, w: true, lock: 'global', fn: actBulkUsers_ },
      importUsers: { admin: true, w: true, lock: 'global', fn: actImportUsers_ },
      importToCourse: { w: true, lock: 'global', fn: actImportToCourse_ },
      saveCategory: { admin: true, w: true, lock: 'global', fn: actSaveCategory_ },
      deleteCategory: { admin: true, w: true, lock: 'global', fn: actDeleteCategory_ },
      allCourses: { admin: true, fn: actAllCourses_ },
      saveSettings: { admin: true, w: true, lock: 'global', fn: actSaveSettings_ },
      driveStatus: { admin: true, fn: actDriveStatus_ },
      saveDrive: { admin: true, w: true, lock: 'global', fn: actSaveDrive_ },
      migrateBegin: { admin: true, w: true, lock: 'global', fn: actMigrateBegin_ }
    };

    return { ACTIONS: ACTIONS, auth_: auth_, examPageLock_: examPageLock_, createUser_: createUser_, getSettings_: getSettings_ };
  }
