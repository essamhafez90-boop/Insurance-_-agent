// Active policies expiring within the renewal window whose renewal has not started.
const cfg = getConfig();
const today = cfg.today;
const horizon = addDays(today, cfg.business.renewalWindowDays);
return [{ json: { today, horizon, query: {
  filter: { and: [
    { property: 'Status', select: { equals: 'Active' } },
    { property: 'End Date', date: { on_or_after: today } },
    { property: 'End Date', date: { on_or_before: horizon } },
    { or: [
      { property: 'Renewal Status', select: { equals: 'Not Started' } },
      { property: 'Renewal Status', select: { is_empty: true } },
    ] },
  ] },
  sorts: [{ property: 'End Date', direction: 'ascending' }],
  page_size: 100,
} } }];
