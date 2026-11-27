// Single point where both branches (existing / newly created client) meet.
const id = $input.first().json.id;
if (!id) throw new Error('Client id missing after create/find');
return [{ json: { clientId: id } }];
