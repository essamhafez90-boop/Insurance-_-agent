"""Referrers (introducers) who bring a client and earn a share of the commission."""
from datetime import timedelta

from riskdesk import services as svc
from riskdesk.models import Policy

from conftest import H, login, make_user
from test_api import TZ, data, deal_body, today


def add_referrer(c, **kw):
    body = {"name": "Ahmed (agent)", "phone": "+20 100 111 2222", "basis": "commission", "rate": 25}
    body.update(kw)
    r = c.post("/api/referrers", json=body, headers=H)
    assert r.status_code == 201, r.text
    return r.json()


def test_referrer_share_of_commission_on_won_deal(admin):
    ref = add_referrer(admin)
    assert ref["rate"] == 0.25
    r = admin.post("/api/deals", json=deal_body(stage="won", referrerId=ref["id"]), headers=H).json()
    assert r["created"]["referral"] is True
    d = data(admin)
    [payout] = d["payouts"]
    assert payout["referrerId"] == ref["id"] and payout["basis"] == "commission"
    assert payout["baseAmount"] == 156250 and payout["amount"] == 39062.5  # 25% of EGP 156,250
    assert payout["status"] == "Pending"
    client = d["clients"][0]
    assert client["referrerId"] == ref["id"]  # the introducer sticks to the client
    assert d["policies"][0]["referrerId"] == ref["id"]


def test_share_of_premium_and_deal_override(admin):
    ref = add_referrer(admin, basis="premium", rate=2)
    admin.post("/api/deals", json=deal_body(stage="won", referrerId=ref["id"], referralRate=1.5), headers=H)
    [payout] = data(admin)["payouts"]
    assert payout["rate"] == 0.015 and payout["amount"] == 18750  # 1.5% of premium 1,250,000


def test_next_deal_for_same_client_inherits_referrer(admin):
    ref = add_referrer(admin)
    first = admin.post("/api/deals", json=deal_body(stage="won", referrerId=ref["id"]), headers=H).json()["deal"]
    admin.post("/api/deals", json=deal_body(stage="won", title="Cyber", lob="Cyber", clientId=first["clientId"],
                                             newClientName=None, premium=200000), headers=H)
    payouts = data(admin)["payouts"]
    assert len(payouts) == 2 and all(p["referrerId"] == ref["id"] for p in payouts)


def test_payout_follows_commission_collection(admin):
    ref = add_referrer(admin)
    admin.post("/api/deals", json=deal_body(stage="won", referrerId=ref["id"]), headers=H)
    comm = data(admin)["commissions"][0]
    admin.patch(f"/api/commissions/{comm['id']}", json={"amount": 100000}, headers=H)
    assert data(admin)["payouts"][0]["amount"] == 25000  # recalculated while unpaid
    admin.patch(f"/api/commissions/{comm['id']}", json={"status": "Received"}, headers=H)
    p = data(admin)["payouts"][0]
    assert p["status"] == "Due"
    r = admin.patch(f"/api/payouts/{p['id']}", json={"status": "Paid"}, headers=H).json()
    assert r["status"] == "Paid" and r["paidDate"] == today().isoformat()
    admin.patch(f"/api/commissions/{comm['id']}", json={"amount": 50000}, headers=H)
    assert data(admin)["payouts"][0]["amount"] == 25000  # paid payouts are never changed


def test_written_off_commission_cancels_payout(admin):
    ref = add_referrer(admin)
    admin.post("/api/deals", json=deal_body(stage="won", referrerId=ref["id"]), headers=H)
    comm = data(admin)["commissions"][0]
    admin.patch(f"/api/commissions/{comm['id']}", json={"status": "WrittenOff"}, headers=H)
    assert data(admin)["payouts"][0]["status"] == "Cancelled"


def test_resaving_won_deal_does_not_duplicate_payout(admin):
    ref = add_referrer(admin)
    deal = admin.post("/api/deals", json=deal_body(stage="won", referrerId=ref["id"]), headers=H).json()["deal"]
    body = deal_body(stage="won", clientId=deal["clientId"], newClientName=None, referrerId=ref["id"])
    admin.put(f"/api/deals/{deal['id']}", json=body, headers=H)
    admin.put(f"/api/deals/{deal['id']}", json={**body, "stage": "negotiation"}, headers=H)
    admin.put(f"/api/deals/{deal['id']}", json=body, headers=H)
    assert len(data(admin)["payouts"]) == 1


def _renew(app, admin, include_renewals):
    ref = add_referrer(admin, includeRenewals=include_renewals)
    deal = admin.post("/api/deals", json=deal_body(stage="won", referrerId=ref["id"]), headers=H).json()["deal"]
    with app.state.sessionmaker() as db:  # pull the policy's expiry into the renewal window
        p = db.query(Policy).one()
        p.end_date = today() + timedelta(days=30)
        db.commit()
    admin.post("/api/jobs/renewals", headers=H)
    rd = next(x for x in data(admin)["deals"] if x["kind"] == "renewal")
    keys = ("title", "clientId", "lob", "insurer", "premium", "currency", "policyNumber", "startDate", "endDate", "notes", "referrerId")
    admin.put(f"/api/deals/{rd['id']}", json={**{k: rd[k] for k in keys}, "stage": "won"}, headers=H)
    return ref, rd, data(admin)["payouts"]


def test_renewal_pays_referrer_again_when_agreed(app, admin):
    ref, rd, payouts = _renew(app, admin, include_renewals=True)
    assert rd["referrerId"] == ref["id"]
    assert len(payouts) == 2


def test_renewal_without_referrer_when_not_agreed(app, admin):
    ref, rd, payouts = _renew(app, admin, include_renewals=False)
    assert rd["referrerId"] is None
    assert len(payouts) == 1


def test_eos_shows_net_commission_and_payouts_due(admin):
    ref = add_referrer(admin)
    admin.post("/api/deals", json=deal_body(stage="won", referrerId=ref["id"]), headers=H)
    comm = data(admin)["commissions"][0]
    admin.patch(f"/api/commissions/{comm['id']}", json={"status": "Received"}, headers=H)
    rep = admin.get("/api/reports/eos").json()
    m = {x["key"]: x for x in rep["measurables"]}
    assert m["new_net_commission"]["actual"] == {"EGP": 117187.5}  # 156,250 − 39,062.5
    assert m["referral_payouts_due"]["actual"] == 1
    assert any(i.startswith("Referral payout due") for i in rep["issues"])
    md = admin.get("/api/reports/eos?format=markdown").text
    assert "## Referral partners" in md


def test_referrer_rules(app, admin, client):
    assert admin.post("/api/referrers", json={"name": "X", "rate": 0}, headers=H).status_code == 422
    assert admin.post("/api/referrers", json={"name": "X", "rate": 10, "basis": "flat"}, headers=H).status_code == 422
    assert admin.post("/api/deals", json=deal_body(referrerId=999), headers=H).status_code == 422
    ref = add_referrer(admin)
    admin.post("/api/deals", json=deal_body(stage="won", referrerId=ref["id"]), headers=H)
    assert admin.delete(f"/api/referrers/{ref['id']}", headers=H).status_code == 409
    make_user(app, "v@firm.test", "viewer")
    from fastapi.testclient import TestClient
    v = TestClient(app)
    login(v, "v@firm.test")
    assert v.post("/api/referrers", json={"name": "Y", "rate": 10}, headers=H).status_code == 403


def test_old_database_gets_new_columns(tmp_path):
    import sqlite3
    from riskdesk.config import Settings
    from riskdesk.main import create_app
    db = tmp_path / "old.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE clients (id INTEGER PRIMARY KEY, name VARCHAR(200), name_key VARCHAR(200), industry VARCHAR(200), "
                "contact_name VARCHAR(200), email VARCHAR(254), phone VARCHAR(60), status VARCHAR(20), risk_notes TEXT, "
                "created_by_id INTEGER, created_at DATETIME)")
    con.commit()
    con.close()
    create_app(Settings(database_url=f"sqlite:///{db}", secret_key="x", renewal_job_enabled=False))
    cols = {r[1] for r in sqlite3.connect(db).execute("PRAGMA table_info(clients)")}
    assert "referrer_id" in cols
