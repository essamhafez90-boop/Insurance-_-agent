// ---- shared helpers (prepended to every Code node by n8n/build_workflows.py) ----
const LINES_OF_BUSINESS = [
  'Property All Risks', 'Business Interruption', 'Engineering', 'Liability',
  'Product Liability', 'Environmental Liability', 'Cyber', 'D&O',
  'Professional Indemnity', 'Marine', 'Political Violence', 'Event Cancellation',
  'Trade Credit', 'Other',
];
const LOB_ALIASES = {
  'par': 'Property All Risks', 'property': 'Property All Risks', 'fire': 'Property All Risks',
  'bi': 'Business Interruption', 'loss of profits': 'Business Interruption',
  'car': 'Engineering', 'ear': 'Engineering', 'machinery breakdown': 'Engineering',
  'contractors all risks': 'Engineering', 'erection all risks': 'Engineering',
  'gl': 'Liability', 'public liability': 'Liability', 'third party liability': 'Liability',
  'general liability': 'Liability', 'tpl': 'Liability',
  'cyber & ransomware': 'Cyber', 'cyber and ransomware': 'Cyber', 'ransomware': 'Cyber',
  'do': 'D&O', 'd and o': 'D&O', 'directors and officers': 'D&O', 'directors & officers': 'D&O',
  'pi': 'Professional Indemnity', 'e&o': 'Professional Indemnity', 'errors and omissions': 'Professional Indemnity',
  'cargo': 'Marine', 'marine cargo': 'Marine', 'marine hull': 'Marine',
  'pv': 'Political Violence', 'terrorism': 'Political Violence', 'srcc': 'Political Violence',
  'credit': 'Trade Credit', 'product': 'Product Liability', 'products liability': 'Product Liability',
  'environmental': 'Environmental Liability', 'pollution': 'Environmental Liability',
};

function normalizeLob(value) {
  if (value === null || value === undefined) return 'Other';
  const raw = String(value).trim();
  if (!raw) return 'Other';
  const lower = raw.toLowerCase();
  const exact = LINES_OF_BUSINESS.find((l) => l.toLowerCase() === lower);
  if (exact) return exact;
  if (LOB_ALIASES[lower]) return LOB_ALIASES[lower];
  const partial = LINES_OF_BUSINESS.find((l) => l !== 'Other' && lower.includes(l.toLowerCase()));
  return partial || 'Other';
}

// Dates are plain 'YYYY-MM-DD' strings handled in UTC to avoid DST drift.
function todayIn(timeZone, override) {
  if (override) return String(override).slice(0, 10);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone || 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  return parts; // en-CA formats as YYYY-MM-DD
}
function isIsoDate(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s) && !isNaN(Date.parse(s.slice(0, 10))); }
function toIsoDate(value) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value).trim();
  if (isIsoDate(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/); // DD/MM/YYYY (Egyptian convention)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}
function addDays(iso, n) {
  const d = new Date(iso.slice(0, 10) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function addYears(iso, n) {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  const out = new Date(Date.UTC(y + n, m - 1, d));
  if (out.getUTCMonth() !== m - 1) out.setUTCDate(0); // 29 Feb -> 28 Feb
  return out.toISOString().slice(0, 10);
}
function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(toIso.slice(0, 10) + 'T00:00:00Z') - Date.parse(fromIso.slice(0, 10) + 'T00:00:00Z')) / 86400000);
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const n = Number(String(value).replace(/[,\s%]/g, ''));
  return Number.isFinite(n) ? n : null;
}
function round2(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }
// Accepts 12.5, "12.5%", 0.125 -> returns a fraction (0.125) as Notion "percent" expects.
// Values >= 1 are read as percentages (a 100% brokerage rate is never realistic; "1" means 1%).
function toRate(value) {
  const n = toNumber(value);
  if (n === null || n <= 0) return null;
  return n >= 1 ? Math.round(n * 10000) / 1000000 : n;
}

// ---- Notion property builders ----
const N = {
  title: (s) => ({ title: [{ type: 'text', text: { content: String(s ?? '').slice(0, 2000) } }] }),
  text: (s) => ({ rich_text: s ? [{ type: 'text', text: { content: String(s).slice(0, 2000) } }] : [] }),
  number: (n) => ({ number: n === null || n === undefined || Number.isNaN(n) ? null : n }),
  date: (d) => ({ date: d ? { start: d } : null }),
  select: (s) => ({ select: s ? { name: String(s).replace(/,/g, ' ').slice(0, 100) } : null }),
  email: (s) => ({ email: s || null }),
  phone: (s) => ({ phone_number: s || null }),
  relation: (ids) => ({ relation: (ids || []).filter(Boolean).map((id) => ({ id })) }),
};

// ---- Notion property readers (for query results) ----
function readProp(page, name) {
  const p = page && page.properties && page.properties[name];
  if (!p) return null;
  switch (p.type) {
    case 'title': case 'rich_text':
      return (p[p.type] || []).map((t) => t.plain_text ?? (t.text && t.text.content) ?? '').join('') || null;
    case 'number': return p.number;
    case 'select': return p.select ? p.select.name : null;
    case 'date': return p.date ? p.date.start : null;
    case 'relation': return (p.relation || []).map((r) => r.id);
    case 'email': return p.email;
    case 'phone_number': return p.phone_number;
    case 'checkbox': return p.checkbox;
    default: return null;
  }
}

// Flatten one or many Notion query responses (HTTP node with pagination emits one item per page).
function notionResults(items) {
  const out = [];
  for (const it of items || []) {
    const j = it && it.json ? it.json : it;
    if (j && Array.isArray(j.results)) out.push(...j.results);
    else if (j && j.body && Array.isArray(j.body.results)) out.push(...j.body.results);
  }
  return out;
}

function getConfig() {
  return $('Config').first().json.config;
}
// ---- end shared helpers ----
