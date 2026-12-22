from datetime import date, timedelta

from fastapi.testclient import TestClient

from riskdesk import services as svc
from riskdesk.models import Deal, Policy

from conftest import H, PW, login, make_user

TZ = "Africa/Cairo"


def today():
    return svc.today(TZ)


def deal_body(**kw):
    body = {"title": "Nile Steel – Property 2027", "newClientName": "Nile Steel Industries", "lob": "Property All Risks",
            "insurer": "Insurer B", "premium": 1250000, "currency": "EGP", "commissionRate": 12.5,
            "startDate": "2026-12-01", "stage": "negotiation"}
    body.update(kw)
    return body


def data(c):
    return c.get("/api/data").json()


# ------------------------------------------------------------------ auth
def test_first_run_setup_then_locked(client):
    assert client.get("/api/setup").json() == {"needsSetup": True}
    r = client.post("/api/setup", json={"email": "Boss@Firm.test", "name": "Boss", "password": "short"})
    assert r.status_code == 422
    r = client.post("/api/setup", json={"email": "Boss@Firm.test", "name": "Boss", "password": PW})
    assert r.status_code == 201 and r.json()["role"] == "admin"
    assert client.get("/api/me").json()["email"] == "boss@firm.test"
    assert client.post("/api/setup", json={"email": "x@y.z", "name": "X", "password": PW}).status_code == 409


def test_requires_login_and_csrf_header(app, client):
    assert client.get("/api/data").status_code == 401
    make_user(app, "m@firm.test", "member")
    login(client, "m@firm.test")
    assert client.post("/api/deals", json=deal_body()).status_code == 403  # no X-Requested-With
    assert client.post("/api/deals", json=deal_body(), headers=H).status_code == 201


def test_wrong_password_and_throttle(app, client):
    make_user(app, "m@firm.test", "member")
    for _ in range(8):
        assert client.post("/api/auth/login", json={"email": "m@firm.test", "password": "nope"}).status_code == 401
    assert client.post("/api/auth/login", json={"email": "m@firm.test", "password": PW}).status_code == 429


def test_viewer_cannot_write(app, client):
    make_user(app, "v@firm.test", "viewer")
    login(client, "v@firm.test")
    assert client.get("/api/data").status_code == 200
    assert client.post("/api/deals", json=deal_body(), headers=H).status_code == 403
    assert client.put("/api/settings", json={"goal_new_policies": 5}, headers=H).status_code == 403


def test_password_change_signs_out_other_sessions(app, client):
    make_user(app, "m@firm.test", "member")
    other = TestClient(app)
    login(other, "m@firm.test")
    login(client, "m@firm.test")
    r = client.post("/api/me/password", json={"current": PW, "new": "a-brand-new-password"}, headers=H)
    assert r.status_code == 200
    assert client.get("/api/me").status_code == 200
    assert other.get("/api/me").status_code == 401


def test_admin_manages_team_and_keeps_one_admin(admin):
    r = admin.post("/api/users", json={"email": "sara@firm.test", "name": "Sara", "role": "member", "password": PW}, headers=H)
    assert r.status_code == 201
    assert admin.post("/api/users", json={"email": "sara@firm.test", "name": "S", "role": "member", "password": PW}, headers=H).status_code == 409
    me = admin.get("/api/me").json()
    assert admin.patch(f"/api/users/{me['id']}", json={"role": "member"}, headers=H).status_code == 409
    uid = r.json()["id"]
    assert admin.patch(f"/api/users/{uid}", json={"active": False}, headers=H).json()["active"] is False


# ------------------------------------------------------------- won deals
def test_won_creates_client_policy_commission(admin):
    r = admin.post("/api/deals", json=deal_body(stage="won"), headers=H)
    assert r.status_code == 201, r.text
    assert r.json()["created"] == {"client": True, "policy": True, "commission": True, "referral": False}
    d = data(admin)
    [client], [policy], [comm] = d["clients"], d["policies"], d["commissions"]
    assert client["name"] == "Nile Steel Industries" and client["status"] == "Active"
    assert policy["endDate"] == "2027-11-30" and policy["premium"] == 1250000 and policy["commissionRate"] == 0.125
    assert policy["clientId"] == client["id"] and policy["renewalStatus"] == "NotStarted"
    assert comm["amount"] == 156250 and comm["dueDate"] == "2027-01-15" and comm["policyId"] == policy["id"]
    assert d["deals"][0]["clientId"] == client["id"] and d["deals"][0]["wonDate"] == today().isoformat()


def test_resaving_won_deal_is_idempotent(admin):
    deal = admin.post("/api/deals", json=deal_body(stage="won"), headers=H).json()["deal"]
    body = deal_body(stage="won", clientId=deal["clientId"], newClientName=None)
    r = admin.put(f"/api/deals/{deal['id']}", json=body, headers=H)
    assert r.json()["created"] is None
    d = data(admin)
    assert (len(d["clients"]), len(d["policies"]), len(d["commissions"])) == (1, 1, 1)


def test_moving_back_and_forth_does_not_duplicate(admin):
    deal = admin.post("/api/deals", json=deal_body(stage="won"), headers=H).json()["deal"]
    cid = deal["clientId"]
    admin.put(f"/api/deals/{deal['id']}", json=deal_body(stage="negotiation", clientId=cid, newClientName=None), headers=H)
    r = admin.put(f"/api/deals/{deal['id']}", json=deal_body(stage="won", clientId=cid, newClientName=None), headers=H)
    assert r.json()["created"] == {"client": False, "policy": False, "commission": False, "referral": False}
    assert len(data(admin)["policies"]) == 1


def test_same_client_name_is_reused(admin):
    admin.post("/api/deals", json=deal_body(stage="won"), headers=H)
    r = admin.post("/api/deals", json=deal_body(stage="won", title="Cyber", lob="Cyber", newClientName="  nile steel   INDUSTRIES ",
                                                 commissionRate=None, currency="USD", premium=30000), headers=H)
    assert r.json()["created"]["client"] is False
    d = data(admin)
    assert len(d["clients"]) == 1
    cyber = next(c for c in d["commissions"] if c["currency"] == "USD")
    assert cyber["rate"] == 0.10 and cyber["amount"] == 3000  # default rate


def test_validation(admin):
    assert admin.post("/api/deals", json=deal_body(lob="Space"), headers=H).status_code == 422
    assert admin.post("/api/deals", json=deal_body(newClientName=None), headers=H).status_code == 422
    assert admin.post("/api/deals", json=deal_body(endDate="2026-11-01"), headers=H).status_code == 422
    assert admin.post("/api/deals", json=deal_body(premium=-5), headers=H).status_code == 422
    assert admin.post("/api/deals", json=deal_body(unknown=1), headers=H).status_code == 422


def test_member_cannot_delete_won_deal(app, admin):
    deal = admin.post("/api/deals", json=deal_body(stage="won"), headers=H).json()["deal"]
    make_user(app, "m@firm.test", "member")
    m = TestClient(app)
    login(m, "m@firm.test")
    assert m.delete(f"/api/deals/{deal['id']}", headers=H).status_code == 403
    assert admin.delete(f"/api/deals/{deal['id']}", headers=H).status_code == 200
    assert len(data(admin)["policies"]) == 1  # policies are kept


# --------------------------------------------------------------- renewals
def seed_policy(app, days, **kw):
    with app.state.sessionmaker() as db:
        t = today()
        client, _ = svc.find_or_create_client(db, "Delta Foods", None)
        p = Policy(client_id=client.id, name=kw.pop("name", f"Delta – {days}d"), lob="Property All Risks", currency="EGP",
                   premium=400000, commission_rate=0.1, start_date=t - timedelta(days=300), end_date=t + timedelta(days=days),
                   won_date=t - timedelta(days=310), status=kw.pop("status", "Active"), renewal_status=kw.pop("renewal_status", "NotStarted"))
        db.add(p)
        db.commit()
        return p.id


def test_renewals_window_and_no_duplicates(app, admin):
    ids = {d: seed_policy(app, d) for d in (45, 60, 61, 0, -1)}
    seed_policy(app, 30, name="cancelled", status="Cancelled")
    seed_policy(app, 10, name="in progress", renewal_status="InProgress")
    r = admin.post("/api/jobs/renewals", headers=H).json()
    assert r == {"renewals_created": 3, "policies_expired": 1}
    d = data(admin)
    opened = {x["policyId"] for x in d["renewals"]}
    assert opened == {ids[45], ids[60], ids[0]}
    rdeals = [x for x in d["deals"] if x["kind"] == "renewal"]
    assert len(rdeals) == 3 and all(x["stage"] == "lead" for x in rdeals)
    assert admin.post("/api/jobs/renewals", headers=H).json()["renewals_created"] == 0
    assert len(data(admin)["renewals"]) == 3
    # the next day the 61-day policy enters the window: exactly one more
    with app.state.sessionmaker() as db:
        assert svc.run_renewals(db, TZ, on=today() + timedelta(days=1))["renewals_created"] == 1
    assert len(data(admin)["renewals"]) == 4


def test_renewal_unique_even_if_status_reset(app, admin):
    pid = seed_policy(app, 45)
    admin.post("/api/jobs/renewals", headers=H)
    admin.patch(f"/api/policies/{pid}", json={"renewalStatus": "NotStarted"}, headers=H)
    assert admin.post("/api/jobs/renewals", headers=H).json()["renewals_created"] == 0
    assert len(data(admin)["renewals"]) == 1


def test_winning_renewal_deal_renews_old_policy(app, admin):
    pid = seed_policy(app, 45)
    admin.post("/api/jobs/renewals", headers=H)
    rd = next(x for x in data(admin)["deals"] if x["kind"] == "renewal")
    body = {k: rd[k] for k in ("title", "clientId", "lob", "insurer", "premium", "currency", "sumInsured", "commissionRate",
                               "policyNumber", "startDate", "endDate", "notes")}
    body["commissionRate"] = 0.1
    r = admin.put(f"/api/deals/{rd['id']}", json={**body, "stage": "won"}, headers=H)
    assert r.json()["created"]["policy"] is True
    d = data(admin)
    old = next(p for p in d["policies"] if p["id"] == pid)
    new = next(p for p in d["policies"] if p["renewalOfId"] == pid)
    assert old["status"] == "Renewed" and old["renewalStatus"] == "Renewed"
    assert new["startDate"] == (today() + timedelta(days=46)).isoformat()
    assert d["renewals"][0]["status"] == "Bound"


def test_losing_renewal_deal(app, admin):
    pid = seed_policy(app, 45)
    admin.post("/api/jobs/renewals", headers=H)
    rd = next(x for x in data(admin)["deals"] if x["kind"] == "renewal")
    body = {k: rd[k] for k in ("title", "clientId", "lob", "insurer", "premium", "currency", "policyNumber", "startDate", "endDate", "notes")}
    admin.put(f"/api/deals/{rd['id']}", json={**body, "stage": "lost"}, headers=H)
    d = data(admin)
    assert next(p for p in d["policies"] if p["id"] == pid)["renewalStatus"] == "Lost"
    assert d["renewals"][0]["status"] == "Lost"


# ------------------------------------------------------------------- EOS
def test_eos_json_markdown_and_api_key(app, admin, client):
    admin.post("/api/deals", json=deal_body(stage="won"), headers=H)
    seed_policy(app, 20)
    r = admin.get("/api/reports/eos?format=json")
    rep = r.json()
    m = {x["key"]: x for x in rep["measurables"]}
    assert m["new_policies"]["actual"] == 1 and m["new_policies"]["status"] == "off_track"
    assert m["new_premium"]["actual"] == {"EGP": 1250000}
    assert m["urgent_renewals_not_started"]["actual"] == 1
    assert m["renewal_retention"]["status"] == "no_data"
    assert rep["period"]["days"] == 7
    md = admin.get("/api/reports/eos?format=markdown&days=30")
    assert md.headers["content-type"].startswith("text/markdown")
    assert md.text.startswith("# EOS Scorecard (30 days)")
    assert "| Measurable | Goal | Actual | Status |" in md.text
    anon = TestClient(app)
    assert anon.get("/api/reports/eos").status_code == 401
    assert anon.get("/api/reports/eos", headers={"X-Report-Key": "wrong"}).status_code == 401
    assert anon.get("/api/reports/eos?format=md", headers={"X-Report-Key": "report-key-123"}).status_code == 200


def test_settings_are_clamped_and_used(admin):
    r = admin.put("/api/settings", json={"renewal_window_days": 999, "default_commission_rate": 0.15}, headers=H).json()
    assert r["renewal_window_days"] == 180 and r["default_commission_rate"] == 0.15
    admin.post("/api/deals", json=deal_body(stage="won", commissionRate=None), headers=H)
    assert data(admin)["commissions"][0]["rate"] == 0.15


def test_export_and_health_and_headers(admin, client):
    admin.post("/api/deals", json=deal_body(stage="won"), headers=H)
    r = admin.get("/api/export")
    assert r.status_code == 200 and "attachment" in r.headers["content-disposition"]
    assert "password_hash" not in r.text and "passwordHash" not in r.text
    h = client.get("/healthz")
    assert h.json()["ok"] is True
    page = client.get("/")
    assert page.status_code == 200 and "Content-Security-Policy" in page.headers
    assert client.get("/static/app.js").status_code == 200
