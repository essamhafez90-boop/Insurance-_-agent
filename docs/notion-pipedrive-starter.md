# notion-pipedrive-starter

نظام CRM بسيط لوسيط تأمين: **Pipedrive** للمبيعات، و**Notion** كسجل للعملاء والبوالص والعمولات والتجديدات، و**n8n** للربط بينهم.

| Workflow | التشغيل | ماذا يفعل |
|---|---|---|
| **Won Deal → Notion** | Webhook من Pipedrive | لما صفقة تتحول لـ Won: ينشئ (أو يعيد استخدام) العميل، ثم البوليصة، ثم العمولة المتوقعة |
| **Renewals 60 Days** | يوميًا 08:15 (القاهرة) | كل بوليصة Active تنتهي خلال 60 يوم ولم يبدأ تجديدها: سجل Renewal في Notion + صفقة تجديد في Pipedrive، **بدون تكرار** |
| **EOS Scorecard** | Webhook عند الطلب + الأحد 07:45 | Scorecard أسبوعي بصيغة JSON أو Markdown؛ النسخة المجدولة تُحفظ كصفحة Notion |

> كل الـ workflows تُصدَّر وتُستورد **غير مفعّلة** (`"active": false`). التفعيل قرار يدوي.

## محتويات المشروع

```
notion/notion_schema.json      تعريف قواعد البيانات الأربع (Clients, Policies, Commissions, Renewals)
notion/setup_notion.py         ينشئ/يحدّث القواعد تحت صفحة Notion (idempotent، مكتبة Python القياسية فقط)
n8n/code/*.js                  منطق الـ Code nodes (المصدر الحقيقي)
n8n/build_workflows.py         يبني n8n/n8n_workflows.json من ملفات الـ JS
n8n/n8n_workflows.json         الـ 3 workflows (مولّد — لا تعدّله يدويًا)
scripts/render_workflows.py    يملأ IDs قواعد Notion في نسخة جاهزة للاستيراد: n8n/dist/
tests/                         اختبارات محلية ببيانات وهمية + اختبار اختياري داخل n8n حقيقي
```

## قواعد البيانات في Notion

- **Clients** — الاسم، Pipedrive Org/Person ID، جهة الاتصال، الحالة.
- **Policies** — رقم البوليصة، الفرع (Property All Risks, BI, Engineering, Liability, Cyber, D&O, PI, Marine, PV, Trade Credit, …)، شركة التأمين، القسط، مبلغ التأمين، نسبة العمولة، تاريخ البداية/النهاية، حالة البوليصة وحالة التجديد، Relation للعميل.
- **Commissions** — المبلغ = القسط × النسبة، تاريخ الاستحقاق (البداية + 45 يوم)، الحالة (Expected / Invoiced / Received)، Relations للبوليصة والعميل.
- **Renewals** — `Renewal Key` فريد لكل (بوليصة + تاريخ انتهاء)، الأيام المتبقية، القسط المنتهي، رقم صفقة Pipedrive، الحالة.

## الإعداد خطوة بخطوة

### 1) اختبار محلي (بدون أي حسابات)

```bash
npm test                 # build check + 13 اختبار Python + 15 اختبار workflow
```

الاختبارات تشغّل نفس كود الـ Code nodes ونفس الـ expressions الموجودة في `n8n_workflows.json` على Notion وPipedrive وهميين.
نماذج تقرير EOS تُكتب في `tests/output/`.

اختبار إضافي اختياري داخل **n8n حقيقي** (يحتاج n8n 2.x وNode 24؛ يشغّل mock API محلي ولا يتصل بأي خدمة خارجية):

```bash
N8N_BIN=/path/to/node_modules/n8n/bin/n8n N8N_NODE=/path/to/node24 npm run test:n8n
```

### 2) Notion (على صفحة اختبار أولًا)

1. أنشئ Internal Integration من <https://www.notion.so/profile/integrations> وانسخ الـ secret.
2. أنشئ صفحة فارغة للاختبار، ومن قائمة الصفحة (…) → **Connections** أضف الـ integration.
3. `cp .env.example .env` واملأ `NOTION_TOKEN` و`NOTION_PARENT_PAGE_ID` (رابط الصفحة يكفي).
4. شغّل:

```bash
python3 notion/setup_notion.py --dry-run   # يعرض الـ payloads بدون أي اتصال
python3 notion/setup_notion.py             # ينشئ القواعد ويكتب notion/notion_ids.json
```

إعادة التشغيل آمنة: يعيد استخدام القواعد الموجودة بنفس الاسم ويضيف فقط الخصائص الناقصة، ولا يحذف أو يغيّر نوع أي خاصية.

### 3) Pipedrive

أضف حقول Deal مخصصة (الأسماء الافتراضية — يمكن تغييرها في `.env`):
`Policy Number`, `Line of Business` (قائمة أو نص), `Insurer`, `Policy Start Date`, `Policy End Date`, `Sum Insured`, `Commission Rate` (مثل 12.5).
قيمة الصفقة (Value) = القسط، والعملة = عملة الصفقة. الحقول تُقرأ بالاسم، وقيم القوائم تُحوَّل تلقائيًا من ID إلى النص.
لو الحقول ناقصة: النهاية = البداية + سنة − يوم، والعمولة = `DEFAULT_COMMISSION_RATE`، وتظهر تحذيرات في ناتج الـ workflow.

### 4) n8n

```bash
python3 scripts/render_workflows.py        # -> n8n/dist/n8n_workflows.rendered.json (غير مفعّلة)
n8n import:workflow --input=n8n/dist/n8n_workflows.rendered.json
```

ثم في n8n أنشئ الـ Credentials (أو ضع IDs الخاصة بها في `.env` قبل الـ render):

| Credential | النوع | يُستخدم في |
|---|---|---|
| Notion – Broker CRM | Notion API | كل طلبات Notion |
| Pipedrive – Broker CRM | Pipedrive API (API token) | قراءة الصفقات وإنشاء صفقات التجديد |
| Pipedrive Webhook Basic Auth | Basic Auth | حماية `/webhook/pipedrive/deal-won` |
| EOS Report API Key | Header Auth (مثلًا `X-Report-Key`) | حماية `/webhook/eos-report` |

### 5) التجربة قبل التفعيل

- **Won:** افتح الـ workflow واضغط *Execute workflow* (test URL)، ثم من Pipedrive غيّر صفقة اختبار إلى Won مع Webhook على الـ test URL.
- **Renewals:** *Execute workflow* يدويًا — شغّله مرتين وتأكد أنه لا ينشئ تكرارًا.
- **EOS:** `GET /webhook-test/eos-report?format=json` أو `?format=markdown&days=30` مع الـ header.

### 6) التفعيل (Production)

فقط بعد نجاح التجارب: فعّل الـ workflows، وفي Pipedrive أنشئ Webhook:
event `updated.deal` (أو `change.deal` في v2) → `https://<n8n>/webhook/pipedrive/deal-won` مع نفس Basic Auth.

## منع التكرار (Idempotency)

- **Won:** كل كيان يُبحث عنه أولًا — العميل بـ Pipedrive Org ID (أو بالاسم لو مفيش منظمة)، والبوليصة والعمولة بـ Pipedrive Deal ID. إعادة إرسال نفس الـ webhook لا تنشئ شيئًا، وتشغيل ناقص سابق (بوليصة بدون عمولة) يُستكمل.
- **Renewals:** حارسان — الاستعلام يستبعد البوالص التي `Renewal Status` لها ليس *Not Started*، ثم `Renewal Key` (بوليصة + تاريخ الانتهاء) يمنع التكرار حتى لو أُعيدت الحالة يدويًا.
- الـ webhook يتجاهل: صفقات كانت Won بالفعل، Lost/Open، الحذف، وأي كيان غير deal.

## حدود معروفة

- لو وصل webhook مرتين في نفس اللحظة تقريبًا قد يحدث سباق (Notion لا يدعم قيودًا فريدة). Pipedrive عادةً لا يفعل ذلك؛ يمكن تقليل الاحتمال بضبط n8n على تنفيذ متسلسل.
- لو فشل إنشاء صفقة Pipedrive للتجديد بعد إنشاء سجل Renewal، يبقى السجل بدون `Pipedrive Deal ID` — راجع التنفيذات الفاشلة في n8n.
- الإجماليات في EOS لكل عملة على حدة (بدون تحويل عملات).
- Notion API version المستخدم: `2022-06-28`.

## الأمان

- `.env` و`notion/notion_ids.json` و`n8n/dist/` في `.gitignore`. السكربتات لا تطبع التوكن، وتخفيه من رسائل الخطأ.
- مفاتيح Pipedrive وNotion الخاصة بالـ workflows تعيش في n8n Credentials فقط.
