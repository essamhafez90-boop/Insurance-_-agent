// One item per policy needing a renewal. The Renewal Key (policy page id + expiry date)
// makes the run idempotent: the same policy term can only ever get one renewal record.
const cfg = getConfig();
const today = cfg.today;
const windowDays = cfg.business.renewalWindowDays;
const seen = new Set();
const out = [];
for (const page of notionResults($input.all())) {
  const endDate = readProp(page, 'End Date');
  if (!endDate) continue;
  const days = daysBetween(today, endDate);
  const status = readProp(page, 'Status');
  const renewalStatus = readProp(page, 'Renewal Status');
  // Re-check the filter locally (defence in depth against a mis-edited Notion query).
  if (status !== 'Active' || days < 0 || days > windowDays) continue;
  if (renewalStatus && renewalStatus !== 'Not Started') continue;
  const key = `${page.id}:${endDate.slice(0, 10)}`;
  if (seen.has(key)) continue;
  seen.add(key);
  out.push({ json: {
    key,
    policyId: page.id,
    policyName: readProp(page, 'Policy Name') || 'Policy',
    policyNumber: readProp(page, 'Policy Number'),
    clientIds: readProp(page, 'Client') || [],
    lineOfBusiness: readProp(page, 'Line of Business'),
    endDate: endDate.slice(0, 10),
    daysToExpiry: days,
    premium: readProp(page, 'Gross Premium'),
    currency: readProp(page, 'Currency') || cfg.business.defaultCurrency,
    pipedriveOrgId: readProp(page, 'Pipedrive Org ID'),
    findBody: { filter: { property: 'Renewal Key', rich_text: { equals: key } }, page_size: 1 },
  } });
}
return out;
