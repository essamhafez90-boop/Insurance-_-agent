// Config: the only node holding environment-specific values.
// The double-underscore placeholders are filled by scripts/render_workflows.py from notion/notion_ids.json and .env.
const CONFIG = {
  notion: {
    version: '2022-06-28',
    clientsDb: '__NOTION_DB_CLIENTS__',
    policiesDb: '__NOTION_DB_POLICIES__',
    commissionsDb: '__NOTION_DB_COMMISSIONS__',
    renewalsDb: '__NOTION_DB_RENEWALS__',
    reportsParentPageId: '__NOTION_REPORTS_PAGE_ID__',
  },
  pipedrive: {
    // Deal custom fields, by field NAME as shown in Pipedrive or by the 40-char field key.
    fields: {
      policyNumber: '__PD_FIELD_POLICY_NUMBER__',
      lineOfBusiness: '__PD_FIELD_LINE_OF_BUSINESS__',
      insurer: '__PD_FIELD_INSURER__',
      startDate: '__PD_FIELD_START_DATE__',
      endDate: '__PD_FIELD_END_DATE__',
      sumInsured: '__PD_FIELD_SUM_INSURED__',
      commissionRate: '__PD_FIELD_COMMISSION_RATE__',
    },
    renewalPipelineId: '__PIPEDRIVE_RENEWAL_PIPELINE_ID__',
    renewalStageId: '__PIPEDRIVE_RENEWAL_STAGE_ID__',
  },
  business: {
    timezone: 'Africa/Cairo',
    defaultCurrency: 'EGP',
    defaultCommissionRate: Number('__DEFAULT_COMMISSION_RATE__'),
    commissionDueDays: 45,
    renewalWindowDays: 60,
    renewalUrgentDays: 30,
  },
  eos: {
    periodDays: 7,
    goals: { newPolicies: 2, renewalsNotStartedUrgent: 0, overdueCommissions: 0, retentionRate: 0.85 },
  },
  // Leave null in production. Tests set a fixed date here.
  today: null,
};

// Fail loudly if the workflow was imported without running render_workflows.py.
const unrendered = [
  CONFIG.notion.clientsDb, CONFIG.notion.policiesDb, CONFIG.notion.commissionsDb, CONFIG.notion.renewalsDb,
].filter((v) => !v || v.startsWith('__'));
if (unrendered.length) {
  throw new Error('Notion database IDs are not set. Run: python3 scripts/render_workflows.py and import n8n/dist/n8n_workflows.rendered.json');
}
const DEFAULT_FIELD_NAMES = {
  policyNumber: 'Policy Number', lineOfBusiness: 'Line of Business', insurer: 'Insurer',
  startDate: 'Policy Start Date', endDate: 'Policy End Date', sumInsured: 'Sum Insured',
  commissionRate: 'Commission Rate',
};
for (const [k, v] of Object.entries(CONFIG.pipedrive.fields)) {
  if (!v || v.startsWith('__')) CONFIG.pipedrive.fields[k] = DEFAULT_FIELD_NAMES[k];
}
for (const k of ['renewalPipelineId', 'renewalStageId']) {
  const v = CONFIG.pipedrive[k];
  CONFIG.pipedrive[k] = v && !String(v).startsWith('__') && Number(v) ? Number(v) : null;
}
if (!CONFIG.notion.reportsParentPageId || CONFIG.notion.reportsParentPageId.startsWith('__')) {
  CONFIG.notion.reportsParentPageId = null;
}
if (!Number.isFinite(CONFIG.business.defaultCommissionRate) || CONFIG.business.defaultCommissionRate <= 0) {
  CONFIG.business.defaultCommissionRate = 0.1;
}
CONFIG.today = todayIn(CONFIG.business.timezone, CONFIG.today);

return $input.all().map((item) => ({ json: { ...item.json, config: CONFIG } }));
