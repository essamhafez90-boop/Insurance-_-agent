// Keep only policies that do not have a renewal record yet (second duplicate guard).
const cfg = getConfig();
const plans = $('Plan Renewals').all();
const lookups = $input.all();
if (lookups.length !== plans.length) throw new Error(`lookup/plan mismatch: ${lookups.length} vs ${plans.length}`);
const out = [];
lookups.forEach((item, i) => {
  if (notionResults([item]).length) return;            // renewal already exists -> skip
  const p = plans[i].json;
  out.push({ json: { plan: p, createBody: {
    parent: { database_id: cfg.notion.renewalsDb },
    properties: {
      'Name': N.title(`Renewal – ${p.policyName} – exp ${p.endDate}`),
      'Renewal Key': N.text(p.key),
      'Policy': N.relation([p.policyId]),
      'Client': N.relation(p.clientIds),
      'Expiry Date': N.date(p.endDate),
      'Days To Expiry At Creation': N.number(p.daysToExpiry),
      'Expiring Premium': N.number(p.premium),
      'Status': N.select('Open'),
    },
  } } });
});
return out;
