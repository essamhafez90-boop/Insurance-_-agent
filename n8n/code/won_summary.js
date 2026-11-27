const d = $('Normalize Deal').first().json;
const created = {
  client: !$('Resolve Client').first().json.exists,
  policy: !$('Resolve Policy').first().json.exists,
  commission: !$('Resolve Commission').first().json.exists,
};
return [{ json: {
  dealId: d.dealId,
  clientId: $('Client Ref').first().json.clientId,
  policyId: $('Policy Ref').first().json.policyId,
  commissionId: $input.first().json.id,
  created,
  commissionAmount: d.commission.amount,
  currency: d.policy.currency,
  warnings: d.warnings,
} }];
