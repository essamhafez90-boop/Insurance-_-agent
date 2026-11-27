// End-to-end tests of the three n8n workflows against fake Notion and Pipedrive APIs.
// Run: node --test tests/
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Runner, FakeNotion, FakePipedrive, router, loadWorkflows } from './harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'tests', 'output');
const TODAY = '2026-11-27';

// Render the committed workflow template with fake database ids, exactly as a user would.
function setup({ maxPageSize = 100 } = {}) {
  const notion = new FakeNotion({ maxPageSize });
  const pipedrive = new FakePipedrive();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-'));
  const idsFile = path.join(tmp, 'ids.json');
  const outFile = path.join(tmp, 'rendered.json');
  fs.writeFileSync(idsFile, JSON.stringify(notion.ids));
  execFileSync('python3', [path.join(ROOT, 'scripts/render_workflows.py'), '--no-env', '--ids', idsFile, '--out', outFile], { stdio: 'pipe' });
  const wfs = loadWorkflows(outFile);
  const byId = Object.fromEntries(wfs.map((w) => [w.id, w]));
  const http = router(notion, pipedrive);
  const runner = (id, today = TODAY) => new Runner(byId[id], { http, configOverrides: { today } });
  return { notion, pipedrive, runner, wfs };
}

const prop = (page, name) => {
  const p = page.properties[name];
  const v = p[p.type];
  if (p.type === 'title' || p.type === 'rich_text') return v.map((t) => t.plain_text).join('');
  if (p.type === 'select') return v ? v.name : null;
  if (p.type === 'date') return v ? v.start : null;
  if (p.type === 'relation') return v.map((r) => r.id);
  return v;
};

// ------------------------------------------------------------------ fixtures
function seedDeal(pd, overrides = {}) {
  const deal = {
    id: 101,
    title: 'Nile Steel – PAR 2027',
    status: 'won',
    value: 1250000,
    currency: 'EGP',
    won_time: '2026-11-25 10:15:00',
    org_id: { name: 'Nile Steel Industries', value: 501 },
    person_id: { name: 'Mona Adel', value: 701, email: [{ value: 'mona@example.test', primary: true }], phone: [{ value: '+20 100 000 0000', primary: true }] },
    [pd.key('Policy Number')]: 'PAR-2026-0042',
    [pd.key('Line of Business')]: '31',
    [pd.key('Insurer')]: 'Example Insurance Co.',
    [pd.key('Policy Start Date')]: '2026-12-01',
    [pd.key('Policy End Date')]: null,
    [pd.key('Sum Insured')]: 850000000,
    [pd.key('Commission Rate')]: 12.5,
    ...overrides,
  };
  pd.deals[deal.id] = deal;
  return deal;
}
const v1Won = (id, prevStatus = 'open') => ({ body: {
  v: 1, event: 'updated.deal', meta: { action: 'updated', object: 'deal', id },
  current: { id, status: 'won' }, previous: { id, status: prevStatus },
} });
const v2Change = (id, previous) => ({ body: {
  meta: { action: 'change', entity: 'deal', entity_id: String(id), version: '2.0' },
  data: { id, status: 'won' }, previous,
} });

// =================================================================== 1. WON DEAL
describe('Won deal → client, policy, commission', () => {
  test('creates client, policy and commission with correct values and links', async () => {
    const { notion, pipedrive, runner } = setup();
    seedDeal(pipedrive);
    const res = await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: v1Won(101) }]);
    const summary = res.output[0].json;
    assert.deepEqual(summary.created, { client: true, policy: true, commission: true });

    const [client] = notion.rows('clients');
    const [policy] = notion.rows('policies');
    const [commission] = notion.rows('commissions');
    assert.equal(notion.rows('clients').length, 1);
    assert.equal(prop(client, 'Name'), 'Nile Steel Industries');
    assert.equal(prop(client, 'Pipedrive Org ID'), 501);
    assert.equal(prop(client, 'Contact Email'), 'mona@example.test');

    assert.equal(prop(policy, 'Policy Number'), 'PAR-2026-0042');
    assert.equal(prop(policy, 'Line of Business'), 'Property All Risks'); // enum option id 31 resolved
    assert.equal(prop(policy, 'Gross Premium'), 1250000);
    assert.equal(prop(policy, 'Commission Rate'), 0.125);
    assert.equal(prop(policy, 'Start Date'), '2026-12-01');
    assert.equal(prop(policy, 'End Date'), '2027-11-30'); // start + 1 year - 1 day
    assert.equal(prop(policy, 'Won Date'), '2026-11-25');
    assert.equal(prop(policy, 'Status'), 'Active');
    assert.equal(prop(policy, 'Renewal Status'), 'Not Started');
    assert.deepEqual(prop(policy, 'Client'), [client.id]);

    assert.equal(prop(commission, 'Amount'), 156250);
    assert.equal(prop(commission, 'Currency'), 'EGP');
    assert.equal(prop(commission, 'Status'), 'Expected');
    assert.equal(prop(commission, 'Due Date'), '2027-01-15'); // start + 45 days
    assert.deepEqual(prop(commission, 'Policy'), [policy.id]);
    assert.deepEqual(prop(commission, 'Client'), [client.id]);
  });

  test('replaying the same webhook creates nothing new', async () => {
    const { notion, pipedrive, runner } = setup();
    seedDeal(pipedrive);
    await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: v1Won(101) }]);
    const res = await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: v1Won(101) }]);
    assert.deepEqual(res.output[0].json.created, { client: false, policy: false, commission: false });
    assert.equal(notion.rows('clients').length, 1);
    assert.equal(notion.rows('policies').length, 1);
    assert.equal(notion.rows('commissions').length, 1);
  });

  test('ignores deals that were already won, lost, open or deleted', async () => {
    const { notion, pipedrive, runner } = setup();
    seedDeal(pipedrive);
    const cases = [
      v1Won(101, 'won'),
      { body: { meta: { action: 'updated', object: 'deal' }, current: { id: 101, status: 'lost' }, previous: { status: 'open' } } },
      { body: { meta: { action: 'updated', object: 'deal' }, current: { id: 101, status: 'open' }, previous: { status: 'open' } } },
      { body: { meta: { action: 'deleted', object: 'deal' }, current: null, previous: { id: 101, status: 'won' } } },
      { body: { meta: { action: 'updated', object: 'person' }, current: { id: 7, status: 'won' } } },
      v2Change(101, { value: 1000 }), // v2: status did not change
      { body: 'not json' },
    ];
    for (const c of cases) {
      const res = await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: c }]);
      assert.equal(res.order.at(-1), 'Detect Won Deal', JSON.stringify(c));
    }
    assert.equal(pipedrive.calls.length, 0);
    assert.equal(notion.calls.length, 0);
  });

  test('accepts Pipedrive webhook v2 payloads', async () => {
    const { notion, pipedrive, runner } = setup();
    seedDeal(pipedrive);
    await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: v2Change(101, { status: 'open' }) }]);
    assert.equal(notion.rows('policies').length, 1);
  });

  test('second deal for the same organization reuses the client', async () => {
    const { notion, pipedrive, runner } = setup();
    seedDeal(pipedrive);
    seedDeal(pipedrive, { id: 102, value: 300000, currency: 'USD', [pipedrive.key('Line of Business')]: '33',
      [pipedrive.key('Policy Number')]: 'CY-77', [pipedrive.key('Commission Rate')]: null });
    await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: v1Won(101) }]);
    const res = await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: v1Won(102) }]);
    assert.deepEqual(res.output[0].json.created, { client: false, policy: true, commission: true });
    assert.equal(notion.rows('clients').length, 1);
    assert.equal(notion.rows('policies').length, 2);
    const cyber = notion.rows('policies').find((p) => prop(p, 'Pipedrive Deal ID') === 102);
    assert.equal(prop(cyber, 'Line of Business'), 'Cyber');
    const comm = notion.rows('commissions').find((c) => prop(c, 'Pipedrive Deal ID') === 102);
    assert.equal(prop(comm, 'Commission Rate'), 0.1); // default rate
    assert.equal(prop(comm, 'Amount'), 30000);
    assert.ok(res.output[0].json.warnings.some((w) => w.includes('default')));
  });

  test('recovers from a half-finished earlier run (policy exists, commission missing)', async () => {
    const { notion, pipedrive, runner } = setup();
    seedDeal(pipedrive);
    await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: v1Won(101) }]);
    const comm = notion.rows('commissions')[0];
    delete notion.pages[comm.id];
    const res = await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: v1Won(101) }]);
    assert.deepEqual(res.output[0].json.created, { client: false, policy: false, commission: true });
    assert.equal(notion.rows('policies').length, 1);
    assert.equal(notion.rows('commissions').length, 1);
  });

  test('deal without organization matches the client by name', async () => {
    const { notion, pipedrive, runner } = setup();
    seedDeal(pipedrive, { id: 103, org_id: null, person_id: { name: 'Karim Fawzy', value: 702 } });
    await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: v1Won(103) }]);
    seedDeal(pipedrive, { id: 104, org_id: null, person_id: { name: 'Karim Fawzy', value: 702 } });
    await runner('BrkWonDealNotion').run('Pipedrive Deal Webhook', [{ json: v1Won(104) }]);
    assert.equal(notion.rows('clients').length, 1);
    assert.equal(prop(notion.rows('clients')[0], 'Name'), 'Karim Fawzy');
  });
});

// ================================================================== 2. RENEWALS
function seedPolicies(notion, today = TODAY) {
  const [client] = [notion.insert('clients', { Name: { title: [{ text: { content: 'Delta Foods' } }] } })];
  return client.then((c) => {
    const add = (name, days, extra = {}) => notion.insert('policies', {
      'Policy Name': { title: [{ text: { content: name } }] },
      'Policy Number': { rich_text: [{ text: { content: `PN-${name}` } }] },
      Client: { relation: [{ id: c.id }] },
      'Pipedrive Org ID': { number: 601 },
      'Gross Premium': { number: 100000 },
      Currency: { select: { name: 'EGP' } },
      'End Date': { date: { start: addDays(today, days) } },
      Status: { select: { name: 'Active' } },
      'Renewal Status': { select: { name: 'Not Started' } },
      ...extra,
    });
    return Promise.all([
      add('A-45d', 45),
      add('B-60d', 60),
      add('C-61d', 61),
      add('D-10d-in-progress', 10, { 'Renewal Status': { select: { name: 'In Progress' } } }),
      add('E-expired', -1),
      add('F-cancelled', 30, { Status: { select: { name: 'Cancelled' } } }),
      add('G-20d-blank-status', 20, { 'Renewal Status': { select: null } }),
      add('H-today', 0),
    ]);
  });
}
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

describe('Renewals 60 days before expiry', () => {
  test('creates one renewal + Pipedrive deal per policy inside the window', async () => {
    const { notion, pipedrive, runner } = setup();
    await seedPolicies(notion);
    const res = await runner('BrkRenewals60Day').run('Daily 08:15', [{ json: {} }]);
    assert.equal(res.output[0].json.renewalsCreated, 4);
    const names = notion.rows('renewals').map((r) => prop(r, 'Name')).sort();
    assert.deepEqual(names.map((n) => n.split(' – ')[1]), ['A-45d', 'B-60d', 'G-20d-blank-status', 'H-today']);
    for (const r of notion.rows('renewals')) {
      assert.ok(prop(r, 'Pipedrive Deal ID') >= 9000, 'renewal linked to Pipedrive deal');
      assert.equal(prop(r, 'Status'), 'Open');
      assert.equal(prop(r, 'Client').length, 1);
    }
    const deals = Object.values(pipedrive.deals);
    assert.equal(deals.length, 4);
    assert.ok(deals.every((d) => d.org_id === 601 && d.currency === 'EGP' && d.value === 100000));
    const statuses = notion.rows('policies').map((p) => [prop(p, 'Policy Name'), prop(p, 'Renewal Status')]);
    assert.deepEqual(Object.fromEntries(statuses), {
      'A-45d': 'In Progress', 'B-60d': 'In Progress', 'C-61d': 'Not Started', 'D-10d-in-progress': 'In Progress',
      'E-expired': 'Not Started', 'F-cancelled': 'Not Started', 'G-20d-blank-status': 'In Progress', 'H-today': 'In Progress',
    });
  });

  test('running again (same day, next day) creates no duplicates', async () => {
    const { notion, pipedrive, runner } = setup();
    await seedPolicies(notion);
    await runner('BrkRenewals60Day').run('Daily 08:15', [{ json: {} }]);
    const r2 = await runner('BrkRenewals60Day').run('Daily 08:15', [{ json: {} }]);
    assert.equal(r2.order.at(-1), 'Plan Renewals'); // nothing left to plan
    const r3 = await runner('BrkRenewals60Day', addDays(TODAY, 1)).run('Daily 08:15', [{ json: {} }]);
    // Next day C-61d enters the window -> exactly one new renewal
    assert.equal(r3.output[0].json.renewalsCreated, 1);
    assert.equal(notion.rows('renewals').length, 5);
    assert.equal(Object.keys(pipedrive.deals).length, 5);
  });

  test('renewal key blocks duplicates even if someone resets Renewal Status', async () => {
    const { notion, pipedrive, runner } = setup();
    await seedPolicies(notion);
    await runner('BrkRenewals60Day').run('Daily 08:15', [{ json: {} }]);
    // Someone manually sets the policies that already have a renewal back to "Not Started".
    const renewed = new Set(notion.rows('renewals').map((r) => prop(r, 'Policy')[0]));
    assert.equal(renewed.size, 4);
    for (const p of notion.rows('policies')) if (renewed.has(p.id)) p.properties['Renewal Status'].select = { name: 'Not Started' };
    const res = await runner('BrkRenewals60Day').run('Daily 08:15', [{ json: {} }]);
    assert.equal(res.order.at(-1), 'Filter New Renewals');
    assert.equal(notion.rows('renewals').length, 4);
    assert.equal(Object.keys(pipedrive.deals).length, 4);
  });

  test('handles more than one page of Notion results', async () => {
    const { notion, runner } = setup({ maxPageSize: 2 });
    await seedPolicies(notion);
    const res = await runner('BrkRenewals60Day').run('Daily 08:15', [{ json: {} }]);
    assert.equal(res.output[0].json.renewalsCreated, 4);
    assert.ok(notion.calls.filter((c) => c.node === 'Query Expiring Policies').length >= 2);
  });
});

// ======================================================================= 3. EOS
async function seedEos(notion) {
  const c = await notion.insert('clients', { Name: { title: [{ text: { content: 'Cairo Logistics' } }] } });
  const pol = (name, extra) => notion.insert('policies', {
    'Policy Name': { title: [{ text: { content: name } }] },
    Client: { relation: [{ id: c.id }] },
    Status: { select: { name: 'Active' } },
    'Renewal Status': { select: { name: 'Not Started' } },
    Currency: { select: { name: 'EGP' } },
    ...extra,
  });
  const p1 = await pol('Cairo Logistics – Marine – 2026', { 'Gross Premium': { number: 400000 }, 'Won Date': { date: { start: '2026-11-24' } }, 'End Date': { date: { start: '2027-11-23' } } });
  await pol('Cairo Logistics – Cyber – 2026', { 'Gross Premium': { number: 50000 }, Currency: { select: { name: 'USD' } }, 'Won Date': { date: { start: '2026-11-10' } }, 'End Date': { date: { start: '2026-12-15' } } });
  await pol('Cairo Logistics – PAR – 2025', { 'Gross Premium': { number: 900000 }, 'End Date': { date: { start: '2027-01-20' } }, 'Renewal Status': { select: { name: 'In Progress' } } });
  await notion.insert('commissions', {
    Name: { title: [{ text: { content: 'Commission – Marine' } }] }, Policy: { relation: [{ id: p1.id }] },
    Amount: { number: 40000 }, Currency: { select: { name: 'EGP' } }, Status: { select: { name: 'Expected' } }, 'Due Date': { date: { start: '2027-01-08' } },
  });
  await notion.insert('commissions', {
    Name: { title: [{ text: { content: 'Commission – Old PAR' } }] },
    Amount: { number: 90000 }, Currency: { select: { name: 'EGP' } }, Status: { select: { name: 'Invoiced' } }, 'Due Date': { date: { start: '2026-10-01' } },
  });
  for (const [st, d] of [['Bound', '2026-06-01'], ['Bound', '2026-03-01'], ['Bound', '2026-02-01'], ['Lost', '2026-05-01']]) {
    await notion.insert('renewals', { Name: { title: [{ text: { content: `R ${d}` } }] }, Status: { select: { name: st } }, 'Expiry Date': { date: { start: d } } });
  }
}

describe('EOS scorecard', () => {
  test('webhook returns JSON', async () => {
    const { notion, runner } = setup();
    await seedEos(notion);
    const res = await runner('BrkEosScorecard1').run('Report Webhook', [{ json: { headers: {}, query: { format: 'json' } } }]);
    assert.equal(res.response.status, 200);
    assert.match(res.response.headers['Content-Type'], /application\/json/);
    const report = JSON.parse(res.response.body);
    const m = Object.fromEntries(report.measurables.map((x) => [x.key, x]));
    assert.deepEqual(report.period, { from: '2026-11-21', to: TODAY, days: 7, timezone: 'Africa/Cairo' });
    assert.equal(m.new_policies.actual, 1);
    assert.equal(m.new_policies.status, 'off_track'); // goal >= 2
    assert.deepEqual(m.new_premium.actual, { EGP: 400000 });
    assert.deepEqual(m.new_commission.actual, { EGP: 40000 });
    assert.equal(m.renewals_due_60.actual, 2);
    assert.equal(m.urgent_renewals_not_started.actual, 1); // Cyber, 18 days, not started
    assert.equal(m.overdue_commissions.actual, 1);
    assert.equal(m.renewal_retention.actual, 0.75);
    assert.equal(m.renewal_retention.status, 'off_track');
    assert.equal(m.renewal_retention.goal, '≥ 85%');
    // 4 off-track measurables + 1 urgent renewal + 1 overdue commission
    assert.equal(report.issues.length, 6);
    assert.equal(report.issues.filter((i) => i.startsWith('Off track')).length, 4);
    assert.ok(!notion.calls.some((c) => c.node === 'Create Report Page'));
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'eos_report.sample.json'), res.response.body + '\n');
  });

  test('webhook returns Markdown', async () => {
    const { notion, runner } = setup();
    await seedEos(notion);
    const res = await runner('BrkEosScorecard1').run('Report Webhook', [{ json: { headers: {}, query: { format: 'markdown', days: '30' } } }]);
    assert.match(res.response.headers['Content-Type'], /text\/markdown/);
    const md = res.response.body;
    assert.match(md, /^# EOS Scorecard \(30 days\) — 2026-10-29 to 2026-11-27/);
    assert.match(md, /\| Measurable \| Goal \| Actual \| Status \|/);
    assert.match(md, /\| New policies bound \| ≥ 2 \| 2 \| ✅ on track \|/); // 30-day window includes both
    assert.match(md, /Renewal not started: Cairo Logistics – Cyber – 2026 expires 2026-12-15 \(18 days\)/);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'eos_report.sample.md'), md);
  });

  test('weekly schedule saves the scorecard as a Notion page', async () => {
    const { notion, runner } = setup();
    await seedEos(notion);
    const res = await runner('BrkEosScorecard1').run('Weekly Sunday 07:45', [{ json: { timestamp: '2026-11-29T07:45:00+02:00' } }]);
    assert.equal(res.response, null);
    const pages = Object.values(notion.pages).filter((p) => p.parent.page_id === notion.ids.parent_page_id);
    assert.equal(pages.length, 1);
    assert.equal(pages[0].properties.title.title[0].text.content, 'EOS Weekly Scorecard — 2026-11-21 to 2026-11-27');
    assert.ok(pages[0].children.some((b) => b.type === 'table' && b.table.children.length === 8));
  });

  test('empty workspace still produces a valid report', async () => {
    const { runner } = setup();
    const res = await runner('BrkEosScorecard1').run('Report Webhook', [{ json: { headers: {}, query: {} } }]);
    const report = JSON.parse(res.response.body);
    assert.equal(report.measurables.find((m) => m.key === 'renewal_retention').status, 'no_data');
    assert.equal(report.newBusiness.count, 0);
  });
});
