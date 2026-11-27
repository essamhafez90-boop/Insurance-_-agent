const rows = $('Prepare Updates').all().map((i) => i.json);
return [{ json: {
  renewalsCreated: rows.length,
  renewals: rows.map((r) => ({ key: r.key, renewalPageId: r.renewalPageId, pipedriveDealId: r.pipedriveDealId })),
} }];
