"""Managed units: the referrer who brought the owner gets a share of the company's management profit,
every 3 months, for the first 3 years, after the company collects."""
from datetime import date, timedelta

from riskdesk import services as svc
from riskdesk.models import ReferralPayout, Unit, UnitPeriod
from sqlalchemy import func, select

from conftest import H
from test_api import TZ, data, today
from test_referrals import add_referrer


def unit_body(**kw):
    body = {"name": "Unit 12B – Zayed Towers", "newOwnerName": "Mona Owner", "address": "Sheikh Zayed", "unitType": "Apartment",
            "monthlyRent": 10000, "currency": "EGP", "managementFeeRate": 10, "startDate": today().isoformat()}
    body.update(kw)
    return body


def test_unit_creates_first_period_and_referrer_share(admin):
    ref = add_referrer(admin, name="Ahmed", rate=20)
    r = admin.post("/api/units", json=unit_body(referrerId=ref["id"]), headers=H)
    assert r.status_code == 201, r.text
    assert r.json()["created"] == {"periods": 1, "payouts": 1}
    d = data(admin)
    [period] = d["unitPeriods"]
    assert period["rentAmount"] == 30000 and period["feeAmount"] == 3000  # 3 months × 10,000, company keeps 10%
    assert period["periodEnd"] == (svc.add_months(today(), 3) - timedelta(days=1)).isoformat()
    [payout] = d["payouts"]
    assert payout["amount"] == 600 and payout["basis"] == "management_fee" and payout["status"] == "Pending"  # 20% of 3,000
    owner = next(c for c in d["clients"] if c["name"] == "Mona Owner")
    assert owner["referrerId"] == ref["id"] and d["units"][0]["ownerClientId"] == owner["id"]


def test_referrer_paid_for_three_years_only(app, admin):
    ref = add_referrer(admin, rate=20)
    admin.post("/api/units", json=unit_body(referrerId=ref["id"], startDate="2024-01-15"), headers=H)
    with app.state.sessionmaker() as db:
        svc.run_units(db, TZ, on=date(2027, 6, 1))
        periods = db.scalar(select(func.count(UnitPeriod.id)))
        payouts = db.scalars(select(ReferralPayout).order_by(ReferralPayout.id)).all()
        assert periods == 14  # Jan-2024 .. Apr-2027, every 3 months
        assert len(payouts) == 12  # 12 quarters = 36 months
        last = db.scalar(select(UnitPeriod).where(UnitPeriod.id == payouts[-1].unit_period_id))
        assert last.period_start == date(2026, 10, 15)
        # running again changes nothing
        assert svc.run_units(db, TZ, on=date(2027, 6, 1)) == {"periods": 0, "payouts": 0}


def test_share_due_after_collection_then_paid(admin):
    ref = add_referrer(admin, rate=20)
    admin.post("/api/units", json=unit_body(referrerId=ref["id"]), headers=H)
    period = data(admin)["unitPeriods"][0]
    # actual rent came in lower: profit and the referrer's share follow
    r = admin.patch(f"/api/unit-periods/{period['id']}", json={"rentAmount": 27000}, headers=H).json()
    assert r["feeAmount"] == 2700
    assert data(admin)["payouts"][0]["amount"] == 540
    admin.patch(f"/api/unit-periods/{period['id']}", json={"status": "Collected"}, headers=H)
    payout = data(admin)["payouts"][0]
    assert payout["status"] == "Due"
    paid = admin.patch(f"/api/payouts/{payout['id']}", json={"status": "Paid"}, headers=H).json()
    assert paid["status"] == "Paid" and paid["paidDate"] == today().isoformat()


def test_written_off_period_cancels_share(admin):
    ref = add_referrer(admin, rate=20)
    admin.post("/api/units", json=unit_body(referrerId=ref["id"]), headers=H)
    period = data(admin)["unitPeriods"][0]
    admin.patch(f"/api/unit-periods/{period['id']}", json={"status": "WrittenOff"}, headers=H)
    assert data(admin)["payouts"][0]["status"] == "Cancelled"


def test_unit_level_rate_and_months_override(app, admin):
    ref = add_referrer(admin, rate=20)
    admin.post("/api/units", json=unit_body(referrerId=ref["id"], referralRate=50, referralMonths=6, startDate="2025-01-01"), headers=H)
    with app.state.sessionmaker() as db:
        svc.run_units(db, TZ, on=date(2026, 1, 1))
        payouts = db.scalars(select(ReferralPayout)).all()
        assert len(payouts) == 2 and all(p.amount == 1500 for p in payouts)  # 50% of 3,000 for 6 months


def test_unit_without_referrer_has_no_payouts(admin):
    admin.post("/api/units", json=unit_body(), headers=H)
    d = data(admin)
    assert len(d["unitPeriods"]) == 1 and d["payouts"] == []


def test_agreement_end_stops_periods_and_prorates(app, admin):
    r = admin.post("/api/units", json=unit_body(startDate="2025-01-01", endDate="2025-05-31", status="Active"), headers=H)
    with app.state.sessionmaker() as db:
        svc.run_units(db, TZ, on=date(2026, 1, 1))
        periods = db.scalars(select(UnitPeriod).order_by(UnitPeriod.period_start)).all()
        assert [p.period_start for p in periods] == [date(2025, 1, 1), date(2025, 4, 1)]
        assert periods[1].period_end == date(2025, 5, 31)
        assert periods[1].rent_amount == round(30000 * 61 / 91, 2)  # April + May of a 91-day period


def test_ended_unit_stops_generating(app, admin):
    unit = admin.post("/api/units", json=unit_body(startDate="2025-01-01"), headers=H).json()["unit"]
    admin.put(f"/api/units/{unit['id']}", json=unit_body(startDate="2025-01-01", status="Ended", ownerClientId=unit["ownerClientId"],
                                                          newOwnerName=None), headers=H)
    with app.state.sessionmaker() as db:
        before = db.scalar(select(func.count(UnitPeriod.id)))
        svc.run_units(db, TZ, on=date(2027, 1, 1))
        assert db.scalar(select(func.count(UnitPeriod.id))) == before


def test_unit_validation_and_delete(admin):
    assert admin.post("/api/units", json=unit_body(newOwnerName=None), headers=H).status_code == 422
    assert admin.post("/api/units", json=unit_body(endDate="2020-01-01"), headers=H).status_code == 422
    assert admin.post("/api/units", json=unit_body(monthlyRent=0), headers=H).status_code == 422
    unit = admin.post("/api/units", json=unit_body(), headers=H).json()["unit"]
    period = data(admin)["unitPeriods"][0]
    admin.patch(f"/api/unit-periods/{period['id']}", json={"status": "Collected"}, headers=H)
    assert admin.delete(f"/api/units/{unit['id']}", headers=H).status_code == 409


def test_eos_counts_units_and_profit(admin):
    ref = add_referrer(admin, rate=20)
    admin.post("/api/units", json=unit_body(referrerId=ref["id"]), headers=H)
    period = data(admin)["unitPeriods"][0]
    admin.patch(f"/api/unit-periods/{period['id']}", json={"status": "Collected"}, headers=H)
    m = {x["key"]: x for x in admin.get("/api/reports/eos").json()["measurables"]}
    assert m["units_managed"]["actual"] == 1
    assert m["management_fees_collected"]["actual"] == {"EGP": 3000}
    assert m["referral_payouts_due"]["actual"] == 1


def test_expenses_reduce_profit_and_referrer_share(admin):
    ref = add_referrer(admin, rate=20)
    admin.post("/api/units", json=unit_body(referrerId=ref["id"]), headers=H)
    period = data(admin)["unitPeriods"][0]
    r = admin.patch(f"/api/unit-periods/{period['id']}", json={"expensesAmount": 1000, "expensesNote": "AC maintenance"}, headers=H).json()
    assert r["feeAmount"] == 3000 and r["expensesAmount"] == 1000 and r["profitAmount"] == 2000
    payout = data(admin)["payouts"][0]
    assert payout["baseAmount"] == 2000 and payout["amount"] == 400  # 20% of (3,000 − 1,000)
    admin.patch(f"/api/unit-periods/{period['id']}", json={"status": "Collected"}, headers=H)
    m = {x["key"]: x for x in admin.get("/api/reports/eos").json()["measurables"]}
    assert m["management_fees_collected"]["actual"] == {"EGP": 2000}


def test_expenses_above_profit_mean_no_share(admin):
    ref = add_referrer(admin, rate=20)
    admin.post("/api/units", json=unit_body(referrerId=ref["id"]), headers=H)
    period = data(admin)["unitPeriods"][0]
    r = admin.patch(f"/api/unit-periods/{period['id']}", json={"expensesAmount": 5000}, headers=H).json()
    assert r["profitAmount"] == 0
    assert data(admin)["payouts"][0]["amount"] == 0


def test_paid_share_not_changed_by_later_expenses(admin):
    ref = add_referrer(admin, rate=20)
    admin.post("/api/units", json=unit_body(referrerId=ref["id"]), headers=H)
    period = data(admin)["unitPeriods"][0]
    admin.patch(f"/api/unit-periods/{period['id']}", json={"status": "Collected"}, headers=H)
    payout = data(admin)["payouts"][0]
    admin.patch(f"/api/payouts/{payout['id']}", json={"status": "Paid"}, headers=H)
    admin.patch(f"/api/unit-periods/{period['id']}", json={"expensesAmount": 1000}, headers=H)
    assert data(admin)["payouts"][0]["amount"] == 600


def test_old_unit_periods_table_gets_expense_columns(tmp_path):
    import sqlite3
    from riskdesk.config import Settings
    from riskdesk.main import create_app
    db = tmp_path / "old.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE unit_periods (id INTEGER PRIMARY KEY, unit_id INTEGER, period_start DATE, period_end DATE, "
                "rent_amount FLOAT, fee_amount FLOAT, currency VARCHAR(3), status VARCHAR(20), collected_date DATE, created_at DATETIME)")
    con.execute("INSERT INTO unit_periods (unit_id, period_start, period_end, rent_amount, fee_amount, currency, status) "
                "VALUES (1, '2026-01-01', '2026-03-31', 30000, 3000, 'EGP', 'Expected')")
    con.commit()
    con.close()
    create_app(Settings(database_url=f"sqlite:///{db}", secret_key="x", renewal_job_enabled=False))
    row = sqlite3.connect(db).execute("SELECT expenses_amount, expenses_note FROM unit_periods").fetchone()
    assert row == (0, "")
