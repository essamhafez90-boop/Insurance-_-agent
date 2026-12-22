"use strict";
// Risk Desk web app. All business rules run on the server; this file renders data and calls the API.

// ------------------------------------------------------------------ labels
const STAGE_L = { lead: "عميل محتمل", quote: "تسعير", negotiation: "تفاوض", won: "تم التعاقد", lost: "خسارة" };
const POLICY_STATUS = { Active: "سارية", Expired: "منتهية", Cancelled: "ملغاة", Renewed: "جُدّدت" };
const RENEWAL_STATUS = { NotStarted: "لم يبدأ", InProgress: "جارٍ", Renewed: "تم التجديد", Lost: "لم يُجدَّد" };
const COMM_STATUS = { Expected: "متوقعة", Invoiced: "صدرت فاتورة", Received: "تم التحصيل", WrittenOff: "مُعدمة" };
const CLIENT_STATUS = { Prospect: "عميل محتمل", Active: "عميل حالي", Lapsed: "توقف" };
const ROLE_L = { admin: "مدير", member: "عضو فريق", viewer: "عرض فقط" };
const PAYOUT_STATUS = { Pending: "بانتظار تحصيل عمولتنا", Due: "مستحق للوسيط", Paid: "تم الدفع", Cancelled: "ملغي" };
const BASIS_L = { commission: "من عمولتنا", premium: "من القسط" };
const MEASURE_L = {
  new_policies: "بوالص جديدة تم التعاقد عليها", new_premium: "أقساط جديدة", new_commission: "عمولات جديدة",
  new_net_commission: "صافي العمولات الجديدة بعد نصيب الوسطاء", referral_payouts_due: "مستحقات وسطاء واجبة الدفع",
  open_pipeline: "صفقات مفتوحة في الـ Pipeline", renewals_due: "تجديدات قادمة", urgent_renewals_not_started: "تجديدات عاجلة لم تبدأ",
  overdue_commissions: "عمولات متأخرة التحصيل", renewal_retention: "نسبة الاحتفاظ بالتجديد (12 شهر)",
};
const STATUS_L = { on_track: "في الهدف", off_track: "خارج الهدف", no_data: "لا بيانات", info: "للمتابعة" };
const ACTION_L = {
  "deal.created": "أضاف صفقة", "deal.updated": "عدّل صفقة", "deal.won": "أغلق صفقة كـ «تم التعاقد»", "deal.lost": "سجّل خسارة صفقة",
  "deal.deleted": "حذف صفقة", "client.created": "أضاف عميلًا", "client.updated": "عدّل عميلًا", "client.deleted": "حذف عميلًا",
  "policy.updated": "عدّل بوليصة", "commission.updated": "عدّل عمولة", "renewal.opened": "فُتح ملف تجديد تلقائيًا",
  "settings.updated": "عدّل الإعدادات", "referrer.created": "أضاف وسيطًا", "referrer.updated": "عدّل وسيطًا",
  "referrer.deleted": "حذف وسيطًا", "payout.updated": "عدّل مستحق وسيط", "user.created": "أضاف مستخدمًا", "user.updated": "عدّل مستخدمًا",
};
const COVERAGE_MAP = ["Property All Risks", "Business Interruption", "Liability", "Cyber", "D&O", "Engineering", "Marine",
  "Political Violence", "Trade Credit", "Product Liability", "Environmental Liability", "Professional Indemnity"];

// ------------------------------------------------------------------- state
const S = { data: null, eos: null, eosDays: 7, filters: { mine: false, policy: "", client: "" }, users: null };
const can = (role) => S.data && ({ viewer: 0, member: 1, admin: 2 }[S.data.me.role] >= { viewer: 0, member: 1, admin: 2 }[role]);

// ----------------------------------------------------------------- helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "text") el.textContent = v;
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
function num(v) { if (v === "" || v === null || v === undefined) return null; const n = Number(String(v).replace(/[,\s%]/g, "")); return Number.isFinite(n) ? n : null; }
function moneyText(n, cur) { return `${cur} ${Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}`; }
function money(n, cur) { return h("span", { class: "num", text: moneyText(n, cur) }); }
function moneyMap(map) { const p = Object.entries(map || {}).filter(([, v]) => v).sort(); return p.length ? p.map(([c, v]) => moneyText(v, c)).join(" · ") : "0"; }
function sumBy(rows, f) { const o = {}; for (const r of rows) o[r.currency] = round2((o[r.currency] || 0) + (Number(r[f]) || 0)); return o; }
const pct = (f) => (f === null || f === undefined ? "—" : `${round2(f * 100)}%`);
function daysBetween(a, b) { return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000); }
const byId = (list) => new Map((list || []).map((x) => [x.id, x]));
let IDX = {};
function index() {
  const d = S.data;
  IDX = { clients: byId(d.clients), deals: byId(d.deals), policies: byId(d.policies), commissions: byId(d.commissions), users: byId(d.users),
    referrers: byId(d.referrers), payouts: byId(d.payouts) };
}
const referrerName = (id) => (IDX.referrers.get(id) || {}).name || "—";
const referrerTerms = (r) => `${round2(r.rate * 100)}% ${BASIS_L[r.basis]}`;
function referrerOptions(current) {
  return [["", "— بدون وسيط —"], ...S.data.referrers.filter((r) => r.active || r.id === current).map((r) => [r.id, `${r.name} (${referrerTerms(r)})`])];
}
const clientName = (id) => (IDX.clients.get(id) || {}).name || "—";
const userName = (id) => (IDX.users.get(id) || {}).name || "—";
function policyView(p) {
  const t = S.data.today;
  const days = p.endDate ? daysBetween(t, p.endDate) : null;
  return { ...p, days, effStatus: p.status === "Active" && days !== null && days < 0 ? "Expired" : p.status };
}

let toastTimer;
function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}

// --------------------------------------------------------------------- api
class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
async function api(method, path, body) {
  const res = await fetch("/api" + path, {
    method, credentials: "same-origin",
    headers: { "X-Requested-With": "riskdesk", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get("content-type") || "";
  const payload = ct.includes("json") ? await res.json() : await res.text();
  if (!res.ok) {
    let msg = typeof payload === "object" && payload ? payload.detail : payload;
    if (Array.isArray(msg)) msg = msg.map((e) => `${(e.loc || []).slice(-1)[0]}: ${e.msg}`).join(" · ");
    if (res.status === 401 && path !== "/auth/login") { S.data = null; showLogin(); }
    throw new ApiError(res.status, msg || `HTTP ${res.status}`);
  }
  return payload;
}
async function act(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg); await reload(); return r ?? true; }
  catch (e) { toast(e.status === 403 ? "صلاحيتك لا تسمح بهذا الإجراء." : (e.message || "تعذّر تنفيذ الطلب")); return false; }
}
async function reload() {
  S.data = await api("GET", "/data");
  index();
  try { S.eos = await api("GET", `/reports/eos?format=json&days=${S.eosDays}`); } catch { S.eos = null; }
  render();
}

// ------------------------------------------------------------------ drawer
function openDrawer(title, body) {
  const ov = document.getElementById("overlay");
  ov.replaceChildren(h("div", { class: "drawer", role: "dialog", "aria-modal": "true", "aria-label": title, onclick: (e) => e.stopPropagation() },
    h("div", { class: "drawer-head" }, h("h2", { text: title }), h("button", { class: "btn small", type: "button", onclick: closeDrawer }, "إغلاق")), body));
  ov.hidden = false;
  ov.onclick = closeDrawer;
  const first = ov.querySelector("input:not([type=checkbox]), select, textarea");
  if (first) first.focus();
}
function closeDrawer() { const ov = document.getElementById("overlay"); ov.hidden = true; ov.replaceChildren(); }
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });
function field(label, input, hint) { return h("label", {}, label, input, hint ? h("span", { class: "hint", text: hint }) : null); }
function select(id, options, value) {
  const s = h("select", { id, name: id }, options.map(([v, l]) => h("option", { value: v, text: l })));
  s.value = value ?? "";
  return s;
}
function confirmBox(text, label, action) {
  return h("div", { class: "panel" }, h("p", { class: "m0", text }),
    h("div", { class: "f-actions" }, h("button", { class: "btn danger", type: "button", onclick: action }, label),
      h("button", { class: "btn", type: "button", onclick: closeDrawer }, "إلغاء")));
}
const ro = () => !can("member");

// ------------------------------------------------------------------- forms
function dealForm(dealId) {
  const st = S.data.settings, opt = S.data.options;
  const d = dealId ? IDX.deals.get(dealId) : { stage: "lead", currency: "EGP", lob: "Property All Risks", kind: "new" };
  const f = h("form", { class: "f", id: "dealForm" },
    d.kind === "renewal" ? h("span", { class: "tag renew", text: "صفقة تجديد — عند «تم التعاقد» تُسجَّل البوليصة الجديدة وتُعلَّم القديمة كمجدَّدة" }) : null,
    field("اسم الصفقة", h("input", { id: "d_title", required: true, value: d.title || "", placeholder: "مثال: مصنع الدلتا – Property 2027" })),
    h("div", { class: "f-row" },
      field("العميل", select("d_client", [["", "— عميل جديد —"], ...S.data.clients.map((c) => [c.id, c.name])], d.clientId)),
      field("اسم العميل الجديد", h("input", { id: "d_newClient", value: d.newClientName || "" }), "فقط لو اخترت «عميل جديد»")),
    h("div", { class: "f-row" },
      field("الفرع", select("d_lob", opt.lobs.map((l) => [l, l]), d.lob)),
      field("شركة التأمين", h("input", { id: "d_insurer", value: d.insurer || "" }))),
    h("div", { class: "f-row" },
      field("القسط", h("input", { id: "d_premium", inputmode: "decimal", class: "ltr", value: d.premium ?? "" })),
      field("العملة", select("d_currency", opt.currencies.map((c) => [c, c]), d.currency)),
      field("نسبة العمولة %", h("input", { id: "d_rate", inputmode: "decimal", class: "ltr", value: d.commissionRate != null ? round2(d.commissionRate * 100) : "",
        placeholder: String(round2(st.default_commission_rate * 100)) }))),
    h("div", { class: "f-row" },
      field("مبلغ التأمين", h("input", { id: "d_sum", inputmode: "decimal", class: "ltr", value: d.sumInsured ?? "" })),
      field("رقم البوليصة", h("input", { id: "d_polno", class: "ltr", value: d.policyNumber || "" }))),
    h("div", { class: "f-row" },
      field("بداية التغطية", h("input", { id: "d_start", type: "date", value: d.startDate || "" })),
      field("نهاية التغطية", h("input", { id: "d_end", type: "date", value: d.endDate || "" }), "لو فاضية: سنة كاملة من البداية")),
    h("div", { class: "f-row" },
      field("المرحلة", select("d_stage", opt.stages.map((s) => [s, STAGE_L[s]]), d.stage)),
      field("المسؤول", select("d_owner", S.data.users.filter((u) => u.active).map((u) => [u.id, u.name]), d.ownerId ?? S.data.me.id))),
    h("div", { class: "f-row" },
      field("الوسيط اللي جاب العميل", select("d_ref", referrerOptions(d.referrerId), d.referrerId ?? (d.clientId ? (IDX.clients.get(d.clientId) || {}).referrerId : ""))),
      field("نسبة الوسيط % (اختياري)", h("input", { id: "d_refrate", inputmode: "decimal", class: "ltr", value: d.referralRate != null ? round2(d.referralRate * 100) : "" }),
        "فاضية = نسبة الوسيط المتفق عليها")),
    field("ملاحظات (التعرضات، شروط، استثناءات، سيناريوهات خسارة)", h("textarea", { id: "d_notes", value: d.notes || "" })),
    h("p", { class: "err", id: "d_err", hidden: true }),
    h("div", { class: "f-actions" },
      h("button", { class: "btn primary", type: "submit", disabled: ro() }, dealId ? "حفظ" : "إضافة الصفقة"),
      dealId && can("member") ? h("button", { class: "btn danger", type: "button", onclick: () => deleteDeal(dealId) }, "حذف الصفقة") : null));
  f.querySelector("#d_client").addEventListener("change", (e) => {
    const c = IDX.clients.get(Number(e.target.value));
    const ref = f.querySelector("#d_ref");
    if (c && c.referrerId && !ref.value) ref.value = String(c.referrerId);
  });
  f.querySelector("#d_ref").addEventListener("change", (e) => {
    const r = IDX.referrers.get(Number(e.target.value));
    f.querySelector("#d_refrate").placeholder = r ? String(round2(r.rate * 100)) : "";
  });
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = (id) => f.querySelector("#" + id).value.trim();
    const body = {
      referrerId: v("d_ref") ? Number(v("d_ref")) : null, referralRate: num(v("d_refrate")),
      title: v("d_title"), clientId: v("d_client") ? Number(v("d_client")) : null, newClientName: v("d_client") ? null : (v("d_newClient") || null),
      lob: v("d_lob"), insurer: v("d_insurer"), premium: num(v("d_premium")) ?? 0, currency: v("d_currency"),
      commissionRate: num(v("d_rate")), sumInsured: num(v("d_sum")), policyNumber: v("d_polno"),
      startDate: v("d_start") || null, endDate: v("d_end") || null, stage: v("d_stage"), notes: v("d_notes"), ownerId: Number(v("d_owner")) || null,
    };
    const err = f.querySelector("#d_err");
    if (!body.clientId && !body.newClientName) { err.textContent = "اختر عميلًا أو اكتب اسم العميل الجديد."; err.hidden = false; return; }
    try {
      const r = await api(dealId ? "PUT" : "POST", dealId ? `/deals/${dealId}` : "/deals", body);
      closeDrawer();
      const c = r.created;
      toast(c ? `تم التعاقد ✔ ${c.client ? "عميل جديد · " : ""}${c.policy ? "بوليصة · " : ""}${c.commission ? "عمولة متوقعة" : "السجلات موجودة بالفعل"}${c.referral ? " · مستحق للوسيط" : ""}` : "تم الحفظ.");
      await reload();
    } catch (ex) { err.textContent = ex.message; err.hidden = false; }
  });
  return f;
}
function deleteDeal(id) {
  const d = IDX.deals.get(id);
  openDrawer("حذف صفقة", confirmBox(`حذف «${d.title}»؟ البوالص والعمولات المسجّلة لا تُحذف.`, "حذف نهائي", async () => {
    if (await act(() => api("DELETE", `/deals/${id}`), "تم حذف الصفقة.")) closeDrawer();
  }));
}

function clientForm(clientId) {
  const c = clientId ? IDX.clients.get(clientId) : { status: "Prospect" };
  const f = h("form", { class: "f" },
    field("اسم الشركة / العميل", h("input", { id: "c_name", required: true, value: c.name || "" })),
    field("النشاط (Business model / occupancy)", h("input", { id: "c_industry", value: c.industry || "" })),
    h("div", { class: "f-row" },
      field("مسؤول التواصل", h("input", { id: "c_contact", value: c.contactName || "" })),
      field("الحالة", select("c_status", Object.entries(CLIENT_STATUS), c.status))),
    h("div", { class: "f-row" },
      field("البريد", h("input", { id: "c_email", type: "email", class: "ltr", value: c.email || "" })),
      field("الهاتف", h("input", { id: "c_phone", class: "ltr", value: c.phone || "" }))),
    field("الوسيط اللي جاب العميل", select("c_ref", referrerOptions(c.referrerId), c.referrerId), "صفقات العميل الجديدة تنسب للوسيط ده تلقائيًا"),
    field("ملاحظات المخاطر (أصول، إيرادات، عقود، سيناريوهات خسارة كبرى)", h("textarea", { id: "c_notes", value: c.riskNotes || "" })),
    h("p", { class: "err", id: "c_err", hidden: true }),
    h("div", { class: "f-actions" }, h("button", { class: "btn primary", type: "submit", disabled: ro() }, clientId ? "حفظ" : "إضافة العميل"),
      clientId && can("admin") ? h("button", { class: "btn danger", type: "button", onclick: () => deleteClient(clientId) }, "حذف العميل") : null));
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = (id) => f.querySelector("#" + id).value.trim();
    const body = { name: v("c_name"), industry: v("c_industry"), contactName: v("c_contact"), status: v("c_status"), email: v("c_email"), phone: v("c_phone"), riskNotes: v("c_notes"),
      referrerId: v("c_ref") ? Number(v("c_ref")) : null };
    try { await api(clientId ? "PUT" : "POST", clientId ? `/clients/${clientId}` : "/clients", body); closeDrawer(); toast("تم الحفظ."); await reload(); }
    catch (ex) { const err = f.querySelector("#c_err"); err.textContent = ex.status === 409 ? "يوجد عميل بنفس الاسم." : ex.message; err.hidden = false; }
  });
  return f;
}
function deleteClient(id) {
  openDrawer("حذف عميل", confirmBox(`حذف «${clientName(id)}»؟ لا يمكن حذف عميل لديه بوالص.`, "حذف نهائي", async () => {
    if (await act(() => api("DELETE", `/clients/${id}`), "تم حذف العميل.")) closeDrawer();
  }));
}
function showClient(id) {
  const c = IDX.clients.get(id);
  const pols = S.data.policies.filter((p) => p.clientId === id).map(policyView);
  const active = pols.filter((p) => p.effStatus === "Active");
  const have = new Set(active.map((p) => p.lob));
  openDrawer(c.name, h("div", { class: "stack" },
    h("dl", { class: "kv" },
      h("dt", {}, "النشاط"), h("dd", { text: c.industry || "—" }),
      h("dt", {}, "التواصل"), h("dd", { text: [c.contactName, c.email, c.phone].filter(Boolean).join(" · ") || "—" }),
      h("dt", {}, "عن طريق الوسيط"), h("dd", { text: c.referrerId ? referrerName(c.referrerId) : "مباشر" }),
      h("dt", {}, "بوالص سارية"), h("dd", { text: String(active.length) }),
      h("dt", {}, "أقساط سارية"), h("dd", { text: moneyMap(sumBy(active, "premium")) })),
    c.riskNotes ? h("div", { class: "panel" }, h("h3", { text: "ملاحظات المخاطر" }), h("p", { class: "pre", text: c.riskNotes })) : null,
    h("div", { class: "panel" }, h("h3", { text: "خريطة التغطية" }),
      h("p", { class: "muted small m0", text: "الأخضر مغطّى ببوليصة سارية. الباقي فرص أو ثغرات تستحق النقاش مع العميل." }),
      h("div", { class: "chips" }, COVERAGE_MAP.map((l) => h("span", { class: "chip" + (have.has(l) ? " have" : ""), text: l })))),
    h("div", { class: "panel" }, h("h3", { text: "البوالص" }),
      pols.length ? pols.map((p) => h("button", { class: "card", type: "button", onclick: () => showPolicy(p.id) },
        h("span", { class: "t", text: p.name }),
        h("span", { class: "meta" }, h("span", { text: `${POLICY_STATUS[p.effStatus] || p.effStatus} · ينتهي ${p.endDate}` }), money(p.premium, p.currency))))
        : h("p", { class: "muted m0", text: "لا توجد بوالص بعد." })),
    h("div", { class: "f-actions" }, h("button", { class: "btn", type: "button", disabled: ro(), onclick: () => openDrawer("تعديل العميل", clientForm(id)) }, "تعديل بيانات العميل"))));
}
function showPolicy(id) {
  const p = policyView(IDX.policies.get(id));
  const comm = S.data.commissions.find((c) => c.policyId === id);
  const f = h("form", { class: "f" },
    h("div", { class: "f-row" },
      field("رقم البوليصة", h("input", { id: "p_no", class: "ltr", value: p.policyNumber || "" })),
      field("شركة التأمين", h("input", { id: "p_ins", value: p.insurer || "" }))),
    h("div", { class: "f-row" },
      field("الحالة", select("p_status", Object.entries(POLICY_STATUS), p.status)),
      field("حالة التجديد", select("p_rstatus", Object.entries(RENEWAL_STATUS), p.renewalStatus))),
    h("div", { class: "f-row" },
      field("بداية التغطية", h("input", { id: "p_start", type: "date", value: p.startDate })),
      field("نهاية التغطية", h("input", { id: "p_end", type: "date", value: p.endDate }))),
    h("div", { class: "f-actions" }, h("button", { class: "btn primary", type: "submit", disabled: ro() }, "حفظ")));
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = (k) => f.querySelector("#" + k).value.trim();
    if (await act(() => api("PATCH", `/policies/${id}`, { policyNumber: v("p_no"), insurer: v("p_ins"), status: v("p_status"),
      renewalStatus: v("p_rstatus"), startDate: v("p_start"), endDate: v("p_end") }), "تم الحفظ.")) closeDrawer();
  });
  openDrawer(p.name, h("div", { class: "stack" },
    h("dl", { class: "kv" },
      h("dt", {}, "العميل"), h("dd", {}, h("a", { href: "#clients", onclick: (e) => { e.preventDefault(); showClient(p.clientId); } }, clientName(p.clientId))),
      h("dt", {}, "الفرع"), h("dd", { text: p.lob }),
      h("dt", {}, "القسط"), h("dd", {}, money(p.premium, p.currency)),
      h("dt", {}, "مبلغ التأمين"), h("dd", {}, p.sumInsured ? money(p.sumInsured, p.currency) : "—"),
      h("dt", {}, "نسبة العمولة"), h("dd", { class: "num", text: pct(p.commissionRate) }),
      h("dt", {}, "العمولة"), h("dd", {}, comm ? h("span", {}, money(comm.amount, comm.currency), ` · ${COMM_STATUS[comm.status]}`) : "—"),
      h("dt", {}, "المسؤول"), h("dd", { text: userName(p.ownerId) }),
      h("dt", {}, "الوسيط"), h("dd", { text: p.referrerId ? referrerName(p.referrerId) : "—" }),
      h("dt", {}, "المتبقي على الانتهاء"), h("dd", { text: p.days === null ? "—" : p.days >= 0 ? `${p.days} يوم` : `انتهت منذ ${-p.days} يوم` })),
    f));
}
function showCommission(id) {
  const c = IDX.commissions.get(id);
  const f = h("form", { class: "f" },
    h("div", { class: "f-row" },
      field("الحالة", select("m_status", Object.entries(COMM_STATUS), c.status)),
      field("تاريخ الاستحقاق", h("input", { id: "m_due", type: "date", value: c.dueDate })),
      field("المبلغ", h("input", { id: "m_amount", class: "ltr", inputmode: "decimal", value: c.amount }))),
    h("div", { class: "f-actions" }, h("button", { class: "btn primary", type: "submit", disabled: ro() }, "حفظ")));
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (await act(() => api("PATCH", `/commissions/${id}`, { status: f.querySelector("#m_status").value, dueDate: f.querySelector("#m_due").value,
      amount: num(f.querySelector("#m_amount").value) }), "تم الحفظ.")) closeDrawer();
  });
  const payout = S.data.payouts.find((p) => p.commissionId === id && p.status !== "Cancelled");
  openDrawer(c.name, h("div", { class: "stack" },
    h("dl", { class: "kv" }, h("dt", {}, "العميل"), h("dd", { text: clientName(c.clientId) }),
      h("dt", {}, "القسط"), h("dd", {}, money(c.premium, c.currency)), h("dt", {}, "النسبة"), h("dd", { class: "num", text: pct(c.rate) }),
      payout ? [h("dt", {}, "نصيب الوسيط"), h("dd", {}, money(payout.amount, payout.currency), ` · ${referrerName(payout.referrerId)} · ${PAYOUT_STATUS[payout.status]}`),
        h("dt", {}, "صافي عمولتنا"), h("dd", {}, money(c.amount - payout.amount, c.currency))] : null),
    payout ? h("p", { class: "muted small m0", text: "نصيب الوسيط يصبح «مستحق» تلقائيًا لما نحصّل عمولتنا، ويتعاد حسابه لو اتغير مبلغ العمولة قبل الدفع." }) : null, f));
}

// ------------------------------------------------------------------- views
function emptyState(text, label, action) {
  return h("div", { class: "empty" }, h("span", { text }), label && can("member") ? h("button", { class: "btn primary", type: "button", onclick: action }, label) : null);
}
function table(headers, rows, onRow) {
  return h("div", { class: "tbl-wrap" }, h("table", { class: "data" },
    h("thead", {}, h("tr", {}, headers.map((x) => h("th", { scope: "col", text: x })))),
    h("tbody", {}, rows.map((r) => h("tr", { tabindex: "0", onclick: () => onRow(r.id), onkeydown: (e) => { if (e.key === "Enter") onRow(r.id); } },
      r.cells.map((c, i) => h("td", { class: i === 0 ? "wrapcell" : null }, c)))))));
}
const newDeal = () => openDrawer("صفقة جديدة", dealForm(null));

function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h("a", { href: url, download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
async function exportEos(fmt) {
  try {
    const text = fmt === "md" ? await api("GET", `/reports/eos?format=markdown&days=${S.eosDays}`) : JSON.stringify(S.eos, null, 2);
    download(`eos-scorecard-${S.data.today}.${fmt}`, text, fmt === "md" ? "text/markdown" : "application/json");
  } catch (e) { toast(e.message); }
}

function viewDashboard() {
  const r = S.eos, st = S.data.settings, t = S.data.today;
  const nothing = !S.data.deals.length && !S.data.policies.length && !S.data.clients.length;
  const daysSel = select("eosDays", [[7, "آخر 7 أيام"], [30, "آخر 30 يوم"], [90, "آخر 90 يوم"]], S.eosDays);
  daysSel.addEventListener("change", async (e) => { S.eosDays = Number(e.target.value); await reload(); });
  const urgent = r ? r.renewals.upcoming.filter((p) => p.daysToExpiry <= st.renewal_urgent_days && p.renewalStatus === "NotStarted") : [];
  const overdue = S.data.commissions.filter((c) => (c.status === "Expected" || c.status === "Invoiced") && c.dueDate < t);
  const issues = [];
  if (r) for (const m of r.measurables) if (m.status === "off_track") issues.push(`خارج الهدف: ${MEASURE_L[m.key] || m.label} — الفعلي ${m.display}، الهدف ${m.goal}`);
  for (const p of urgent) issues.push(`تجديد لم يبدأ: ${p.name} ينتهي ${p.endDate} (${p.daysToExpiry} يوم)`);
  for (const c of overdue) issues.push(`عمولة متأخرة: ${c.name} — ${moneyText(c.amount, c.currency)} مستحقة ${c.dueDate}`);
  return [
    h("div", { class: "section-head" },
      h("div", {}, h("h1", { text: "لوحة المتابعة — EOS Scorecard" }), r ? h("span", { class: "muted", text: `الفترة ${r.period.from} إلى ${r.period.to} · ${r.period.timezone}` }) : null),
      h("div", { class: "toolbar" }, daysSel,
        h("button", { class: "btn", type: "button", onclick: () => exportEos("md") }, "تنزيل Markdown"),
        h("button", { class: "btn", type: "button", onclick: () => exportEos("json") }, "تنزيل JSON"))),
    nothing ? emptyState("السيستم فاضي. ابدأ بإضافة أول صفقة؛ لما تتحول لـ «تم التعاقد» يتعمل العميل والبوليصة والعمولة تلقائيًا.", "+ أول صفقة", newDeal) : null,
    r ? h("div", { class: "panel" }, h("div", { class: "tbl-wrap no-border" }, h("table", { class: "score" },
      h("thead", {}, h("tr", {}, ["المؤشر", "الهدف", "الفعلي", "الحالة"].map((x) => h("th", { scope: "col", text: x })))),
      h("tbody", {}, r.measurables.map((m) => h("tr", {},
        h("td", { text: MEASURE_L[m.key] || m.label }), h("td", { class: "num", text: m.goal || "—" }), h("td", { class: "num", text: m.display }),
        h("td", {}, h("span", { class: "pill " + m.status, text: STATUS_L[m.status] })))))))) : null,
    h("div", { class: "grid-2" },
      h("div", { class: "panel" }, h("h2", { text: `المشاكل (IDS) — ${issues.length}` }),
        issues.length ? h("ul", { class: "issues" }, issues.map((s) => h("li", { text: s }))) : h("p", { class: "muted m0", text: "لا توجد مشاكل مفتوحة." })),
      h("div", { class: "panel" }, h("h2", { text: `تجديدات خلال ${st.renewal_window_days} يوم — ${r ? r.renewals.dueWithinWindow : 0}` }),
        r && r.renewals.upcoming.length ? r.renewals.upcoming.slice(0, 8).map((p) => h("div", { class: "card static-card" },
          h("span", { class: "t", text: p.name }),
          h("span", { class: "meta" }, h("span", { text: `${p.endDate} · ${RENEWAL_STATUS[p.renewalStatus] || p.renewalStatus}` }),
            h("span", { class: "pill " + (p.daysToExpiry <= st.renewal_urgent_days ? "warn" : "info"), text: `${p.daysToExpiry} يوم` }))))
          : h("p", { class: "muted m0", text: "لا توجد بوالص تنتهي قريبًا." }))),
    h("div", { class: "grid-2" },
      h("div", { class: "panel" }, h("h2", { text: "آخر النشاط" }),
        S.data.activity.length ? h("ul", { class: "feed" }, S.data.activity.slice(0, 12).map((a) => h("li", {},
          h("span", { text: `${a.userId ? userName(a.userId) : "النظام"}: ${ACTION_L[a.action] || a.action}` }),
          h("span", { class: "muted num", text: a.at.slice(0, 16).replace("T", " ") })))) : h("p", { class: "muted m0", text: "لا يوجد نشاط بعد." })),
      settingsPanel()),
  ];
}
function settingsPanel() {
  const st = S.data.settings;
  const dis = !can("admin");
  const f = h("form", { class: "f" },
    h("div", { class: "f-row" },
      field("نسبة العمولة الافتراضية %", h("input", { id: "s_rate", class: "ltr", inputmode: "decimal", value: round2(st.default_commission_rate * 100), disabled: dis })),
      field("استحقاق العمولة بعد (يوم)", h("input", { id: "s_due", class: "ltr", inputmode: "numeric", value: st.commission_due_days, disabled: dis })),
      field("نافذة التجديد (يوم)", h("input", { id: "s_window", class: "ltr", inputmode: "numeric", value: st.renewal_window_days, disabled: dis })),
      field("التجديد العاجل (يوم)", h("input", { id: "s_urgent", class: "ltr", inputmode: "numeric", value: st.renewal_urgent_days, disabled: dis })),
      field("هدف البوالص الجديدة", h("input", { id: "s_goal", class: "ltr", inputmode: "numeric", value: st.goal_new_policies, disabled: dis })),
      field("هدف الاحتفاظ %", h("input", { id: "s_ret", class: "ltr", inputmode: "decimal", value: round2(st.goal_retention * 100), disabled: dis }))),
    dis ? h("p", { class: "muted small m0", text: "تعديل الإعدادات للمديرين فقط." }) : h("div", { class: "f-actions" }, h("button", { class: "btn", type: "submit" }, "حفظ الإعدادات")));
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const g = (k) => num(f.querySelector("#" + k).value);
    await act(() => api("PUT", "/settings", { default_commission_rate: (g("s_rate") ?? 10) / 100, commission_due_days: g("s_due"), renewal_window_days: g("s_window"),
      renewal_urgent_days: g("s_urgent"), goal_new_policies: g("s_goal"), goal_retention: (g("s_ret") ?? 85) / 100 }), "تم حفظ الإعدادات.");
  });
  return h("details", { class: "panel" }, h("summary", {}, "الإعدادات والأهداف"), f);
}

function viewPipeline() {
  const me = S.data.me.id;
  const deals = S.data.deals.filter((d) => !S.filters.mine || d.ownerId === me);
  const head = h("div", { class: "section-head" }, h("h1", { text: "الصفقات" }),
    h("div", { class: "toolbar" }, h("label", { class: "muted check" },
      h("input", { type: "checkbox", id: "mine", checked: S.filters.mine, onchange: (e) => { S.filters.mine = e.target.checked; render(); } }), "صفقاتي فقط")));
  if (!S.data.deals.length) return [head, emptyState("لا توجد صفقات بعد. أضف صفقة وحرّكها بين المراحل؛ عند «تم التعاقد» تُسجَّل البوليصة والعمولة.", "+ صفقة جديدة", newDeal)];
  return [head, h("div", { class: "board" }, S.data.options.stages.map((s) => {
    const items = deals.filter((d) => d.stage === s);
    return h("section", { class: "col", "aria-label": STAGE_L[s] },
      h("div", { class: "col-head" }, h("span", { text: STAGE_L[s] }), h("small", { text: `${items.length} · ${moneyMap(sumBy(items, "premium"))}` })),
      items.map((d) => h("button", { class: "card", type: "button", onclick: () => openDrawer(d.title, dealForm(d.id)) },
        d.kind === "renewal" ? h("span", { class: "tag renew", text: "تجديد" }) : null,
        h("span", { class: "t", text: d.title }),
        h("span", { class: "meta" }, h("span", { text: d.clientId ? clientName(d.clientId) : (d.newClientName || "—") }), money(d.premium, d.currency)),
        h("span", { class: "meta" }, h("span", { text: d.lob }), h("span", { text: userName(d.ownerId) })),
        d.referrerId ? h("span", { class: "meta" }, h("span", { text: `عن طريق ${referrerName(d.referrerId)}` })) : null)));
  }))];
}
function viewClients() {
  const q = S.filters.client.toLowerCase();
  const pols = S.data.policies.map(policyView);
  const head = h("div", { class: "section-head" }, h("h1", { text: "العملاء" }),
    h("div", { class: "toolbar" },
      h("input", { id: "clientSearch", type: "search", placeholder: "بحث بالاسم", value: S.filters.client, oninput: (e) => { S.filters.client = e.target.value; render(); } }),
      h("button", { class: "btn", type: "button", disabled: ro(), onclick: () => openDrawer("عميل جديد", clientForm(null)) }, "+ عميل")));
  if (!S.data.clients.length) return [head, emptyState("لا يوجد عملاء بعد. العميل يُضاف تلقائيًا عند أول صفقة تم التعاقد عليها، أو يدويًا من هنا.", "+ عميل", () => openDrawer("عميل جديد", clientForm(null)))];
  return [head, table(["العميل", "النشاط", "الحالة", "بوالص سارية", "أقساط سارية"], S.data.clients.filter((c) => !q || c.name.toLowerCase().includes(q)).map((c) => {
    const act = pols.filter((p) => p.clientId === c.id && p.effStatus === "Active");
    return { id: c.id, cells: [c.name, c.industry || "—", CLIENT_STATUS[c.status] || c.status, String(act.length), moneyMap(sumBy(act, "premium"))] };
  }), showClient)];
}
function viewPolicies() {
  const q = S.filters.policy.toLowerCase();
  const pols = S.data.policies.map(policyView).filter((p) => !q || [p.name, p.policyNumber, p.insurer, clientName(p.clientId)].join(" ").toLowerCase().includes(q));
  const head = h("div", { class: "section-head" }, h("h1", { text: "البوالص" }),
    h("div", { class: "toolbar" }, h("input", { id: "policySearch", type: "search", placeholder: "بحث: عميل، رقم، شركة تأمين", value: S.filters.policy,
      oninput: (e) => { S.filters.policy = e.target.value; render(); } })));
  if (!S.data.policies.length) return [head, emptyState("لا توجد بوالص بعد. البوليصة تُنشأ تلقائيًا لما الصفقة تتحول إلى «تم التعاقد».")];
  return [head, table(["البوليصة", "رقم البوليصة", "شركة التأمين", "القسط", "تنتهي", "الحالة", "التجديد"], pols.map((p) => ({
    id: p.id, cells: [p.name, h("span", { class: "ltr", text: p.policyNumber || "—" }), p.insurer || "—", money(p.premium, p.currency), h("span", { class: "num", text: p.endDate }),
      h("span", { class: "pill " + (p.effStatus === "Active" ? "on_track" : p.effStatus === "Expired" ? "off_track" : "info"), text: POLICY_STATUS[p.effStatus] || p.effStatus }),
      RENEWAL_STATUS[p.renewalStatus] || "—"] })), showPolicy)];
}
function viewRenewals() {
  const st = S.data.settings;
  const renewalDeal = new Map(S.data.deals.filter((d) => d.kind === "renewal").map((d) => [d.renewalOfId, d]));
  const pols = S.data.policies.map(policyView).filter((p) => p.effStatus === "Active" && p.days !== null && p.days <= st.renewal_window_days + 30)
    .sort((a, b) => a.days - b.days);
  const head = h("div", { class: "section-head" }, h("div", {}, h("h1", { text: "التجديدات" }),
    h("span", { class: "muted", text: `كل يوم الساعة 08:15 يُفتح ملف تجديد وصفقة تجديد لكل بوليصة سارية تنتهي خلال ${st.renewal_window_days} يوم، مرة واحدة فقط.` })),
    can("member") ? h("button", { class: "btn", type: "button", onclick: async () => {
      const r = await act(() => api("POST", "/jobs/renewals"));
      if (r) toast(r.renewals_created ? `تم فتح ${r.renewals_created} ملف تجديد.` : "لا توجد تجديدات جديدة مستحقة.");
    } }, "تشغيل فحص التجديدات الآن") : null);
  if (!pols.length) return [head, emptyState(`لا توجد بوالص تنتهي خلال ${st.renewal_window_days + 30} يوم.`)];
  return [head, table(["البوليصة", "العميل", "تنتهي", "المتبقي", "القسط الحالي", "حالة التجديد", "صفقة التجديد"], pols.map((p) => {
    const d = renewalDeal.get(p.id);
    return { id: p.id, cells: [p.name, clientName(p.clientId), h("span", { class: "num", text: p.endDate }),
      h("span", { class: "pill " + (p.days <= st.renewal_urgent_days ? "warn" : "info"), text: `${p.days} يوم` }), money(p.premium, p.currency),
      RENEWAL_STATUS[p.renewalStatus] || "—", d ? STAGE_L[d.stage] : (p.days > st.renewal_window_days ? "تُفتح قريبًا" : "—")] };
  }), (id) => { const d = renewalDeal.get(id); d ? openDrawer(d.title, dealForm(d.id)) : showPolicy(id); })];
}
function viewCommissions() {
  const t = S.data.today;
  const comms = S.data.commissions;
  const outstanding = comms.filter((c) => c.status === "Expected" || c.status === "Invoiced");
  const head = h("div", { class: "section-head" }, h("div", {}, h("h1", { text: "العمولات" }),
    h("span", { class: "muted", text: `غير المحصّل: ${moneyMap(sumBy(outstanding, "amount"))}` })));
  if (!comms.length) return [head, emptyState("لا توجد عمولات بعد. تُسجَّل العمولة المتوقعة تلقائيًا مع كل بوليصة جديدة.")];
  return [head, table(["العمولة", "العميل", "المبلغ", "النسبة", "الاستحقاق", "الحالة"], comms.map((c) => ({
    id: c.id, cells: [c.name, clientName(c.clientId), money(c.amount, c.currency), h("span", { class: "num", text: pct(c.rate) }), h("span", { class: "num", text: c.dueDate }),
      h("span", { class: "pill " + (c.status === "Received" ? "on_track" : c.dueDate < t && c.status !== "WrittenOff" ? "off_track" : "info"), text: COMM_STATUS[c.status] || c.status })] })), showCommission)];
}

function referrerForm(id) {
  const r = id ? IDX.referrers.get(id) : { basis: "commission", rate: 0.2, includeRenewals: true, active: true };
  const f = h("form", { class: "f" },
    field("اسم الوسيط", h("input", { id: "r_name", required: true, value: r.name || "" })),
    h("div", { class: "f-row" },
      field("الهاتف", h("input", { id: "r_phone", class: "ltr", value: r.phone || "" })),
      field("البريد", h("input", { id: "r_email", type: "email", class: "ltr", value: r.email || "" }))),
    h("div", { class: "f-row" },
      field("النسبة %", h("input", { id: "r_rate", class: "ltr", inputmode: "decimal", required: true, value: round2(r.rate * 100) })),
      field("تُحسب", select("r_basis", Object.entries({ commission: "من عمولتنا (الأشهر)", premium: "من القسط" }), r.basis)),
      field("في التجديدات", select("r_ren", [["1", "يستحق نصيب في التجديد"], ["0", "أول سنة فقط"]], r.includeRenewals ? "1" : "0")),
      field("الحالة", select("r_active", [["1", "نشط"], ["0", "موقوف"]], r.active ? "1" : "0"))),
    field("ملاحظات (الاتفاق، طريقة الدفع، الضرائب)", h("textarea", { id: "r_notes", value: r.notes || "" })),
    h("p", { class: "err", id: "r_err", hidden: true }),
    h("div", { class: "f-actions" }, h("button", { class: "btn primary", type: "submit", disabled: ro() }, id ? "حفظ" : "إضافة الوسيط"),
      id && can("admin") ? h("button", { class: "btn danger", type: "button", onclick: () => deleteReferrer(id) }, "حذف") : null));
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = (k) => f.querySelector("#" + k).value.trim();
    const body = { name: v("r_name"), phone: v("r_phone"), email: v("r_email"), rate: num(v("r_rate")), basis: v("r_basis"),
      includeRenewals: v("r_ren") === "1", active: v("r_active") === "1", notes: v("r_notes") };
    try { await api(id ? "PUT" : "POST", id ? `/referrers/${id}` : "/referrers", body); closeDrawer(); toast("تم الحفظ."); await reload(); }
    catch (ex) { const err = f.querySelector("#r_err"); err.textContent = ex.message; err.hidden = false; }
  });
  return f;
}
function deleteReferrer(id) {
  openDrawer("حذف وسيط", confirmBox(`حذف «${referrerName(id)}»؟ لا يمكن حذف وسيط له مستحقات؛ أوقفه بدلًا من ذلك.`, "حذف نهائي", async () => {
    if (await act(() => api("DELETE", `/referrers/${id}`), "تم الحذف.")) closeDrawer();
  }));
}
function showReferrer(id) {
  const r = IDX.referrers.get(id);
  const clients = S.data.clients.filter((c) => c.referrerId === id);
  const payouts = S.data.payouts.filter((p) => p.referrerId === id);
  const live = payouts.filter((p) => p.status !== "Cancelled");
  openDrawer(r.name, h("div", { class: "stack" },
    h("dl", { class: "kv" },
      h("dt", {}, "الاتفاق"), h("dd", { text: `${referrerTerms(r)} · ${r.includeRenewals ? "يشمل التجديدات" : "أول سنة فقط"}` }),
      h("dt", {}, "التواصل"), h("dd", { text: [r.phone, r.email].filter(Boolean).join(" · ") || "—" }),
      h("dt", {}, "عملاء جابهم"), h("dd", { text: String(clients.length) }),
      h("dt", {}, "مستحق الآن"), h("dd", { text: moneyMap(sumBy(live.filter((p) => p.status === "Due"), "amount")) }),
      h("dt", {}, "بانتظار تحصيلنا"), h("dd", { text: moneyMap(sumBy(live.filter((p) => p.status === "Pending"), "amount")) }),
      h("dt", {}, "تم دفعه"), h("dd", { text: moneyMap(sumBy(live.filter((p) => p.status === "Paid"), "amount")) })),
    h("div", { class: "panel" }, h("h3", { text: "العملاء" }),
      clients.length ? h("div", { class: "chips" }, clients.map((c) => h("button", { class: "chip", type: "button", onclick: () => showClient(c.id) }, c.name)))
        : h("p", { class: "muted m0", text: "لم يُنسب له عملاء بعد." })),
    h("div", { class: "panel" }, h("h3", { text: "المستحقات" }),
      payouts.length ? payouts.map((p) => h("button", { class: "card", type: "button", onclick: () => showPayout(p.id) },
        h("span", { class: "t", text: p.name }),
        h("span", { class: "meta" }, h("span", { text: PAYOUT_STATUS[p.status] }), money(p.amount, p.currency))))
        : h("p", { class: "muted m0", text: "لا توجد مستحقات بعد. تُحسب تلقائيًا عند «تم التعاقد» على صفقة منسوبة له." })),
    h("div", { class: "f-actions" }, h("button", { class: "btn", type: "button", disabled: ro(), onclick: () => openDrawer("تعديل الوسيط", referrerForm(id)) }, "تعديل الاتفاق"))));
}
function showPayout(id) {
  const p = IDX.payouts.get(id);
  const f = h("form", { class: "f" },
    h("div", { class: "f-row" },
      field("الحالة", select("o_status", Object.entries(PAYOUT_STATUS), p.status)),
      field("تاريخ الدفع", h("input", { id: "o_paid", type: "date", value: p.paidDate || "" })),
      field("المبلغ", h("input", { id: "o_amount", class: "ltr", inputmode: "decimal", value: p.amount }))),
    h("div", { class: "f-actions" }, h("button", { class: "btn primary", type: "submit", disabled: ro() }, "حفظ")));
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { status: f.querySelector("#o_status").value, amount: num(f.querySelector("#o_amount").value) };
    if (f.querySelector("#o_paid").value) body.paidDate = f.querySelector("#o_paid").value;
    if (await act(() => api("PATCH", `/payouts/${id}`, body), "تم الحفظ.")) closeDrawer();
  });
  openDrawer(p.name, h("div", { class: "stack" },
    h("dl", { class: "kv" },
      h("dt", {}, "الوسيط"), h("dd", { text: referrerName(p.referrerId) }),
      h("dt", {}, "العميل"), h("dd", { text: clientName(p.clientId) }),
      h("dt", {}, "الحساب"), h("dd", { class: "num", text: `${round2(p.rate * 100)}% × ${moneyText(p.baseAmount, p.currency)} (${BASIS_L[p.basis]})` }),
      h("dt", {}, "المبلغ"), h("dd", {}, money(p.amount, p.currency))), f));
}
function viewReferrers() {
  const head = h("div", { class: "section-head" }, h("div", {}, h("h1", { text: "الوسطاء والمعرّفين" }),
    h("span", { class: "muted", text: `مستحق الآن: ${moneyMap(sumBy(S.data.payouts.filter((p) => p.status === "Due"), "amount"))} · بانتظار تحصيلنا: ${moneyMap(sumBy(S.data.payouts.filter((p) => p.status === "Pending"), "amount"))}` })),
    h("button", { class: "btn", type: "button", disabled: ro(), onclick: () => openDrawer("وسيط جديد", referrerForm(null)) }, "+ وسيط"));
  if (!S.data.referrers.length) return [head, emptyState("لا يوجد وسطاء بعد. أضف الوسيط واتفاقه (نسبة من عمولتك أو من القسط)، وبعدها اختره في الصفقة أو في بيانات العميل.", "+ وسيط", () => openDrawer("وسيط جديد", referrerForm(null)))];
  const out = [head, table(["الوسيط", "الاتفاق", "العملاء", "مستحق الآن", "تم دفعه", "الحالة"], S.data.referrers.map((r) => {
    const ps = S.data.payouts.filter((p) => p.referrerId === r.id);
    return { id: r.id, cells: [r.name, referrerTerms(r), String(S.data.clients.filter((c) => c.referrerId === r.id).length),
      moneyMap(sumBy(ps.filter((p) => p.status === "Due"), "amount")), moneyMap(sumBy(ps.filter((p) => p.status === "Paid"), "amount")), r.active ? "نشط" : "موقوف"] };
  }), showReferrer)];
  if (S.data.payouts.length) {
    out.push(h("h2", { text: "كل المستحقات" }));
    out.push(table(["المستحق", "الوسيط", "المبلغ", "الحالة", "تاريخ الدفع"], S.data.payouts.map((p) => ({
      id: p.id, cells: [p.name, referrerName(p.referrerId), money(p.amount, p.currency),
        h("span", { class: "pill " + (p.status === "Paid" ? "on_track" : p.status === "Due" ? "warn" : "info"), text: PAYOUT_STATUS[p.status] }), p.paidDate || "—"] })), showPayout));
  }
  return out;
}

function viewTeam() {
  const me = S.data.me;
  const pw = h("form", { class: "f" },
    h("div", { class: "f-row" },
      field("كلمة المرور الحالية", h("input", { id: "pw_cur", type: "password", autocomplete: "current-password", required: true })),
      field("كلمة المرور الجديدة", h("input", { id: "pw_new", type: "password", autocomplete: "new-password", minlength: "10", required: true }), "10 أحرف على الأقل")),
    h("div", { class: "f-actions" }, h("button", { class: "btn", type: "submit" }, "تغيير كلمة المرور")));
  pw.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (await act(() => api("POST", "/me/password", { current: pw.querySelector("#pw_cur").value, new: pw.querySelector("#pw_new").value }), "تم تغيير كلمة المرور. تم تسجيل خروج الأجهزة الأخرى.")) pw.reset();
  });
  const out = [h("div", { class: "section-head" }, h("h1", { text: "الفريق والحساب" })),
    h("div", { class: "panel" }, h("h2", { text: `حسابي — ${me.name}` }), h("p", { class: "muted m0", text: `${me.email} · ${ROLE_L[me.role]}` }), pw)];
  if (!can("admin")) return out;
  const add = h("form", { class: "f" },
    h("div", { class: "f-row" },
      field("الاسم", h("input", { id: "u_name", required: true })),
      field("البريد", h("input", { id: "u_email", type: "email", class: "ltr", required: true })),
      field("الدور", select("u_role", Object.entries(ROLE_L), "member")),
      field("كلمة مرور مؤقتة", h("input", { id: "u_pw", type: "password", autocomplete: "new-password", minlength: "10", required: true }))),
    h("div", { class: "f-actions" }, h("button", { class: "btn primary", type: "submit" }, "إضافة عضو")));
  add.addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = (k) => add.querySelector("#" + k).value.trim();
    if (await act(() => api("POST", "/users", { name: v("u_name"), email: v("u_email"), role: v("u_role"), password: add.querySelector("#u_pw").value }),
      "تمت إضافة العضو. أرسل له البريد وكلمة المرور المؤقتة بطريقة آمنة.")) add.reset();
  });
  out.push(h("div", { class: "panel" }, h("h2", { text: "إضافة عضو للفريق" }), add));
  out.push(table(["الاسم", "البريد", "الدور", "الحالة"], S.data.users.map((u) => ({
    id: u.id, cells: [u.name, h("span", { class: "ltr", text: u.email || "" }), h("span", { class: "role", text: ROLE_L[u.role] }), u.active ? "نشط" : "موقوف"] })), editUser));
  return out;
}
function editUser(id) {
  const u = IDX.users.get(id);
  const f = h("form", { class: "f" },
    h("div", { class: "f-row" },
      field("الاسم", h("input", { id: "e_name", value: u.name })),
      field("الدور", select("e_role", Object.entries(ROLE_L), u.role)),
      field("الحالة", select("e_active", [["1", "نشط"], ["0", "موقوف"]], u.active ? "1" : "0"))),
    field("كلمة مرور جديدة (اختياري)", h("input", { id: "e_pw", type: "password", autocomplete: "new-password" }), "عند تغييرها يُسجَّل خروج العضو من كل الأجهزة"),
    h("div", { class: "f-actions" }, h("button", { class: "btn primary", type: "submit" }, "حفظ")));
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { name: f.querySelector("#e_name").value.trim(), role: f.querySelector("#e_role").value, active: f.querySelector("#e_active").value === "1" };
    const p = f.querySelector("#e_pw").value;
    if (p) body.password = p;
    if (await act(() => api("PATCH", `/users/${id}`, body), "تم الحفظ.")) closeDrawer();
  });
  openDrawer(u.name, f);
}

// ------------------------------------------------------------ shell & auth
const VIEWS = { dashboard: ["لوحة المتابعة", viewDashboard], pipeline: ["الصفقات", viewPipeline], clients: ["العملاء", viewClients],
  policies: ["البوالص", viewPolicies], renewals: ["التجديدات", viewRenewals], commissions: ["العمولات", viewCommissions], referrers: ["الوسطاء", viewReferrers], team: ["الفريق", viewTeam] };
const route = () => (VIEWS[location.hash.slice(1)] ? location.hash.slice(1) : "dashboard");

function render() {
  if (!S.data) return;
  const k = route();
  const root = document.getElementById("root");
  let shell = document.getElementById("view");
  if (!shell) {
    root.replaceChildren(
      h("header", { class: "top" }, h("div", { class: "wrap" },
        h("div", { class: "top-row" },
          h("div", { class: "brand" }, h("b", { text: "Risk Desk" }), h("span", { text: "مكتب الوساطة التأمينية" })),
          h("div", { class: "me" }, h("span", { id: "meName" }), h("button", { class: "btn small", type: "button", onclick: logout }, "خروج")),
          h("button", { class: "btn primary", id: "newDealBtn", type: "button", onclick: newDeal }, "+ صفقة جديدة")),
        h("nav", { class: "tabs", id: "tabs", "aria-label": "الأقسام" }, Object.entries(VIEWS).map(([key, [label]]) => h("a", { href: "#" + key, text: label }))))),
      h("div", { class: "wrap" }, h("main", { id: "view" })));
    shell = document.getElementById("view");
  }
  document.getElementById("meName").textContent = `${S.data.me.name} · ${ROLE_L[S.data.me.role]}`;
  document.getElementById("newDealBtn").hidden = !can("member");
  for (const a of document.querySelectorAll("#tabs a")) { if (a.getAttribute("href") === "#" + k) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); }
  const focusId = document.activeElement && shell.contains(document.activeElement) ? document.activeElement.id : null;
  const caret = focusId ? document.activeElement.selectionStart : null;
  const banners = !can("member") ? [h("div", { class: "banner", text: "حسابك للعرض فقط. اطلب من المدير صلاحية «عضو فريق» للتعديل." })] : [];
  shell.replaceChildren(...banners, ...VIEWS[k][1]().filter(Boolean));
  if (focusId) { const el = document.getElementById(focusId); if (el) { el.focus(); try { el.setSelectionRange(caret, caret); } catch { /* not a text input */ } } }
}
window.addEventListener("hashchange", render);

function authScreen(title, sub, fields, submitLabel, onSubmit) {
  const err = h("p", { class: "err", hidden: true });
  const f = h("form", { class: "f" }, ...fields, err, h("button", { class: "btn primary", type: "submit" }, submitLabel));
  f.addEventListener("submit", async (e) => {
    e.preventDefault(); err.hidden = true;
    try { await onSubmit(f); } catch (ex) { err.textContent = ex.status === 401 ? "البريد أو كلمة المرور غير صحيحة." : ex.status === 429 ? "محاولات كثيرة. حاول بعد 15 دقيقة." : ex.message; err.hidden = false; }
  });
  document.getElementById("root").replaceChildren(h("div", { class: "auth" }, h("div", { class: "panel" },
    h("div", {}, h("h1", { text: title }), h("p", { class: "muted m0", text: sub })), f)));
  f.querySelector("input").focus();
}
function showLogin() {
  authScreen("Risk Desk", "سجّل الدخول بحساب الفريق", [
    field("البريد", h("input", { id: "l_email", type: "email", class: "ltr", autocomplete: "username", required: true })),
    field("كلمة المرور", h("input", { id: "l_pw", type: "password", autocomplete: "current-password", required: true }))],
  "دخول", async (f) => {
    await api("POST", "/auth/login", { email: f.querySelector("#l_email").value.trim(), password: f.querySelector("#l_pw").value });
    await reload();
  });
}
function showSetup() {
  authScreen("إعداد Risk Desk", "أنشئ حساب المدير الأول. بعدها تضيف أعضاء الفريق من قسم «الفريق».", [
    field("الاسم", h("input", { id: "s_name", required: true })),
    field("البريد", h("input", { id: "s_email", type: "email", class: "ltr", autocomplete: "username", required: true })),
    field("كلمة المرور", h("input", { id: "s_pw", type: "password", autocomplete: "new-password", minlength: "10", required: true }), "10 أحرف على الأقل")],
  "إنشاء الحساب", async (f) => {
    await api("POST", "/setup", { name: f.querySelector("#s_name").value.trim(), email: f.querySelector("#s_email").value.trim(), password: f.querySelector("#s_pw").value });
    await reload();
  });
}
async function logout() { try { await api("POST", "/auth/logout"); } catch { /* already signed out */ } S.data = null; showLogin(); }

async function boot() {
  try {
    const st = await api("GET", "/setup");
    if (st.needsSetup) return showSetup();
    await reload();
  } catch (e) { if (e.status !== 401) document.getElementById("root").replaceChildren(h("div", { class: "auth" }, h("div", { class: "banner bad", text: "تعذّر الاتصال بالخادم. حدّث الصفحة بعد قليل." }))); }
}
// Keep the team in sync: refresh every 30 s while the tab is visible and no form is open.
setInterval(() => { if (S.data && !document.hidden && document.getElementById("overlay").hidden) reload().catch(() => {}); }, 30000);
boot();
