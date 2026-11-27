// EOS weekly scorecard from Notion data, as JSON and Markdown (+ Notion blocks for the scheduled run).
const cfg = getConfig();
const trigger = $('Config').first().json;
const fromWebhook = !!(trigger.query || trigger.headers);
const q = trigger.query || {};
const fmtParam = String(q.format || 'json').toLowerCase();
const format = ['md', 'markdown'].includes(fmtParam) ? 'markdown' : 'json';
const periodDays = Math.min(Math.max(parseInt(q.days, 10) || cfg.eos.periodDays, 1), 366);
const today = cfg.today;
const from = addDays(today, -(periodDays - 1));
const G = cfg.eos.goals;
const B = cfg.business;

const policies = notionResults($('Query Policies').all()).map((p) => ({
  id: p.id,
  name: readProp(p, 'Policy Name') || 'Policy',
  policyNumber: readProp(p, 'Policy Number'),
  status: readProp(p, 'Status'),
  renewalStatus: readProp(p, 'Renewal Status'),
  lineOfBusiness: readProp(p, 'Line of Business'),
  premium: readProp(p, 'Gross Premium') || 0,
  currency: readProp(p, 'Currency') || B.defaultCurrency,
  endDate: readProp(p, 'End Date'),
  wonDate: readProp(p, 'Won Date'),
}));
const commissions = notionResults($('Query Commissions').all()).map((c) => ({
  name: readProp(c, 'Name'),
  policyIds: readProp(c, 'Policy') || [],
  amount: readProp(c, 'Amount') || 0,
  currency: readProp(c, 'Currency') || B.defaultCurrency,
  status: readProp(c, 'Status'),
  dueDate: readProp(c, 'Due Date'),
}));
const renewals = notionResults($('Query Renewals').all()).map((r) => ({
  status: readProp(r, 'Status'),
  expiryDate: readProp(r, 'Expiry Date'),
}));

function sumBy(rows, field) {
  const out = {};
  for (const r of rows) out[r.currency] = round2((out[r.currency] || 0) + (Number(r[field]) || 0));
  return out;
}
function money(map) {
  const parts = Object.entries(map).sort().map(([cur, v]) => `${cur} ${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
  return parts.length ? parts.join(' · ') : '0';
}
const inPeriod = (d) => d && d.slice(0, 10) >= from && d.slice(0, 10) <= today;

// New business won in the period
const newBusiness = policies.filter((p) => inPeriod(p.wonDate));
const newIds = new Set(newBusiness.map((p) => p.id));
const newCommissions = commissions.filter((c) => c.policyIds.some((id) => newIds.has(id)));

// Renewal pipeline
const renewalWindow = policies
  .filter((p) => p.status === 'Active' && p.endDate)
  .map((p) => ({ ...p, daysToExpiry: daysBetween(today, p.endDate) }))
  .filter((p) => p.daysToExpiry >= 0 && p.daysToExpiry <= B.renewalWindowDays)
  .sort((a, b) => a.daysToExpiry - b.daysToExpiry);
const urgentNotStarted = renewalWindow.filter(
  (p) => p.daysToExpiry <= B.renewalUrgentDays && (!p.renewalStatus || p.renewalStatus === 'Not Started'));

// Commissions
const outstanding = commissions.filter((c) => c.status === 'Expected' || c.status === 'Invoiced');
const overdue = outstanding.filter((c) => c.dueDate && c.dueDate.slice(0, 10) < today);

// Retention: renewals that expired in the last 12 months and were decided
const yearAgo = addDays(today, -365);
const decided = renewals.filter((r) => r.expiryDate && r.expiryDate >= yearAgo && (r.status === 'Bound' || r.status === 'Lost'));
const bound = decided.filter((r) => r.status === 'Bound').length;
const retention = decided.length ? round2(bound / decided.length) : null;

function measurable(key, label, goalOp, goal, actual, display, goalDisplay) {
  let status = 'info';
  if (goalOp && actual === null) status = 'no_data';
  else if (goalOp === '>=') status = actual >= goal ? 'on_track' : 'off_track';
  else if (goalOp === '<=') status = actual <= goal ? 'on_track' : 'off_track';
  const sym = { '>=': '≥', '<=': '≤' }[goalOp];
  return { key, label, goal: goalOp ? `${sym} ${goalDisplay ?? goal}` : null, actual, display: display ?? String(actual ?? '—'), status };
}
const measurables = [
  measurable('new_policies', 'New policies bound', '>=', G.newPolicies, newBusiness.length),
  measurable('new_premium', 'New gross premium', null, null, sumBy(newBusiness, 'premium'), money(sumBy(newBusiness, 'premium'))),
  measurable('new_commission', 'New commission booked', null, null, sumBy(newCommissions, 'amount'), money(sumBy(newCommissions, 'amount'))),
  measurable('renewals_due_60', `Renewals due ≤ ${B.renewalWindowDays} days`, null, null, renewalWindow.length),
  measurable('urgent_renewals_not_started', `Renewals ≤ ${B.renewalUrgentDays} days not started`, '<=', G.renewalsNotStartedUrgent, urgentNotStarted.length),
  measurable('overdue_commissions', 'Overdue commission receivables', '<=', G.overdueCommissions, overdue.length),
  measurable('renewal_retention', 'Renewal retention (12 months)', '>=', G.retentionRate, retention,
    retention === null ? 'no data' : `${Math.round(retention * 100)}%`, `${Math.round(G.retentionRate * 100)}%`),
];

const issues = [];
for (const m of measurables) if (m.status === 'off_track') issues.push(`Off track: ${m.label} — actual ${m.display}, goal ${m.goal}`);
for (const p of urgentNotStarted) issues.push(`Renewal not started: ${p.name} expires ${p.endDate} (${p.daysToExpiry} days)`);
for (const c of overdue) issues.push(`Commission overdue: ${c.name} — ${c.currency} ${c.amount.toLocaleString('en-US')} due ${c.dueDate}`);

const title = periodDays === 7 ? 'EOS Weekly Scorecard' : `EOS Scorecard (${periodDays} days)`;
const report = {
  report: title,
  generatedAt: new Date().toISOString(),
  period: { from, to: today, days: periodDays, timezone: B.timezone },
  measurables,
  newBusiness: {
    count: newBusiness.length,
    premiumByCurrency: sumBy(newBusiness, 'premium'),
    commissionByCurrency: sumBy(newCommissions, 'amount'),
    policies: newBusiness.map((p) => ({ name: p.name, policyNumber: p.policyNumber, lineOfBusiness: p.lineOfBusiness, premium: p.premium, currency: p.currency, wonDate: p.wonDate })),
  },
  renewals: {
    dueWithinWindow: renewalWindow.length,
    urgentNotStarted: urgentNotStarted.length,
    retentionRate: retention,
    upcoming: renewalWindow.map((p) => ({ name: p.name, endDate: p.endDate, daysToExpiry: p.daysToExpiry, renewalStatus: p.renewalStatus || 'Not Started', premium: p.premium, currency: p.currency })),
  },
  commissions: {
    outstandingByCurrency: sumBy(outstanding, 'amount'),
    overdueCount: overdue.length,
    overdueByCurrency: sumBy(overdue, 'amount'),
  },
  issues,
};

// ---- Markdown ----
const icon = { on_track: '✅', off_track: '❌', no_data: '⚪', info: 'ℹ️' };
const cell = (s) => String(s ?? '—').replace(/\|/g, '/');
const md = [];
md.push(`# ${title} — ${from} to ${today}`);
md.push('');
md.push('## Scorecard');
md.push('');
md.push('| Measurable | Goal | Actual | Status |');
md.push('|---|---|---|---|');
for (const m of measurables) md.push(`| ${cell(m.label)} | ${cell(m.goal)} | ${cell(m.display)} | ${icon[m.status]} ${m.status.replace('_', ' ')} |`);
md.push('');
md.push(`## New business (${newBusiness.length})`);
md.push('');
if (newBusiness.length) for (const p of newBusiness) md.push(`- ${p.name}${p.policyNumber ? ` (${p.policyNumber})` : ''} — ${p.currency} ${p.premium.toLocaleString('en-US')} — won ${p.wonDate}`);
else md.push('- None this period');
md.push('');
md.push(`## Renewals due in the next ${B.renewalWindowDays} days (${renewalWindow.length})`);
md.push('');
if (renewalWindow.length) for (const p of renewalWindow) md.push(`- ${p.name} — expires ${p.endDate} (${p.daysToExpiry} days) — ${p.renewalStatus || 'Not Started'}`);
else md.push('- None');
md.push('');
md.push('## Commissions');
md.push('');
md.push(`- Outstanding: ${money(report.commissions.outstandingByCurrency)}`);
md.push(`- Overdue: ${overdue.length} (${money(report.commissions.overdueByCurrency)})`);
md.push('');
md.push(`## Issues (IDS) (${issues.length})`);
md.push('');
if (issues.length) for (const s of issues) md.push(`- ${s}`);
else md.push('- No issues');
const markdown = md.join('\n') + '\n';

// ---- Notion blocks (scheduled run) ----
function rt(s) { return [{ type: 'text', text: { content: String(s).slice(0, 2000) } }]; }
function toBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (line.startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith('|')) {
        if (!/^\|[-|\s]+\|$/.test(lines[i])) rows.push(lines[i].slice(1, -1).split('|').map((c) => c.trim()));
        i++;
      }
      i--;
      const width = rows[0].length;
      blocks.push({ object: 'block', type: 'table', table: {
        table_width: width, has_column_header: true, has_row_header: false,
        children: rows.map((r) => ({ object: 'block', type: 'table_row', table_row: { cells: r.slice(0, width).map((c) => rt(c)) } })),
      } });
    } else if (line.startsWith('### ')) blocks.push({ object: 'block', type: 'heading_3', heading_3: { rich_text: rt(line.slice(4)) } });
    else if (line.startsWith('## ')) blocks.push({ object: 'block', type: 'heading_2', heading_2: { rich_text: rt(line.slice(3)) } });
    else if (line.startsWith('# ')) blocks.push({ object: 'block', type: 'heading_1', heading_1: { rich_text: rt(line.slice(2)) } });
    else if (line.startsWith('- ')) blocks.push({ object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: rt(line.slice(2)) } });
    else blocks.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: rt(line) } });
  }
  if (blocks.length > 100) {
    blocks.length = 99;
    blocks.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: rt('… truncated — request the full report as JSON or Markdown from the webhook.') } });
  }
  return blocks;
}

let notionPage = null;
if (!fromWebhook) {
  if (!cfg.notion.reportsParentPageId) throw new Error('reportsParentPageId is not configured (NOTION_REPORTS_PAGE_ID or NOTION_PARENT_PAGE_ID)');
  const blocks = toBlocks(markdown);
  notionPage = {
    parent: { page_id: cfg.notion.reportsParentPageId },
    icon: { type: 'emoji', emoji: '📊' },
    properties: { title: { title: rt(blocks.length && blocks[0].type === 'heading_1' ? markdown.split('\n')[0].slice(2) : 'EOS Weekly Scorecard') } },
    children: blocks.filter((b, idx) => !(idx === 0 && b.type === 'heading_1')),
  };
}

return [{ json: {
  fromWebhook,
  format,
  report,
  markdown,
  notionPage,
  contentType: format === 'markdown' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8',
  responseBody: format === 'markdown' ? markdown : JSON.stringify(report, null, 2),
} }];
