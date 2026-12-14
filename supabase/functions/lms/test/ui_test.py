"""Uji tampilan (Playwright + Chrome) terhadap server uji lokal (server.mjs): alur nyata di browser.
   python3 supabase/functions/lms/test/ui_test.py [filter]"""
import json, sys, time, base64, urllib.request, re, os, subprocess
from playwright.sync_api import sync_playwright

API = 'http://127.0.0.1:8787/functions/v1/lms'
WEB = 'http://127.0.0.1:8766'
ONLY = sys.argv[1] if len(sys.argv) > 1 else ''
results = []


def post(url, body):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={'content-type': 'text/plain'})
    return json.loads(urllib.request.urlopen(req, timeout=120).read())


def ctl(p, b=None):
    return post('http://127.0.0.1:8787/__test/' + p, b or {})


def api(a, p=None, t=None):
    r = post(API, {'action': a, 'payload': p or {}, 'token': t})
    if not r['ok']:
        raise Exception(a + ': ' + r['error'])
    return r['data']


def tok(u, pw):
    return api('login', {'username': u, 'password': pw})['token']


def test(name):
    def deco(fn):
        if ONLY and ONLY not in name:
            return fn
        t0 = time.time()
        try:
            fn()
            results.append((name, True, ''))
            print('  ✓ %s (%.1fs)' % (name, time.time() - t0), flush=True)
        except Exception as e:
            import traceback
            where = [l.strip() for l in traceback.format_exc().splitlines() if 'ui_test.py' in l or l.strip().startswith('assert')][-2:]
            results.append((name, False, str(e)))
            print('  ✗ %s\n      %s %s\n      %s' % (name, type(e).__name__, str(e)[:600], ' | '.join(where)), flush=True)
        return fn
    return deco


# ---------------------------------------------------------------- data uji (lewat API)
ctl('reset')
A = tok('admin', 'admin123')
api('saveUser', {'username': 'guru', 'password': 'guru123', 'name': 'Bu Rina', 'role': 'teacher'}, A)
api('importUsers', {'rows': [{'name': 'Siswa %d' % i, 'username': 'siswa%d' % i, 'password': 'siswa123', 'kelas': 'X TJKT 1', 'nisn': '00200%d' % i} for i in range(1, 5)]}, A)
api('saveDrive', {'url': ctl('state')['bridge']}, A)
G = tok('guru', 'guru123')
C = api('saveCourse', {'fullname': 'Koding dan KA', 'shortname': 'KKA', 'sections': 2}, G)
api('enrolUsers', {'course_id': C['id'], 'kelas': 'X TJKT 1'}, G)
SECS = api('course', {'id': C['id']}, G)['sections']
QZ = api('saveModule', {'type': 'quiz', 'course_id': C['id'], 'section_id': SECS[1]['id'], 'title': 'Kuis UI', 'config': {'time_limit': 20, 'attempts': 0, 'review': True}, 'max_grade': 100}, G)['id']
api('importQuestions', {'module_id': QZ, 'questions': [
    {'type': 'mc', 'text': 'Dua tambah dua', 'options': ['3', '4', '5'], 'answer': 1},
    {'type': 'tf', 'text': 'Bumi bulat', 'answer': True},
    {'type': 'short', 'text': 'Ibu kota RI', 'answer': 'Jakarta'},
    {'type': 'multi', 'text': 'Pilih genap', 'options': ['1', '2', '3', '4'], 'answer': [1, 3]}]}, G)
AS = api('saveModule', {'type': 'assign', 'course_id': C['id'], 'section_id': SECS[1]['id'], 'title': 'Tugas UI', 'config': {'types': ['text', 'file'], 'max_files': 2}, 'max_grade': 100}, G)['id']
FM = api('saveModule', {'type': 'forum', 'course_id': C['id'], 'section_id': SECS[1]['id'], 'title': 'Forum UI', 'config': {}}, G)['id']
PG = api('saveModule', {'type': 'page', 'course_id': C['id'], 'section_id': SECS[1]['id'], 'title': 'Materi UI', 'config': {'body': '<p>Isi materi</p>'}}, G)['id']

CONFIG_JS = "window.LMS_CONFIG = { API_URL: '%s' };" % API

with sync_playwright() as pw:
    br = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox', '--disable-gpu'])

    def new_page(width=1280, height=860, mobile=False):
        ctx = br.new_context(viewport={'width': width, 'height': height}, is_mobile=mobile, has_touch=mobile)
        ctx.route('**/assets/js/config.js*', lambda r: r.fulfill(body=CONFIG_JS, content_type='text/javascript'))
        ctx.route(re.compile(r'https://fonts\.(googleapis|gstatic)\.com/.*'), lambda r: r.abort())
        page = ctx.new_page()
        page.errors = []
        page.on('pageerror', lambda e: page.errors.append('pageerror: ' + str(e)))
        page.on('console', lambda m: page.errors.append('console: ' + m.text) if m.type == 'error' and 'Failed to load resource' not in m.text else None)
        return ctx, page

    def login(page, u, pw_, expect_ok=True):
        page.goto(WEB + '/index.html#/dashboard')
        page.wait_for_selector('#loginForm input[name=username]', timeout=20000)
        page.fill('#loginForm input[name=username]', u)
        page.fill('#loginForm input[name=password]', pw_)
        page.click('#loginForm button[type=submit]')
        if expect_ok:
            page.wait_for_function('window.LMS && window.LMS.S.user && window.LMS.S.user.id', timeout=20000)
            page.wait_for_selector('#view', timeout=20000)
            page.wait_for_function('location.hash.indexOf("#/dashboard") === 0 || location.hash.indexOf("#/attempt/") === 0', timeout=20000)
            page.wait_for_function('!document.querySelector("#view .skel")', timeout=20000)
            page.wait_for_timeout(300)

    def toasts(page):
        return page.eval_on_selector_all('#toasts .toast', 'els => els.map(e => e.className + " " + e.textContent)')

    def no_errors(page, what):
        errs = [e for e in page.errors if 'favicon' not in e]
        bad = [t for t in toasts(page) if ' error' in t.split(' ', 2)[1:2][0:1] or t.startswith('toast error')]
        assert not errs, what + ': ' + ' | '.join(errs)[:500]
        assert not bad, what + ': toast galat ' + ' | '.join(bad)[:300]

    def confirm(page):
        page.wait_for_selector('.alert-wrap.in .ab button[data-v="1"]', timeout=15000)
        page.click('.alert-wrap.in .ab button[data-v="1"]')

    def visit(page, path):
        page.evaluate('p => window.LMS.go(p)', path)
        page.wait_for_timeout(250)
        page.wait_for_function('!document.querySelector("#view .skel")', timeout=20000)
        page.wait_for_timeout(500)

    @test('admin: login pertama (aktivasi Supabase Auth), semua halaman admin, status Google Drive')
    def _():
        ctx, page = new_page()
        login(page, 'admin', 'admin123')
        for p in ['/dashboard', '/admin', '/admin/users', '/admin/courses', '/admin/categories', '/admin/announcements', '/profile', '/courses', '/catalog', '/calendar']:
            visit(page, p)
        visit(page, '/admin/settings')
        page.wait_for_selector('#drvBody .group', timeout=20000)
        txt = page.inner_text('#drvBody')
        assert 'Terhubung' in txt and 'guru@sekolah.test' in txt, txt[:300]
        assert page.is_enabled('[data-act=migRun]')
        info = page.inner_text('#view') if page.query_selector('.group') else ''
        visit(page, '/profile')
        assert 'Supabase' in page.inner_text('#view'), 'info server menyebut Supabase'
        no_errors(page, 'admin')
        ctx.close()

    @test('siswa: kerjakan kuis lewat tampilan → nilai 100, tinjauan tampil')
    def _():
        ctx, page = new_page()
        login(page, 'siswa1', 'siswa123')
        visit(page, '/mod/' + QZ)
        page.click('[data-act=quizStart]')
        confirm(page)
        page.wait_for_selector('.qcard', timeout=20000)
        for _k in range(4):
            q = page.inner_text('.qcard')
            if 'Dua tambah dua' in q:
                page.click('.opt[data-act=pick]:has-text("4")')
            elif 'Bumi bulat' in q:
                page.click('.opt[data-act=pick][data-tf="true"]')
            elif 'Ibu kota' in q:
                page.fill('#shortAns', 'jakarta')
            elif 'Pilih genap' in q:
                page.click('.opt[data-act=pick]:has-text("2")')
                page.click('.opt[data-act=pick]:has-text("4")')
            nxt = page.query_selector('[data-act=qNext]')
            if nxt:
                nxt.click()
                page.wait_for_timeout(300)
        page.click('[data-act=attSummary]')
        page.wait_for_selector('[data-act=attFinish]')
        page.click('[data-act=attFinish]')
        confirm(page)
        page.wait_for_function('location.hash.indexOf("#/review/") === 0', timeout=20000)
        page.wait_for_timeout(1200)
        body = page.inner_text('#view')
        assert '100' in body, body[:400]
        no_errors(page, 'kuis siswa')
        ctx.close()

    @test('sesi: token akses kedaluwarsa → diperbarui otomatis tanpa keluar')
    def _():
        ctl('authexp', {'sec': 3})
        ctx, page = new_page()
        login(page, 'siswa2', 'siswa123')
        t1 = page.evaluate('localStorage.getItem("lms_token")')
        page.wait_for_timeout(4500)
        visit(page, '/courses')
        assert page.query_selector('#loginForm') is None, 'tidak boleh kembali ke halaman login'
        assert 'Koding dan KA' in page.inner_text('#view')
        t2 = page.evaluate('localStorage.getItem("lms_token")')
        assert t1 != t2, 'token diperbarui'
        ctl('authexp', {'sec': 3600})
        no_errors(page, 'refresh')
        page.evaluate('window.LMS.go("/profile")')
        page.wait_for_timeout(800)
        page.click('#view [data-act=logout]')
        confirm(page)
        page.wait_for_selector('#loginForm', timeout=15000)
        assert page.evaluate('localStorage.getItem("lms_refresh")') in (None, 'null')
        ctx.close()

    @test('kuis: internet putus di tengah kuis → lapisan "Koneksi terputus", lalu lanjut & kirim')
    def _():
        ctx, page = new_page()
        login(page, 'siswa3', 'siswa123')
        visit(page, '/mod/' + QZ)
        page.click('[data-act=quizStart]')
        confirm(page)
        page.wait_for_selector('.qcard', timeout=20000)
        page.wait_for_timeout(1200)
        ctx.route('**/functions/v1/lms', lambda r: r.abort())
        page.click('.qcard .opt[data-act=pick] >> nth=0')
        page.wait_for_selector('.att-off', timeout=60000)
        assert 'terputus' in page.inner_text('.att-off').lower()
        ctx.unroute('**/functions/v1/lms')
        page.evaluate('window.dispatchEvent(new Event("online"))')
        page.wait_for_selector('.att-off', state='detached', timeout=60000)
        page.click('[data-act=attSummary]')
        page.click('[data-act=attFinish]')
        confirm(page)
        page.wait_for_function('location.hash.indexOf("#/review/") === 0', timeout=30000)
        ctx.close()

    @test('tugas: siswa unggah berkas (Google Drive) lewat tampilan, guru melihat & menilai')
    def _():
        ctx, page = new_page()
        login(page, 'siswa4', 'siswa123')
        visit(page, '/mod/' + AS)
        page.click('[data-act=subOpen]')
        page.wait_for_selector('.sheet-wrap.in', timeout=10000)
        ed = page.query_selector('.sheet-wrap.in [contenteditable=true]')
        if ed:
            ed.click(); page.keyboard.type('Jawaban saya')
        page.set_input_files('.sheet-wrap.in input[type=file]', files=[{'name': 'laporan.pdf', 'mimeType': 'application/pdf', 'buffer': b'%PDF-1.4 uji'}])
        page.wait_for_timeout(400)
        page.click('.sheet-wrap.in [data-ok], .sheet-wrap.in .sheet-ft .btn-primary')
        page.wait_for_selector('.sheet-wrap', state='detached', timeout=30000)
        page.wait_for_timeout(800)
        assert 'laporan.pdf' in page.inner_text('#view')
        no_errors(page, 'tugas siswa')
        files = ctl('state')['drive']['files']
        assert any(f[1]['name'] == 'laporan.pdf' and f[1]['folder'] == 'Tugas' for f in files), files
        ctx.close()
        ctx, page = new_page()
        login(page, 'guru', 'guru123')
        visit(page, '/mod/' + AS + '/submissions')
        assert 'Siswa 4' in page.inner_text('#view')
        no_errors(page, 'guru kiriman')
        ctx.close()

    @test('PowerPoint: siswa unggah .pptx 12 MB (per potongan, ada persentase) + .ppt; guru unggah materi .ppt')
    def _():
        import hashlib, os
        big = os.urandom(12 * 1048576 + 777)
        AP = api('saveModule', {'type': 'assign', 'course_id': C['id'], 'section_id': SECS[1]['id'], 'title': 'Tugas Presentasi', 'config': {'types': ['file'], 'max_files': 3}, 'max_grade': 100}, G)['id']
        ctx, page = new_page()
        login(page, 'siswa3', 'siswa123')
        visit(page, '/mod/' + AP)
        page.click('[data-act=subOpen]')
        page.wait_for_selector('.sheet-wrap.in', timeout=10000)
        hint = page.inner_text('.sheet-wrap.in .drop')
        assert 'PowerPoint' in hint and '25 MB' in hint, hint
        # iPad sering tidak memberi jenis berkas → kosong
        page.set_input_files('.sheet-wrap.in input[type=file]', files=[
            {'name': 'Presentasi Kelompok.pptx', 'mimeType': '', 'buffer': big},
            {'name': 'materi lama.ppt', 'mimeType': '', 'buffer': b'\xd0\xcf\x11\xe0 ppt lama'}])
        page.wait_for_timeout(400)
        assert page.locator('.sheet-wrap.in .files .fi:has-text("PPT")').count() == 2, 'ikon PPT di daftar berkas'
        page.evaluate("window.__pct = []; new MutationObserver(() => { const t = document.querySelector('#toasts [data-progress]'); if (t) window.__pct.push(t.textContent); }).observe(document.querySelector('#toasts'), { subtree: true, childList: true, characterData: true })")
        page.click('.sheet-wrap.in [data-ok]')
        page.wait_for_selector('.sheet-wrap', state='detached', timeout=60000)
        page.wait_for_timeout(800)
        seen = page.evaluate('window.__pct')
        assert any('%' in x and 'Presentasi Kelompok.pptx' in x for x in seen), seen[:5]
        assert any('100%' in x for x in seen), seen[-3:]
        body = page.inner_text('#view')
        assert 'Presentasi Kelompok.pptx' in body and 'materi lama.ppt' in body, body[:400]
        no_errors(page, 'unggah ppt siswa')
        ctx.close()
        files = {f[1]['name']: f[1] for f in ctl('state')['drive']['files']}
        big_f = files['Presentasi Kelompok.pptx']
        assert big_f['sha'] == hashlib.sha256(big).hexdigest() and big_f['size'] == len(big) and big_f['folder'] == 'Tugas'
        assert big_f['mime'] == 'application/vnd.openxmlformats-officedocument.presentationml.presentation', big_f['mime']
        assert files['materi lama.ppt']['mime'] == 'application/vnd.ms-powerpoint'
        # guru: materi berkas .ppt
        ctx, page = new_page()
        login(page, 'guru', 'guru123')
        visit(page, '/course/' + C['id'])
        if not page.is_checked('#editSw'):
            page.locator('#editSw').evaluate('e => { e.checked = true; e.dispatchEvent(new Event("change", { bubbles: true })); }')
        page.wait_for_selector('[data-act=addActivity]', timeout=8000)
        page.click('[data-act=addActivity] >> nth=0')
        page.wait_for_selector('.cho[data-type=file]', timeout=8000); page.wait_for_timeout(400)
        page.click('.cho[data-type=file]')
        page.wait_for_selector('.sheet-wrap.in input[type=file]', state='attached', timeout=8000)
        page.fill('.sheet-wrap.in input[name=title]', 'Slide Bab 2')
        page.set_input_files('.sheet-wrap.in input[type=file]', files=[{'name': 'Bab 2 Literasi Digital.ppt', 'mimeType': '', 'buffer': os.urandom(3 * 1048576)}])
        page.click('.sheet-wrap.in [data-ok]')
        page.wait_for_selector('.sheet-wrap', state='detached', timeout=60000)
        page.wait_for_timeout(800)
        assert 'Slide Bab 2' in page.inner_text('#view')
        mf = [f[1] for f in ctl('state')['drive']['files'] if f[1]['name'] == 'Bab 2 Literasi Digital.ppt']
        assert mf and mf[0]['folder'] == 'Materi' and mf[0]['mime'] == 'application/vnd.ms-powerpoint', mf
        no_errors(page, 'unggah ppt guru')
        ctx.close()
        api('deleteModule', {'id': AP}, G)

    @test('jelajah semua halaman: guru & siswa (desktop dan HP) tanpa galat')
    def _():
        att = api('module', {'id': QZ}, tok('siswa1', 'siswa123'))['attempts'][0]['id']
        disc = api('forumPost', {'module_id': FM, 'subject': 'Halo', 'message': '<p>Tanya</p>'}, tok('siswa2', 'siswa123'))['id']
        for (u, pw_, mobile) in [('guru', 'guru123', False), ('siswa1', 'siswa123', False), ('siswa1', 'siswa123', True), ('guru', 'guru123', True)]:
            ctx, page = new_page(390 if mobile else 1280, 844 if mobile else 860, mobile)
            login(page, u, pw_)
            paths = ['/dashboard', '/courses', '/catalog', '/calendar', '/grades', '/profile', '/course/' + C['id'], '/course/' + C['id'] + '/participants',
                     '/course/' + C['id'] + '/announcements', '/mod/' + PG, '/mod/' + AS, '/mod/' + FM, '/mod/' + QZ, '/discussion/' + disc, '/review/' + att]
            if u == 'guru':
                paths += ['/course/' + C['id'] + '/grades', '/course/' + C['id'] + '/settings', '/mod/' + QZ + '/questions', '/mod/' + QZ + '/results', '/mod/' + AS + '/submissions']
            for p in paths:
                visit(page, p)
                over = page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
                assert over <= 1, '%s %s: geser horizontal %dpx' % (u, p, over)
            no_errors(page, u + (' HP' if mobile else ''))
            ctx.close()

    @test('ujian "siswa hanya melihat nilai": halaman hasil siswa hanya nilai; form ujian baru menyalakannya')
    def _():
        EX = api('saveModule', {'type': 'quiz', 'course_id': C['id'], 'section_id': SECS[1]['id'], 'title': 'Ujian Nilai Saja', 'config': {'time_limit': 30, 'attempts': 0, 'exam': True, 'grade_only': True}, 'max_grade': 100}, G)['id']
        api('importQuestions', {'module_id': EX, 'questions': [{'type': 'tf', 'text': 'Soal rahasia satu', 'answer': True}, {'type': 'tf', 'text': 'Soal rahasia dua', 'answer': False}]}, G)
        T2 = tok('siswa2', 'siswa123')
        st = api('startAttempt', {'id': EX, 'session': 'u'}, T2)
        ans = {q['id']: (q['text'] == 'Soal rahasia satu') for q in st['questions']}
        api('finishAttempt', {'id': st['attempt']['id'], 'session': 'u', 'answers': ans}, T2)
        ctx, page = new_page()
        login(page, 'siswa2', 'siswa123')
        visit(page, '/review/' + st['attempt']['id'])
        body = page.inner_text('#view')
        assert 'Hanya nilai akhir yang ditampilkan' in body, body[:300]
        assert '100' in body and 'Soal rahasia' not in body and page.query_selector('#view .qcard') is None
        visit(page, '/mod/' + EX)
        assert 'Hanya nilai akhir' in page.inner_text('#view')
        no_errors(page, 'nilai saja siswa')
        ctx.close()
        ctx, page = new_page()
        login(page, 'guru', 'guru123')
        visit(page, '/review/' + st['attempt']['id'])
        body = page.inner_text('#view')
        assert 'Siswa hanya melihat nilai akhir' in body and 'Soal rahasia satu' in body
        # form "Tambah Ujian" baru: sakelar ada & menyala; disimpan → tersimpan grade_only
        visit(page, '/course/' + C['id'])
        def open_form(kind):
            if not page.is_checked('#editSw'):
                page.locator('#editSw').evaluate('e => { e.checked = true; e.dispatchEvent(new Event("change", { bubbles: true })); }')
            page.wait_for_selector('[data-act=addActivity]', timeout=8000)
            page.click('[data-act=addActivity] >> nth=0')
            page.wait_for_selector('.cho[data-type=%s]' % kind, timeout=8000)
            page.wait_for_timeout(400)
            page.click('.cho[data-type=%s]' % kind)
        open_form('exam')
        page.wait_for_selector('input[name=grade_only]', state='attached', timeout=8000)
        assert page.is_checked('input[name=grade_only]'), 'grade_only harus menyala untuk ujian baru'
        assert 'Siswa hanya melihat nilai' in page.inner_text('body')
        page.fill('input[name=title]', 'Ujian Form UI')
        page.click('[data-ok]')
        page.wait_for_timeout(2000)
        mods = [m for s_ in api('course', {'id': C['id']}, G)['sections'] for m in s_.get('modules', []) if m.get('title') == 'Ujian Form UI']
        assert mods, 'ujian dari form tidak tersimpan'
        cfg = api('module', {'id': mods[0]['id']}, G)['module']['config']
        cfg = cfg if isinstance(cfg, dict) else __import__('json').loads(cfg or '{}')
        assert cfg.get('grade_only') is True and cfg.get('exam') is True, cfg
        # kuis biasa: sakelar tidak muncul
        open_form('quiz')
        page.wait_for_selector('input[name=shuffle]', state='attached', timeout=8000)
        assert page.locator('input[name=grade_only]').count() == 0, 'kuis biasa tidak boleh punya sakelar ini'
        no_errors(page, 'nilai saja guru')
        ctx.close()

    @test('ekspor nilai: Excel (.xlsx) & CSV — buku nilai, hasil kuis, kiriman tugas, pengguna')
    def _():
        import openpyxl, csv, io, os, subprocess, tempfile
        out = tempfile.mkdtemp(prefix='ekspor-')
        # data: siswa bernama seperti rumus + NISN nol di depan; nilai kuis 100 & 50; tugas dinilai 87,5
        api('saveUser', {'username': 'siswa9', 'password': 'siswa123', 'name': '=SUM(1,1) Uji', 'role': 'student', 'kelas': 'X TJKT 1', 'nisn': '0012345'}, A)
        api('enrolUsers', {'course_id': C['id'], 'kelas': 'X TJKT 1'}, G)
        QX = api('saveModule', {'type': 'quiz', 'course_id': C['id'], 'section_id': SECS[1]['id'], 'title': 'Kuis Ekspor', 'config': {'time_limit': 20, 'attempts': 0}, 'max_grade': 100}, G)['id']
        api('importQuestions', {'module_id': QX, 'questions': [{'type': 'tf', 'text': 'Satu', 'answer': True}, {'type': 'tf', 'text': 'Dua', 'answer': False}]}, G)
        for who, right in (('siswa9', 2), ('siswa3', 1)):
            T_ = tok(who, 'siswa123')
            st = api('startAttempt', {'id': QX, 'session': 'e'}, T_)
            ans = {q['id']: ((q['text'] == 'Satu') if k < right else (q['text'] != 'Satu')) for k, q in enumerate(sorted(st['questions'], key=lambda q: q['text'] != 'Satu'))}
            api('finishAttempt', {'id': st['attempt']['id'], 'session': 'e', 'answers': ans}, T_)
        api('submitAssign', {'id': AS, 'text': 'jawaban tugas'}, tok('siswa9', 'siswa123'))
        s9 = [u for u in api('users', {}, A) if u['username'] == 'siswa9'][0]
        api('grade', {'module_id': AS, 'user_id': s9['id'], 'grade': 87.5, 'feedback': 'Bagus'}, G)

        def grab(page, btn, label):
            page.click(btn)
            page.wait_for_selector('.menu [role=menuitem]', timeout=5000)
            assert 'Ekspor sebagai' in page.inner_text('.menu')
            with page.expect_download(timeout=15000) as dl:
                page.click('.menu [role=menuitem]:has-text("%s")' % label)
            f = os.path.join(out, dl.value.suggested_filename)
            dl.value.save_as(f)
            return f
        def sheet(f):
            wb = openpyxl.load_workbook(f)
            assert wb.sheetnames and len(wb.sheetnames) == 1, wb.sheetnames
            return wb[wb.sheetnames[0]]
        def find_row(ws, name):
            for row in ws.iter_rows(min_row=4):
                if row[0].value == name: return row
            raise AssertionError('baris %s tidak ada' % name)
        def lo_csv(f):   # buka dengan LibreOffice (seperti aplikasi spreadsheet sungguhan) → CSV
            r = subprocess.run(['soffice', '--headless', '--convert-to', 'csv', '--outdir', out, f], capture_output=True, text=True, timeout=120)
            c = os.path.join(out, os.path.basename(f)[:-5] + '.csv')
            assert os.path.exists(c), r.stderr[-300:]
            return open(c, encoding='utf-8', errors='replace').read()

        ctx, page = new_page()
        login(page, 'guru', 'guru123')
        # 1) Buku nilai
        visit(page, '/course/' + C['id'] + '/grades')
        page.wait_for_selector('[data-act=gbExport]', timeout=10000)
        assert 'Ekspor CSV' not in page.inner_text('#view')
        fx = grab(page, '[data-act=gbExport]', 'Excel (.xlsx)')
        assert fx.endswith('nilai-KKA.xlsx'), fx
        ws = sheet(fx)
        assert ws.title == 'Buku Nilai'
        assert str(ws['A1'].value).startswith('Buku Nilai — Koding dan KA') and ws['A1'].font.b
        assert 'siswa' in str(ws['A2'].value) and 'item penilaian' in str(ws['A2'].value)
        head = [c.value for c in ws[3]]
        assert head[:4] == ['Nama', 'Username', 'NISN', 'Kelas'] and head[-1] == 'Total (%)' and 'Kuis Ekspor (maks 100)' in head, head
        assert ws['A3'].font.b and ws.freeze_panes == 'B4' and ws.auto_filter.ref and ws.auto_filter.ref.startswith('A3:')
        r9 = find_row(ws, '=SUM(1,1) Uji')
        assert r9[0].data_type == 's', 'nama tidak boleh menjadi rumus'
        assert r9[2].value == '0012345' and r9[2].data_type == 's', 'NISN harus tetap teks dengan nol di depan: %r' % r9[2].value
        ci = head.index('Kuis Ekspor (maks 100)'); ca = head.index('Tugas UI (maks 100)')
        assert r9[ci].value == 100 and isinstance(r9[ci].value, (int, float)), r9[ci].value
        assert r9[ca].value == 87.5 and isinstance(r9[ca].value, float)
        assert isinstance(r9[len(head) - 1].value, (int, float))
        assert find_row(ws, 'Siswa 3')[ci].value == 50
        lo = lo_csv(fx)
        assert '=SUM(1,1) Uji' in lo and '0012345' in lo and '87.5' in lo, lo[:400]
        # CSV tetap seperti sebelumnya (desimal koma, aman dari rumus)
        fc = grab(page, '[data-act=gbExport]', 'CSV (.csv)')
        txt = open(fc, encoding='utf-8-sig').read()
        rows = list(csv.reader(io.StringIO(txt)))
        assert rows[0][:4] == ['Nama', 'Username', 'NISN', 'Kelas']
        r9c = [r for r in rows if r[0].endswith('=SUM(1,1) Uji')][0]
        assert r9c[0] == "'=SUM(1,1) Uji" and '87,5' in r9c, r9c
        # 2) Hasil kuis
        visit(page, '/mod/' + QX)
        page.click('[data-act=quizTab][data-v=results]')
        page.wait_for_selector('[data-act=resExport]', timeout=10000)
        ws = sheet(grab(page, '[data-act=resExport]', 'Excel (.xlsx)'))
        head = [c.value for c in ws[3]]
        assert ws['A1'].value == 'Hasil Kuis — Kuis Ekspor' and head[0] == 'Nama' and head[-1] == 'Nilai (maks 100)', head
        assert find_row(ws, '=SUM(1,1) Uji')[len(head) - 1].value == 100 and find_row(ws, 'Siswa 3')[len(head) - 1].value == 50
        lo_csv(os.path.join(out, 'hasil-Kuis-Ekspor.xlsx'))
        # 3) Kiriman tugas
        visit(page, '/mod/' + AS)
        page.wait_for_selector('[data-act=subExport]', timeout=10000)
        ws = sheet(grab(page, '[data-act=subExport]', 'Excel (.xlsx)'))
        head = [c.value for c in ws[3]]
        r = find_row(ws, '=SUM(1,1) Uji')
        assert ws['A1'].value == 'Kiriman Tugas — Tugas UI' and r[2].value == 'Terkirim' and r[head.index('Nilai (maks 100)')].value == 87.5 and r[head.index('Umpan balik')].value == 'Bagus'
        no_errors(page, 'ekspor guru')
        ctx.close()
        # 4) Pengguna (admin)
        ctx, page = new_page()
        login(page, 'admin', 'admin123')
        visit(page, '/admin/users')
        page.wait_for_selector('[data-act=userExport]', timeout=10000)
        fu = grab(page, '[data-act=userExport]', 'Excel (.xlsx)')
        ws = sheet(fu)
        head = [c.value for c in ws[3]]
        r = find_row(ws, 'siswa9')
        assert head[0] == 'username' and r[head.index('nisn')].value == '0012345' and r[head.index('nama')].value == '=SUM(1,1) Uji'
        assert ws.max_row - 3 == len(api('users', {}, A)), (ws.max_row, len(api('users', {}, A)))
        lo_csv(fu)
        no_errors(page, 'ekspor admin')
        ctx.close()
        api('deleteUsers', {'ids': [s9['id']]}, A)

    @test('sembunyikan: semua / tidak ada / hanya siswa tertentu / kecuali siswa tertentu (aktivitas & topik) lewat menu')
    def _():
        M1 = api('saveModule', {'type': 'page', 'course_id': C['id'], 'section_id': SECS[1]['id'], 'title': 'Materi Pengayaan', 'config': {'body': '<p>khusus</p>'}}, G)['id']
        SX = api('saveSection', {'course_id': C['id'], 'title': 'Topik Remedial'}, G)['id']
        M2 = api('saveModule', {'type': 'page', 'course_id': C['id'], 'section_id': SX, 'title': 'Materi Remedial', 'config': {'body': '<p>remedial</p>'}}, G)['id']
        def student_sees(u):
            page_ = api('course', {'id': C['id']}, tok(u, 'siswa123'))
            ids = [m['id'] for s_ in page_['sections'] for m in s_['modules']]
            return (M1 in ids, M2 in ids, any(s_['id'] == SX for s_ in page_['sections']))
        ctx, page = new_page()
        login(page, 'guru', 'guru123')
        visit(page, '/course/' + C['id'])
        if not page.is_checked('#editSw'):
            page.locator('#editSw').evaluate('e => { e.checked = true; e.dispatchEvent(new Event("change", { bubbles: true })); }')
        page.wait_for_selector('#mod-%s [data-act=modMenu]' % M1, timeout=8000)

        def open_vis(menu_btn):
            page.click(menu_btn)
            page.wait_for_selector('.menu [role=menuitem]', timeout=5000)
            page.click('.menu [role=menuitem]:has-text("Sembunyikan…"), .menu [role=menuitem]:has-text("Atur visibilitas…")')
            page.wait_for_selector('.vis-opt[data-mode=only]', timeout=8000)
            page.wait_for_timeout(450)
        def save():
            page.click('[data-ok]')
            page.wait_for_selector('.vis-opts', state='detached', timeout=8000)
            page.wait_for_timeout(900)

        # 1) aktivitas: hanya Siswa 1
        open_vis('#mod-%s [data-act=modMenu]' % M1)
        assert page.is_visible('.vis-opt.on[data-mode=all]') and not page.is_visible('#visPick')
        page.click('.vis-opt[data-mode=only]')
        assert page.is_visible('#visPick') and 'DAPAT melihat' in page.inner_text('#visPickLbl')
        page.click('[data-ok]'); page.wait_for_timeout(700)       # belum memilih siswa → ditolak, lembar tetap terbuka
        assert page.is_visible('.vis-opts'), 'tanpa siswa terpilih tidak boleh tersimpan'
        page.fill('#visQ', 'Siswa 1'); page.wait_for_timeout(300)
        assert page.locator('#visList [data-pick]').count() == 1
        page.click('#visList [data-pick]')
        assert '1 dari' in page.inner_text('#visCount')
        page.screenshot(path='/tmp/vis_sheet.png')
        save()
        assert 'hanya 1 siswa' in page.inner_text('#mod-%s' % M1).lower()
        assert student_sees('siswa1')[0] is True and student_sees('siswa2')[0] is False

        # 2) aktivitas: kecuali Siswa 1 (pilihan sebelumnya ikut terbawa)
        open_vis('#mod-%s [data-act=modMenu]' % M1)
        assert page.is_visible('.vis-opt.on[data-mode=only]') and '1 dari' in page.inner_text('#visCount')
        page.click('.vis-opt[data-mode=except]')
        assert 'TIDAK dapat melihat' in page.inner_text('#visPickLbl')
        save()
        assert 'disembunyikan dari 1 siswa' in page.inner_text('#mod-%s' % M1).lower()
        assert student_sees('siswa1')[0] is False and student_sees('siswa2')[0] is True and student_sees('siswa3')[0] is True

        # 3) topik: hanya Siswa 2 & Siswa 3 (pakai "Pilih semua yang tampil" setelah mencari)
        open_vis('#sec-%s [data-act=secMenu]' % SX)
        page.click('.vis-opt[data-mode=only]')
        page.fill('#visQ', 'siswa'); page.wait_for_timeout(300)
        page.click('#visAll')
        for u in ('siswa1', 'siswa4'):
            page.click('#visList [data-pick]:has-text("@%s")' % u)
        assert '2 dari' in page.inner_text('#visCount'), page.inner_text('#visCount')
        save()
        assert 'hanya 2 siswa' in page.inner_text('#sec-%s .sec-h' % SX).lower()
        assert student_sees('siswa2')[1:] == (True, True) and student_sees('siswa1')[1:] == (False, False) and student_sees('siswa4')[1:] == (False, False)

        # 4) sembunyikan dari semua, lalu 5) tampilkan untuk semua
        open_vis('#mod-%s [data-act=modMenu]' % M1)
        page.click('.vis-opt[data-mode=none]'); assert not page.is_visible('#visPick')
        save()
        assert 'tersembunyi' in page.inner_text('#mod-%s' % M1).lower()
        assert not any(student_sees(u)[0] for u in ('siswa1', 'siswa2', 'siswa3'))
        open_vis('#mod-%s [data-act=modMenu]' % M1)
        page.click('.vis-opt[data-mode=all]'); save()
        txt = page.inner_text('#mod-%s' % M1).lower()
        assert 'tersembunyi' not in txt and 'siswa' not in txt, txt
        assert all(student_sees(u)[0] for u in ('siswa1', 'siswa2', 'siswa3', 'siswa4'))

        # 6) halaman aktivitas: menu "…" juga punya pengaturan yang sama
        api('setAccess', {'kind': 'module', 'id': M1, 'mode': 'only', 'users': [[u for u in api('users', {}, A) if u['username'] == 'siswa2'][0]['id']]}, G)
        visit(page, '/mod/' + M1)
        assert 'hanya 1 siswa' in page.inner_text('#view').lower()
        page.click('[data-act=modMoreHere]')
        page.wait_for_selector('.menu [role=menuitem]:has-text("Atur visibilitas…")', timeout=5000)
        page.keyboard.press('Escape'); page.wait_for_timeout(300)
        no_errors(page, 'sembunyikan guru')
        ctx.close()

        # siswa: tidak melihat topik/aktivitas yang tidak untuknya, tanpa galat
        ctx, page = new_page()
        login(page, 'siswa1', 'siswa123')
        visit(page, '/course/' + C['id'])
        body = page.inner_text('#view')
        assert 'Topik Remedial' not in body and 'Materi Pengayaan' not in body and 'Hanya' not in body
        visit(page, '/mod/' + M1)
        assert 'tidak tersedia' in page.inner_text('body').lower()
        ctx.close()
        api('deleteModule', {'id': M1}, G); api('deleteSection', {'id': SX}, G)

    @test('?api= : mencoba server lain di satu browser, ?api=default kembali')
    def _():
        ctx, page = new_page()
        page.goto(WEB + '/index.html?api=https://abcdefghijklmnopqrst.supabase.co/functions/v1/lms')
        page.wait_for_timeout(800)
        assert 'abcdefghijklmnopqrst' in (page.evaluate('localStorage.getItem("lms_api_override")') or '')
        page.goto(WEB + '/index.html?api=default')
        page.wait_for_selector('#loginForm', timeout=15000)
        assert page.evaluate('localStorage.getItem("lms_api_override")') is None
        ctx.close()

    @test('demo (backend lama di browser) tetap berjalan dengan tampilan v3')
    def _():
        ctx, page = new_page()
        page.goto(WEB + '/demo.html')
        page.wait_for_selector('[data-demo="siswa1|siswa123"]', timeout=30000)
        page.click('[data-demo="siswa1|siswa123"]')
        page.wait_for_function('window.LMS && window.LMS.S.user && window.LMS.S.user.id', timeout=20000)
        visit(page, '/courses')
        assert 'Koding' in page.inner_text('#view')
        no_errors(page, 'demo')
        ctx.close()

    @test('migrasi lewat tampilan admin: data Google Sheets lama pindah, login dengan password lama')
    def _():
        out = subprocess.run(['node', '-e', "import('./supabase/functions/lms/test/old-sheets.mjs').then(m=>process.stdout.write(JSON.stringify(m.buildOldSheets().tabs)))"],
                             capture_output=True, text=True, cwd='/home/claude/LMS', timeout=120)
        tabs = json.loads(out.stdout)
        ctl('sheets', {'tabs': tabs})
        ctx, page = new_page()
        login(page, 'admin', 'admin123')
        visit(page, '/admin/settings')
        page.wait_for_selector('[data-act=migRun]:not([disabled])', timeout=20000)
        page.click('[data-act=migRun]')
        confirm(page)
        page.wait_for_timeout(600)
        confirm(page)                       # server sudah berisi data → konfirmasi hapus
        page.wait_for_selector('.alert-wrap.in h4:has-text("Data berhasil dipindahkan")', timeout=120000)
        msg = page.inner_text('.alert-wrap.in')
        assert '9 pengguna' in msg, msg
        confirm(page)
        page.wait_for_selector('#loginForm', timeout=15000)
        assert 'password lama' in page.inner_text('#loginErr')
        page.fill('#loginForm input[name=username]', 'guru')
        page.fill('#loginForm input[name=password]', 'guruBaru99')
        page.click('#loginForm button[type=submit]')
        page.wait_for_function('window.LMS && window.LMS.S.user && window.LMS.S.user.id', timeout=20000)
        visit(page, '/courses')
        assert 'Koding dan Kecerdasan Artifisial' in page.inner_text('#view')
        no_errors(page, 'migrasi')
        ctx.close()

    br.close()

ok = sum(1 for r in results if r[1])
print('\n%d lulus, %d gagal' % (ok, len(results) - ok))
sys.exit(0 if ok == len(results) else 1)
