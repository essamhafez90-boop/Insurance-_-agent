// Browser test for app/risk-desk.html with an in-memory stand-in for the claude.ai `db`/`user` runtime.
// Run: node app/test/browser_test.cjs [screenshot-dir]
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');

const PAGE = fs.readFileSync(path.join(__dirname, '..', 'risk-desk.html'), 'utf8');
const SHOTS = process.argv[2];
const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>:root{color-scheme:light}body{margin:0}[hidden]{display:none!important}</style></head><body>' + PAGE + '</body></html>';

const MOCK = `(() => {
  const store = new Map(); // path -> body
  const subs = new Set();
  const leases = new Map();
  const seed = window.__SEED__ || {};
  for (const [p, b] of Object.entries(seed)) store.set(p, b);
  const snapDoc = (p) => ({ id: p.split('/').pop(), exists: store.has(p), data: () => store.get(p) && JSON.parse(JSON.stringify(store.get(p))), metadata: { fromCache: false, hasPendingWrites: false } });
  const inColl = (c, p) => p.startsWith(c + '/') && p.split('/').length === c.split('/').length + 1;
  function notify() { for (const s of subs) s(); }
  function docRef(p) {
    if (p.split('/').length % 2) throw new TypeError('doc path parity');
    return { id: p.split('/').pop(), path: p,
      get: async () => snapDoc(p),
      set: async (b) => { store.set(p, JSON.parse(JSON.stringify(b))); window.__writes.push(['set', p]); notify(); },
      update: async (b) => { if (!store.has(p)) throw { code: 'invalid_argument', message: 'missing ' + p }; store.set(p, { ...store.get(p), ...JSON.parse(JSON.stringify(b)) }); window.__writes.push(['update', p]); notify(); },
      delete: async () => { store.delete(p); notify(); },
      acquire: async ({ holder, ttlMs }) => { const l = leases.get(p); const now = Date.now(); if (l && l.until > now && l.holder !== holder) return { acquired: false }; leases.set(p, { holder, until: now + (ttlMs || 30000) }); return { acquired: true, holder }; },
      onSnapshot: (next) => { const f = () => setTimeout(() => next(snapDoc(p))); subs.add(f); f(); return () => subs.delete(f); },
    };
  }
  function collRef(c) {
    return { path: c, doc: (id) => docRef(c + '/' + (id || Math.random().toString(36).slice(2))),
      onSnapshot: (next) => { const f = () => setTimeout(() => { const docs = [...store.keys()].filter((k) => inColl(c, k)).sort().map(snapDoc); next({ docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: { fromCache: false, hasPendingWrites: false } }); }); subs.add(f); f(); return () => subs.delete(f); } };
  }
  window.__writes = [];
  window.__store = store;
  const db = { doc: docRef, collection: collRef };
  const me = { id: 'u_test1', name: 'Essam', avatarUrl: 'data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22/>', color: '#336', email: null, isOwner: true, canEdit: true };
  const user = { me: async () => me, id: async () => me.id, can: async () => true, isOwner: async () => true, canEdit: async () => true,
    profiles: async (ids) => Object.fromEntries([].concat(ids).map((id) => [id, { id, name: id === me.id ? 'Essam' : 'Team member', avatarUrl: me.avatarUrl, color: '#336', isMe: id === me.id }])) };
  const downloads = { save: async ({ filename, data }) => { window.__downloads.push({ filename, data: String(data) }); } };
  window.__downloads = [];
  window.claude = { use: async (n) => ({ db, user, downloads })[n] ?? null };
})();`;

function cairoToday() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date()); }
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

(async () => {
  const T = cairoToday();
  const seed = {
    'clients/cli_seed': { name: 'Delta Foods', status: 'Active', industry: 'Food manufacturing' },
    'policies/pol_seed': { dealId: 'seed', clientId: 'cli_seed', name: 'Delta Foods – Property All Risks – 2026', lob: 'Property All Risks', insurer: 'Insurer A',
      currency: 'EGP', premium: 400000, commissionRate: 0.1, startDate: addDays(T, -320), endDate: addDays(T, 45), wonDate: addDays(T, -330), status: 'Active', renewalStatus: 'NotStarted' },
    'policies/pol_far': { dealId: 'far', clientId: 'cli_seed', name: 'Delta Foods – Marine – 2026', lob: 'Marine', currency: 'USD', premium: 20000, commissionRate: 0.15,
      startDate: addDays(T, -200), endDate: addDays(T, 61), wonDate: addDays(T, -210), status: 'Active', renewalStatus: 'NotStarted' },
  };
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/fonts\.g/.test(m.text())) errors.push(m.text()); });
  await page.route('https://fonts.googleapis.com/**', (r) => r.fulfill({ status: 200, body: '' }));
  await page.addInitScript(`window.__SEED__ = ${JSON.stringify(seed)};` + MOCK);
  await page.route('http://risk-desk.test/', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));
  await page.goto('http://risk-desk.test/');
  await page.waitForTimeout(800);

  // 1) renewal created automatically for the 45-day policy only
  let keys = await page.evaluate(() => [...window.__store.keys()]);
  const renKey = `renewals/ren_pol_seed_${addDays(T, 45)}`;
  assert.ok(keys.includes(renKey), 'renewal record for 45-day policy');
  assert.ok(keys.includes(`deals/rdl_pol_seed_${addDays(T, 45)}`), 'renewal deal');
  assert.ok(!keys.some((k) => k.includes('pol_far') && k.startsWith('renewals/')), 'no renewal for 61-day policy');
  assert.equal(await page.evaluate(() => window.__store.get('policies/pol_seed').renewalStatus), 'InProgress');
  console.log('ok  renewal auto-created at 45 days, not at 61');

  // reload-equivalent: run again -> no duplicate writes to renewals
  const before = await page.evaluate(() => window.__writes.filter(([, p]) => p.startsWith('renewals/')).length);
  await page.evaluate(() => { location.hash = '#renewals'; });
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => window.__writes.filter(([, p]) => p.startsWith('renewals/')).length), before);
  console.log('ok  renewal not duplicated');

  // 2) new deal -> won -> client, policy, commission
  await page.click('#newDealBtn');
  await page.fill('#d_title', 'Nile Steel – Property 2027');
  await page.fill('#d_newClient', 'Nile Steel Industries');
  await page.selectOption('#d_lob', 'Property All Risks');
  await page.fill('#d_insurer', 'Insurer B');
  await page.fill('#d_premium', '1,250,000');
  await page.fill('#d_rate', '12.5');
  await page.fill('#d_start', '2026-12-01');
  await page.selectOption('#d_stage', 'won');
  await page.click('#dealForm button[type=submit]');
  await page.waitForTimeout(600);
  const st = await page.evaluate(() => Object.fromEntries([...window.__store.entries()]));
  const dealKey = Object.keys(st).find((k) => k.startsWith('deals/deal_'));
  const did = dealKey.split('/')[1];
  const pol = st['policies/pol_' + did], com = st['commissions/com_' + did];
  assert.ok(pol && com, 'policy and commission created');
  assert.equal(pol.endDate, '2027-11-30');
  assert.equal(pol.premium, 1250000);
  assert.equal(com.amount, 156250);
  assert.equal(com.dueDate, '2027-01-15');
  const newClients = Object.entries(st).filter(([k, v]) => k.startsWith('clients/') && v.name === 'Nile Steel Industries');
  assert.equal(newClients.length, 1);
  assert.equal(pol.clientId, newClients[0][0].split('/')[1]);
  console.log('ok  won deal -> client + policy + commission (EGP 156,250)');

  // 3) save the won deal again -> nothing duplicated
  await page.evaluate(() => { location.hash = '#pipeline'; });
  await page.waitForTimeout(300);
  await page.click('.card:has-text("Nile Steel – Property 2027")');
  await page.click('#dealForm button[type=submit]');
  await page.waitForTimeout(500);
  const st2 = await page.evaluate(() => [...window.__store.keys()]);
  assert.equal(st2.filter((k) => k.startsWith('policies/')).length, 3);
  assert.equal(st2.filter((k) => k.startsWith('commissions/')).length, 1);
  assert.equal(st2.filter((k) => k.startsWith('clients/')).length, 2);
  console.log('ok  re-saving a won deal creates no duplicates');

  // 4) renewal deal won -> old policy Renewed, new policy created
  await page.click(`.card:has-text("تجديد – Delta Foods")`);
  await page.selectOption('#d_stage', 'won');
  await page.click('#dealForm button[type=submit]');
  await page.waitForTimeout(600);
  const st3 = await page.evaluate(() => Object.fromEntries([...window.__store.entries()]));
  assert.equal(st3['policies/pol_seed'].status, 'Renewed');
  assert.equal(st3[renKey].status, 'Bound');
  assert.ok(st3[`policies/pol_rdl_pol_seed_${addDays(T, 45)}`], 'renewed policy created');
  console.log('ok  renewal won -> old policy Renewed, new term created');

  // 5) EOS exports
  await page.evaluate(() => { location.hash = '#dashboard'; });
  await page.waitForTimeout(300);
  await page.click('button:has-text("تنزيل JSON")');
  await page.click('button:has-text("تنزيل Markdown")');
  await page.waitForTimeout(200);
  const dls = await page.evaluate(() => window.__downloads);
  const rep = JSON.parse(dls[0].data);
  assert.equal(rep.measurables.find((m) => m.key === 'new_policies').actual, 2);
  assert.match(dls[1].data, /^# EOS Weekly Scorecard/);
  assert.match(dls[1].data, /\| Measurable \| Goal \| Actual \| Status \|/);
  console.log('ok  EOS JSON + Markdown export');

  // layout checks + screenshots
  for (const [w, scheme] of [[1280, 'light'], [400, 'light'], [400, 'dark'], [1280, 'dark']]) {
    await page.setViewportSize({ width: w, height: 900 });
    await page.emulateMedia({ colorScheme: scheme });
    for (const v of ['dashboard', 'pipeline', 'policies']) {
      await page.evaluate((v) => { location.hash = '#' + v; }, v);
      await page.waitForTimeout(200);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(over <= 1, `horizontal overflow ${over}px at ${w}px on ${v}`);
      if (SHOTS && v !== 'policies') await page.screenshot({ path: path.join(SHOTS, `${v}-${w}-${scheme}.png`), fullPage: false });
    }
  }
  console.log('ok  no horizontal overflow at 1280px / 400px, light + dark');
  assert.deepEqual(errors, []);
  console.log('ok  no console errors');
  await browser.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
