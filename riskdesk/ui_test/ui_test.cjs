// End-to-end UI test: starts the real server on a temp database and drives it in Chromium.
// Run from riskdesk/:  node ui_test/ui_test.cjs [python-bin] [screenshot-dir]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');

const PY = process.argv[2] || 'python3';
const SHOTS = process.argv[3];
const PORT = 8700 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'riskdesk-ui-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = spawn(PY, ['-m', 'uvicorn', 'riskdesk.main:create_app', '--factory', '--port', String(PORT)], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DATABASE_URL: `sqlite:///${tmp}/ui.db`, SECRET_KEY: 'ui-test-secret', RENEWAL_JOB_ENABLED: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  const browser = await chromium.launch();
  let code = 1;
  try {
    for (let i = 0; ; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} if (i > 60) throw new Error('server did not start\n' + log); await sleep(250); }
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    await ctx.route('https://fonts.googleapis.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

    // first-run setup
    await page.goto(BASE + '/');
    await page.fill('#s_name', 'Essam');
    await page.fill('#s_email', 'essam@firm.test');
    await page.fill('#s_pw', 'correct-horse-battery');
    await page.click('button[type=submit]');
    await page.waitForSelector('#newDealBtn');
    console.log('ok  first-run setup creates the admin and signs in');

    // won deal
    await page.click('#newDealBtn');
    await page.fill('#d_title', 'Nile Steel – Property 2027');
    await page.fill('#d_newClient', 'Nile Steel Industries');
    await page.fill('#d_premium', '1,250,000');
    await page.fill('#d_rate', '12.5');
    await page.fill('#d_start', '2026-12-01');
    await page.selectOption('#d_stage', 'won');
    await page.click('#dealForm button[type=submit]');
    await page.waitForSelector('#overlay[hidden]', { state: 'attached' });
    await page.goto(BASE + '/#commissions');
    await page.waitForSelector('text=EGP 156,250');
    await page.goto(BASE + '/#policies');
    await page.waitForSelector('text=Nile Steel Industries – Property All Risks – 2026');
    console.log('ok  won deal -> policy + commission EGP 156,250 visible');

    // team member
    await page.goto(BASE + '/#team');
    await page.fill('#u_name', 'Sara');
    await page.fill('#u_email', 'sara@firm.test');
    await page.selectOption('#u_role', 'viewer');
    await page.fill('#u_pw', 'temporary-pass-123');
    await page.click('button:has-text("إضافة عضو")');
    await page.waitForSelector('td >> text=sara@firm.test');
    const viewer = await (await browser.newContext()).newPage();
    await viewer.context().route('https://fonts.googleapis.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
    await viewer.goto(BASE + '/');
    await viewer.fill('#l_email', 'sara@firm.test');
    await viewer.fill('#l_pw', 'temporary-pass-123');
    await viewer.click('button[type=submit]');
    await viewer.waitForSelector('text=حسابك للعرض فقط');
    assert.equal(await viewer.isVisible('#newDealBtn'), false);
    console.log('ok  admin adds a viewer; viewer signs in read-only');

    // EOS export downloads
    await page.goto(BASE + '/#dashboard');
    await page.waitForSelector('text=بوالص جديدة تم التعاقد عليها');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('text=تنزيل Markdown')]);
    const md = fs.readFileSync(await dl.path(), 'utf8');
    assert.match(md, /^# EOS Weekly Scorecard/);
    const [dj] = await Promise.all([page.waitForEvent('download'), page.click('text=تنزيل JSON')]);
    const rep = JSON.parse(fs.readFileSync(await dj.path(), 'utf8'));
    assert.equal(rep.measurables.find((m) => m.key === 'new_policies').actual, 1);
    console.log('ok  EOS Markdown + JSON downloads');

    // referrer brings a client: payout follows our commission collection
    await page.goto(BASE + '/#referrers');
    await page.click('#view .section-head button:has-text("+ وسيط")');
    await page.fill('#r_name', 'Ahmed Referral');
    await page.fill('#r_phone', '+20 100 111 2222');
    await page.fill('#r_rate', '25');
    await page.click('button:has-text("إضافة الوسيط")');
    await page.waitForSelector('td >> text=Ahmed Referral');
    await page.click('#newDealBtn');
    await page.fill('#d_title', 'Unit owner – Property');
    await page.fill('#d_newClient', 'Mona Unit Owner');
    await page.fill('#d_premium', '500000');
    await page.fill('#d_rate', '10');
    await page.selectOption('#d_ref', { index: 1 });
    await page.selectOption('#d_stage', 'won');
    await page.click('#dealForm button[type=submit]');
    await page.waitForSelector('#overlay[hidden]', { state: 'attached' });
    await page.goto(BASE + '/#referrers');
    await page.waitForSelector('td >> text=EGP 12,500');
    await page.waitForSelector('text=بانتظار تحصيل عمولتنا');
    await page.goto(BASE + '/#commissions');
    await page.click('tr:has-text("Mona Unit Owner")');
    await page.selectOption('#m_status', 'Received');
    await page.click('#overlay button[type=submit]');
    await page.waitForSelector('#overlay[hidden]', { state: 'attached' });
    await page.goto(BASE + '/#referrers');
    await page.waitForSelector('span.pill:has-text("مستحق للوسيط")');
    console.log('ok  referrer: EGP 12,500 share (25% of commission), becomes due when we collect');

    // managed unit brought by the referrer: 25% of our profit every 3 months
    await page.goto(BASE + '/#units');
    await page.click('#view .section-head button:has-text("+ وحدة")');
    await page.fill('#u_unit', 'Unit 12B – Zayed Towers');
    await page.fill('#u_newOwner', 'Karim Unit Owner');
    await page.fill('#u_rent', '10000');
    await page.fill('#u_fee', '10');
    await page.selectOption('#u_ref', { index: 1 });
    await page.click('#unitForm button[type=submit]');
    await page.waitForSelector('#overlay[hidden]', { state: 'attached' });
    await page.click('tr:has-text("Unit 12B")');
    await page.waitForSelector('#overlay td >> text=EGP 3,000');
    await page.waitForSelector('#overlay td >> text=EGP 750');
    await page.click('#overlay tbody tr');
    await page.fill('#q_exp', '1000');
    await page.fill('#q_expnote', 'AC maintenance');
    await page.waitForSelector('#q_net:has-text("EGP 2,000")');
    await page.selectOption('#q_status', 'Collected');
    await page.click('#overlay button[type=submit]');
    await page.waitForSelector('#overlay[hidden]', { state: 'attached' });
    await page.goto(BASE + '/#referrers');
    await page.waitForSelector('tr:has-text("Unit 12B") >> text=مستحق للوسيط');
    await page.waitForSelector('tr:has-text("Unit 12B") >> text=EGP 500');
    console.log('ok  unit: share EGP 750 → EGP 500 after EGP 1,000 expenses (25% of net 2,000), due after collection');

    // renewals button (none due) and layout
    await page.goto(BASE + '/#renewals');
    await page.click('text=تشغيل فحص التجديدات الآن');
    await page.waitForSelector('text=لا توجد تجديدات جديدة مستحقة');
    for (const [w, scheme] of [[1280, 'light'], [400, 'light'], [400, 'dark']]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      for (const v of ['dashboard', 'pipeline', 'units', 'referrers', 'team']) {
        await page.goto(`${BASE}/#${v}`);
        await page.waitForSelector('#view > *');
        const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.ok(over <= 1, `overflow ${over}px at ${w} on ${v}`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${v}-${w}-${scheme}.png`) });
      }
    }
    console.log('ok  no horizontal overflow (1280/400, light/dark)');

    // logout
    await page.click('text=خروج');
    await page.waitForSelector('#l_email');
    console.log('ok  logout');
    assert.deepEqual(errors.filter((e) => !/401/.test(e)), []);
    console.log('ok  no console errors (CSP-clean)');
    code = 0;
  } catch (e) {
    console.error('FAIL', e, '\n--- server log ---\n' + log.slice(-3000));
  } finally {
    await browser.close();
    server.kill();
    process.exit(code);
  }
})();
