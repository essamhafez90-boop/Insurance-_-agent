// Turn the Pipedrive deal (+ deal field definitions) into clean policy/client/commission data.
const cfg = getConfig();
const deal = $('Get Deal').first().json.data;
if (!deal) throw new Error('Pipedrive returned no deal data');
const fieldDefs = ($('Get Deal Fields').first().json.data) || [];

function fieldValue(nameOrKey) {
  if (!nameOrKey) return null;
  const want = String(nameOrKey).trim().toLowerCase();
  const def = fieldDefs.find((f) => f.key === nameOrKey) ||
    fieldDefs.find((f) => String(f.name || '').trim().toLowerCase() === want);
  const key = def ? def.key : nameOrKey;
  let raw = deal[key];
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in raw) raw = raw.value; // API v2 shape
  if (raw === undefined || raw === null || raw === '') return null;
  if (def && Array.isArray(def.options) && def.options.length) {           // enum / set: ids -> labels
    const labels = String(raw).split(',').map((id) => {
      const opt = def.options.find((o) => String(o.id) === id.trim());
      return opt ? opt.label : id.trim();
    });
    return labels.join(', ');
  }
  return raw;
}
function refId(v) { return v && typeof v === 'object' ? (v.value ?? v.id ?? null) : (v ?? null); }
function refName(v, fallback) { return (v && typeof v === 'object' && v.name) || fallback || null; }
function primary(list) {
  if (!Array.isArray(list)) return typeof list === 'string' ? list : null;
  const p = list.find((x) => x.primary) || list[0];
  return p ? (p.value || null) : null;
}

const F = cfg.pipedrive.fields;
const B = cfg.business;
const today = cfg.today;
const orgId = toNumber(refId(deal.org_id));
const personId = toNumber(refId(deal.person_id));
const orgName = refName(deal.org_id, deal.org_name);
const personName = refName(deal.person_id, deal.person_name);
const clientName = (orgName || personName || `Pipedrive deal ${deal.id} client`).trim();

const wonDate = toIsoDate(deal.won_time) || today;
const startDate = toIsoDate(fieldValue(F.startDate)) || wonDate;
const endDate = toIsoDate(fieldValue(F.endDate)) || addDays(addYears(startDate, 1), -1);
const lineOfBusiness = normalizeLob(fieldValue(F.lineOfBusiness));
const premium = toNumber(deal.value) || 0;
const currency = (deal.currency || B.defaultCurrency).toUpperCase();
const rateFromDeal = toRate(fieldValue(F.commissionRate));
const commissionRate = rateFromDeal ?? B.defaultCommissionRate;
const commissionAmount = round2(premium * commissionRate);
const policyNumber = fieldValue(F.policyNumber) ? String(fieldValue(F.policyNumber)).trim() : null;

const warnings = [];
if (!premium) warnings.push('Deal value is 0 — premium and commission recorded as 0');
if (rateFromDeal === null) warnings.push(`No commission rate on deal — default ${commissionRate * 100}% used`);
if (!policyNumber) warnings.push('No policy number on deal yet');
if (endDate <= startDate) warnings.push('Policy end date is not after start date');

const normalized = {
  dealId: Number(deal.id),
  dealTitle: deal.title || null,
  client: {
    name: clientName,
    pipedriveOrgId: orgId,
    pipedrivePersonId: personId,
    contactName: personName,
    email: primary(deal.person_id && deal.person_id.email),
    phone: primary(deal.person_id && deal.person_id.phone),
  },
  policy: {
    name: `${clientName} – ${lineOfBusiness} – ${startDate.slice(0, 4)}`,
    policyNumber,
    lineOfBusiness,
    insurer: fieldValue(F.insurer) ? String(fieldValue(F.insurer)) : null,
    currency,
    premium,
    sumInsured: toNumber(fieldValue(F.sumInsured)),
    commissionRate,
    startDate,
    endDate,
    wonDate,
  },
  commission: {
    name: `Commission – ${clientName} – ${lineOfBusiness} – ${startDate.slice(0, 4)}`,
    amount: commissionAmount,
    dueDate: addDays(startDate, B.commissionDueDays),
  },
  warnings,
};

// Match an existing client by Pipedrive organization id, or by exact name when there is no org.
normalized.clientQuery = orgId
  ? { filter: { property: 'Pipedrive Org ID', number: { equals: orgId } }, page_size: 1 }
  : { filter: { property: 'Name', title: { equals: clientName } }, page_size: 1 };

return [{ json: normalized }];
