// Existing client? -> pass its id. Otherwise prepare the create request.
const cfg = getConfig();
const d = $('Normalize Deal').first().json;
const found = notionResults($input.all());
if (found.length) return [{ json: { exists: true, id: found[0].id } }];
const c = d.client;
return [{ json: { exists: false, createBody: {
  parent: { database_id: cfg.notion.clientsDb },
  properties: {
    'Name': N.title(c.name),
    'Pipedrive Org ID': N.number(c.pipedriveOrgId),
    'Pipedrive Person ID': N.number(c.pipedrivePersonId),
    'Contact Name': N.text(c.contactName),
    'Contact Email': N.email(c.email),
    'Contact Phone': N.phone(c.phone),
    'Status': N.select('Active'),
    'Source': N.select('Pipedrive'),
  },
} } }];
