// Idempotency: one commission record per Pipedrive deal.
const cfg = getConfig();
const d = $('Normalize Deal').first().json;
const clientId = $('Client Ref').first().json.clientId;
const policyId = $('Policy Ref').first().json.policyId;
const found = notionResults($input.all());
if (found.length) return [{ json: { exists: true, id: found[0].id } }];
return [{ json: { exists: false, createBody: {
  parent: { database_id: cfg.notion.commissionsDb },
  properties: {
    'Name': N.title(d.commission.name),
    'Pipedrive Deal ID': N.number(d.dealId),
    'Policy': N.relation([policyId]),
    'Client': N.relation([clientId]),
    'Currency': N.select(d.policy.currency),
    'Gross Premium': N.number(d.policy.premium),
    'Commission Rate': N.number(d.policy.commissionRate),
    'Amount': N.number(d.commission.amount),
    'Due Date': N.date(d.commission.dueDate),
    'Status': N.select('Expected'),
  },
} } }];
