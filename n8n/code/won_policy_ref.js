const id = $input.first().json.id;
if (!id) throw new Error('Policy id missing after create/find');
return [{ json: { policyId: id } }];
