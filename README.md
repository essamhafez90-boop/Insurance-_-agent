# Risk Desk — Insurance Broker CRM

نظام إدارة متكامل لمكتب وساطة تأمين للشركات: صفقات، عملاء، بوالص، عمولات، تجديدات تلقائية قبل الانتهاء بـ 60 يوم،
وتقرير EOS أسبوعي — لفريق كامل بصلاحيات، على سيرفرك.

**ابدأ من هنا: [`riskdesk/README.md`](riskdesk/README.md)**

```bash
cd riskdesk && cp .env.example .env   # املأ SECRET_KEY و POSTGRES_PASSWORD
docker compose up -d --build          # ثم افتح http://localhost:8000
```

## محتويات المستودع

| المجلد | الوصف |
|---|---|
| [`riskdesk/`](riskdesk/) | **المنتج**: خادم FastAPI + PostgreSQL/SQLite + واجهة ويب عربية، Docker، اختبارات |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | اختبارات تلقائية (SQLite + PostgreSQL + متصفح) وبناء Docker مع كل push |
| `app/` | نسخة صفحة واحدة تعمل على claude.ai (نموذج أولي) |
| `notion/`, `n8n/`, `scripts/`, `tests/` | نسخة الربط بين Notion وPipedrive عبر n8n — [التوثيق](docs/notion-pipedrive-starter.md) |
