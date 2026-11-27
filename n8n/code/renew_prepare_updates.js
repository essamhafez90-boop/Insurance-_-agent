// Link the Pipedrive deal back to the renewal and mark the policy's renewal as started.
const prepared = $('Prepare Pipedrive Deals').all();
return $input.all().map((item, i) => {
  const dealId = item.json && item.json.data ? item.json.data.id : null;
  const p = prepared[i].json;
  return { json: {
    renewalPageId: p.renewalPageId,
    policyId: p.policyId,
    key: p.key,
    pipedriveDealId: dealId,
    renewalPatch: { properties: { 'Pipedrive Deal ID': N.number(dealId) } },
    policyPatch: { properties: { 'Renewal Status': N.select('In Progress') } },
  } };
});
