// Idempotency: a policy for this Pipedrive deal already exists? -> reuse it, never duplicate.
const cfg = getConfig();
const d = $('Normalize Deal').first().json;
const clientId = $('Client Ref').first().json.clientId;
const found = notionResults($input.all());
if (found.length) return [{ json: { exists: true, id: found[0].id } }];
const p = d.policy;
return [{ json: { exists: false, createBody: {
  parent: { database_id: cfg.notion.policiesDb },
  properties: {
    'Policy Name': N.title(p.name),
    'Policy Number': N.text(p.policyNumber),
    'Pipedrive Deal ID': N.number(d.dealId),
    'Pipedrive Org ID': N.number(d.client.pipedriveOrgId),
    'Client': N.relation([clientId]),
    'Line of Business': N.select(p.lineOfBusiness),
    'Insurer': N.text(p.insurer),
    'Currency': N.select(p.currency),
    'Gross Premium': N.number(p.premium),
    'Sum Insured': N.number(p.sumInsured),
    'Commission Rate': N.number(p.commissionRate),
    'Start Date': N.date(p.startDate),
    'End Date': N.date(p.endDate),
    'Won Date': N.date(p.wonDate),
    'Status': N.select('Active'),
    'Renewal Status': N.select('Not Started'),
  },
} } }];
