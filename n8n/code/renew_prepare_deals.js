// Pipedrive renewal deal for each newly created Notion renewal record.
const cfg = getConfig();
const created = $input.all();
const filtered = $('Filter New Renewals').all();
return created.map((item, i) => {
  const p = filtered[i].json.plan;
  const deal = {
    title: `Renewal – ${p.policyName}${p.policyNumber ? ' (' + p.policyNumber + ')' : ''} – exp ${p.endDate}`,
    value: p.premium || 0,
    currency: p.currency,
    expected_close_date: p.endDate,
  };
  if (p.pipedriveOrgId) deal.org_id = p.pipedriveOrgId;
  if (cfg.pipedrive.renewalPipelineId) deal.pipeline_id = cfg.pipedrive.renewalPipelineId;
  if (cfg.pipedrive.renewalStageId) deal.stage_id = cfg.pipedrive.renewalStageId;
  return { json: { renewalPageId: item.json.id, policyId: p.policyId, key: p.key, dealBody: deal } };
});
