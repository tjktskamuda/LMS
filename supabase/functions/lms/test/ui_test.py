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
            results.append((name, False, str(e)))
            print('  ✗ %s\n      %s' % (name, str(e)[:600]), flush=True)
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
