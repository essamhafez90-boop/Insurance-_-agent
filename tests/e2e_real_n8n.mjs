// Optional end-to-end check inside a REAL n8n instance (no Notion/Pipedrive accounts needed).
//
// A local mock of the Notion + Pipedrive APIs is started, the workflows are rendered, pointed at
// the mock, imported into a throw-away n8n home folder, and executed:
//   - renewals + EOS (schedule path) with `n8n execute`
//   - won deal + EOS (webhook path) through real HTTP webhooks on `n8n start`
//
// Usage:
//   N8N_BIN=/path/to/node_modules/n8n/bin/n8n N8N_NODE=/path/to/node24 node tests/e2e_real_n8n.mjs
// n8n 2.x needs Node >= 24 (N8N_NODE); this driver itself runs on Node >= 20.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FakeNotion, FakePipedrive } from './harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const N8N_BIN = process.env.N8N_BIN;
const N8N_NODE = process.env.N8N_NODE || process.execPath;
if (!N8N_BIN) { console.error('set N8N_BIN to the n8n bin script'); process.exit(2); }

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-e2e-'));
const home = path.join(work, 'home');
fs.mkdirSync(home);
const log = (...a) => console.log('[e2e]', ...a);
const prop = (page, name) => {
  const p = page.properties[name]; const v = p[p.type];
  if (p.type === 'title' || p.type === 'rich_text') return v.map((t) => t.plain_text).join('');
  if (p.type === 'select') return v ? v.name : null;
  if (p.type === 'date') return v ? v.start : null;
  if (p.type === 'relation') return v.map((r) => r.id);
  return v;
};

// ------------------------------------------------------------------ mock API
const notion = new FakeNotion({ maxPageSize: 2 }); // force real pagination
const pipedrive = new FakePipedrive();
const authSeen = { notion: 0, pipedrive: 0 };
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : undefined;
  const u = new URL(req.url, 'http://x');
  try {
    let out;
    if (u.pathname.startsWith('/notion/')) {
      if (req.headers.authorization === 'Bearer fake-notion-key') authSeen.notion++;
      out = await notion.handle({
        method: req.method, url: 'https://api.notion.com' + u.pathname.slice(7) + u.search, body,
        headers: { 'Notion-Version': req.headers['notion-version'] }, credential: req.headers.authorization ? 'notionApi' : null,
      });
    } else if (u.pathname.startsWith('/pipedrive/')) {
      if (u.searchParams.get('api_token') === 'fake-pipedrive-token') authSeen.pipedrive++;
      out = await pipedrive.handle({
        method: req.method, url: 'https://api.pipedrive.com' + u.pathname.slice(10) + u.search, body,
        credential: u.searchParams.get('api_token') ? 'pipedriveApi' : null,
      });
    } else throw Object.assign(new Error('not found'), { status: 404 });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  } catch (e) {
    log('mock API error:', req.method, u.pathname, e.message);
    res.writeHead(e.status || 500, { 'content-type': 'application/json' }).end(JSON.stringify({ message: e.message }));
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const MOCK = `http://127.0.0.1:${server.address().port}`;
log('mock API on', MOCK);

// ---------------------------------------------------------- render + rewrite
const CRED = { notion: 'e2eNotionCred001', pipedrive: 'e2ePipedriveCr01', basic: 'e2eBasicAuth0001', header: 'e2eHeaderAuth001' };
fs.writeFileSync(path.join(work, 'ids.json'), JSON.stringify(notion.ids));
execFileSync('python3', [path.join(ROOT, 'scripts/render_workflows.py'), '--no-env', '--ids', path.join(work, 'ids.json'), '--out', path.join(work, 'rendered.json')]);
let text = fs.readFileSync(path.join(work, 'rendered.json'), 'utf8')
  .replaceAll('https://api.notion.com', `${MOCK}/notion`)
  .replaceAll('https://api.pipedrive.com', `${MOCK}/pipedrive`);
const wfs = JSON.parse(text);
for (const wf of wfs) {
  assert.equal(wf.active, false);
  for (const n of wf.nodes) {
    const c = n.credentials || {};
    if (c.notionApi) c.notionApi.id = CRED.notion;
    if (c.pipedriveApi) c.pipedriveApi.id = CRED.pipedrive;
    if (c.httpBasicAuth) c.httpBasicAuth.id = CRED.basic;
    if (c.httpHeaderAuth) c.httpHeaderAuth.id = CRED.header;
  }
}
// A schedule-only copy of the EOS workflow so `n8n execute` starts from the schedule trigger.
const eosSched = JSON.parse(JSON.stringify(wfs.find((w) => w.id === 'BrkEosScorecard1')));
eosSched.id = 'BrkEosSchedTest1';
eosSched.name += ' (schedule test copy)';
eosSched.nodes = eosSched.nodes.filter((n) => n.name !== 'Report Webhook');
delete eosSched.connections['Report Webhook'];
for (const n of eosSched.nodes) if (n.webhookId) delete n.webhookId;
// n8n 2.x `execute` starts from an Execute Workflow Trigger: add one to the scheduled test copies.
const renewSched = JSON.parse(JSON.stringify(wfs.find((w) => w.id === 'BrkRenewals60Day')));
renewSched.id = 'BrkRenewSchedTst';
renewSched.name += ' (CLI test copy)';
for (const w of [renewSched, eosSched]) {
  w.nodes.push({ id: 'cli-trigger-' + w.id, name: 'CLI Trigger', type: 'n8n-nodes-base.executeWorkflowTrigger',
    typeVersion: 1.1, position: [0, 400], parameters: { inputSource: 'passthrough' } });
  w.connections['CLI Trigger'] = { main: [[{ node: 'Config', type: 'main', index: 0 }]] };
}
fs.writeFileSync(path.join(work, 'workflows.json'), JSON.stringify([...wfs, renewSched, eosSched], null, 2));
fs.writeFileSync(path.join(work, 'credentials.json'), JSON.stringify([
  { id: CRED.notion, name: 'Notion – Broker CRM', type: 'notionApi', data: { apiKey: 'fake-notion-key' } },
  { id: CRED.pipedrive, name: 'Pipedrive – Broker CRM', type: 'pipedriveApi', data: { apiToken: 'fake-pipedrive-token' } },
  { id: CRED.basic, name: 'Pipedrive Webhook Basic Auth', type: 'httpBasicAuth', data: { user: 'pipedrive', password: 'e2e-pass' } },
  { id: CRED.header, name: 'EOS Report API Key', type: 'httpHeaderAuth', data: { name: 'X-Report-Key', value: 'e2e-key' } },
]));

// ------------------------------------------------------------------ n8n CLI
const N8N_PORT = 5600 + Math.floor(Math.random() * 300);
const env = {
  ...process.env, N8N_USER_FOLDER: home, N8N_PORT: String(N8N_PORT), N8N_LISTEN_ADDRESS: '127.0.0.1',
  N8N_DIAGNOSTICS_ENABLED: 'false', N8N_VERSION_NOTIFICATIONS_ENABLED: 'false', N8N_ENCRYPTION_KEY: 'e2e-only-key',
  GENERIC_TIMEZONE: 'Africa/Cairo', N8N_SECURE_COOKIE: 'false', DB_SQLITE_POOL_SIZE: '2',
};
// Async on purpose: the mock API lives in this process and must keep serving while n8n runs.
function cli(args, { allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(N8N_NODE, [N8N_BIN, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 240000);
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 || allowFail) resolve(out);
      else reject(new Error(`n8n ${args.join(' ')} failed (exit ${code}):\n${out.slice(-4000)}`));
    });
  });
}

log('importing credentials and workflows (inactive)…');
await cli(['import:credentials', `--input=${path.join(work, 'credentials.json')}`]);
await cli(['import:workflow', `--input=${path.join(work, 'workflows.json')}`]);
const listed = await cli(['list:workflow', '--active=true'], { allowFail: true });
assert.ok(!/Brk/.test(listed), 'no workflow may be active right after import');
log('imported; active workflows after import: none');

// ------------------------------------------------------ scheduled workflows
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const client = await notion.insert('clients', { Name: { title: [{ text: { content: 'Delta Foods' } }] } });
for (const [name, days, rs] of [['A-45d', 45, 'Not Started'], ['B-60d', 60, 'Not Started'], ['C-61d', 61, 'Not Started'], ['D-10d', 10, 'In Progress'], ['G-20d', 20, 'Not Started']]) {
  await notion.insert('policies', {
    'Policy Name': { title: [{ text: { content: name } }] }, Client: { relation: [{ id: client.id }] },
    'Pipedrive Org ID': { number: 601 }, 'Gross Premium': { number: 100000 }, Currency: { select: { name: 'EGP' } },
    'End Date': { date: { start: addDays(today, days) } }, Status: { select: { name: 'Active' } },
    'Renewal Status': { select: { name: rs } }, 'Won Date': { date: { start: addDays(today, -2) } },
  });
}
log('n8n execute: renewals (run 1)…');
let outp = await cli(['execute', '--id=BrkRenewSchedTst']);
assert.equal(notion.rows('renewals').length, 3, outp.slice(-2000));
assert.equal(Object.keys(pipedrive.deals).length, 3);
assert.ok(notion.rows('renewals').every((r) => prop(r, 'Pipedrive Deal ID') >= 9000));
log('renewals run 1: 3 renewals + 3 Pipedrive deals (A-45d, B-60d, G-20d)');
log('n8n execute: renewals (run 2, must not duplicate)…');
await cli(['execute', '--id=BrkRenewSchedTst']);
assert.equal(notion.rows('renewals').length, 3);
assert.equal(Object.keys(pipedrive.deals).length, 3);
log('renewals run 2: no duplicates');

log('n8n execute: EOS schedule path…');
outp = await cli(['execute', '--id=BrkEosSchedTest1']);
const reportPages = Object.values(notion.pages).filter((p) => p.parent.page_id === notion.ids.parent_page_id);
assert.equal(reportPages.length, 1, outp.slice(-2000));
log('EOS weekly page created in Notion:', reportPages[0].properties.title.title[0].text.content);

// --------------------------------------------------------- webhook workflows
await cli(['publish:workflow', '--id=BrkWonDealNotion']);
await cli(['publish:workflow', '--id=BrkEosScorecard1']);
log('starting n8n (test instance, mock APIs only) …');
const proc = spawn(N8N_NODE, [N8N_BIN, 'start'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let n8nLog = '';
proc.stdout.on('data', (d) => { n8nLog += d; });
proc.stderr.on('data', (d) => { n8nLog += d; });
const base = `http://127.0.0.1:${N8N_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let exitCode = 1;
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch {}
    if (i > 120) throw new Error('n8n did not start:\n' + n8nLog.slice(-3000));
    await sleep(1000);
  }
  for (let i = 0; i < 30 && !/Activated|active/i.test(n8nLog); i++) await sleep(500);
  await sleep(1500);

  pipedrive.deals[101] = {
    id: 101, title: 'Nile Steel – PAR', status: 'won', value: 1250000, currency: 'EGP', won_time: `${today} 09:00:00`,
    org_id: { name: 'Nile Steel Industries', value: 501 }, person_id: { name: 'Mona Adel', value: 701, email: [{ value: 'mona@example.test', primary: true }] },
    [pipedrive.key('Line of Business')]: '32', [pipedrive.key('Policy Number')]: 'CAR-1', [pipedrive.key('Commission Rate')]: 15,
  };
  const hook = (body, pass = 'e2e-pass') => fetch(`${base}/webhook/pipedrive/deal-won`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(`pipedrive:${pass}`).toString('base64') },
  });
  const wonBody = { meta: { action: 'updated', object: 'deal', id: 101 }, current: { id: 101, status: 'won' }, previous: { status: 'open' } };

  const denied = await hook(wonBody, 'wrong');
  assert.equal(denied.status, 401, 'webhook must reject a wrong password');
  log('webhook rejects wrong basic-auth password: 401');

  const r1 = await hook(wonBody);
  assert.equal(r1.status, 200, await r1.text());
  const waitFor = async (fn, what) => { for (let i = 0; i < 60; i++) { if (fn()) return; await sleep(500); } throw new Error('timeout waiting for ' + what + '\n' + n8nLog.slice(-3000)); };
  await waitFor(() => notion.rows('commissions').length === 1, 'commission');
  const pol = notion.rows('policies').find((p) => prop(p, 'Pipedrive Deal ID') === 101);
  assert.equal(prop(pol, 'Line of Business'), 'Engineering');
  assert.equal(prop(notion.rows('commissions')[0], 'Amount'), 187500);
  log('won webhook: client + policy + commission created (EGP 187,500 commission)');

  await hook(wonBody);
  await sleep(4000);
  assert.equal(notion.rows('clients').filter((c) => prop(c, 'Name') === 'Nile Steel Industries').length, 1);
  assert.equal(notion.rows('commissions').length, 1);
  log('won webhook replay: no duplicates');

  const noKey = await fetch(`${base}/webhook/eos-report?format=json`);
  assert.equal(noKey.status, 403);
  const j = await fetch(`${base}/webhook/eos-report?format=json`, { headers: { 'X-Report-Key': 'e2e-key' } });
  assert.equal(j.status, 200);
  assert.match(j.headers.get('content-type'), /application\/json/);
  const report = await j.json();
  assert.ok(report.measurables.find((m) => m.key === 'new_policies').actual >= 1);
  const md = await fetch(`${base}/webhook/eos-report?format=markdown`, { headers: { 'X-Report-Key': 'e2e-key' } });
  assert.match(md.headers.get('content-type'), /text\/markdown/);
  const mdText = await md.text();
  assert.match(mdText, /^# EOS Weekly Scorecard/);
  log('EOS webhook: JSON and Markdown OK; missing API key -> 403');
  fs.writeFileSync(path.join(work, 'eos.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(work, 'eos.md'), mdText);
  log('auth applied by n8n credentials — Notion requests:', authSeen.notion, 'Pipedrive requests:', authSeen.pipedrive);
  log('ALL REAL-N8N CHECKS PASSED. Work dir:', work);
  exitCode = 0;
} catch (e) {
  console.error(e);
  console.error('---- n8n log tail ----\n' + n8nLog.slice(-4000));
} finally {
  proc.kill('SIGTERM');
  server.close();
  setTimeout(() => process.exit(exitCode), 1500);
}
