from datetime import date

from riskdesk import services as svc
from riskdesk.config import Settings
from riskdesk.main import create_app, seconds_until
from riskdesk.models import Commission, Deal, Policy
from sqlalchemy import func, select


def test_dates():
    assert svc.default_end(date(2026, 12, 1)) == date(2027, 11, 30)
    assert svc.default_end(date(2028, 2, 29)) == date(2029, 2, 27)
    assert svc.name_key("  Nile   Steel ") == svc.name_key("nile steel")


def test_process_won_twice_is_safe():
    app = create_app(Settings(database_url="sqlite:///:memory:", secret_key="x", renewal_job_enabled=False))
    with app.state.sessionmaker() as db:
        deal = Deal(title="T", new_client_name="ACME", lob="Cyber", premium=1000, currency="USD", stage="won")
        db.add(deal)
        db.flush()
        a = svc.process_won(db, deal, None, "Africa/Cairo")
        b = svc.process_won(db, deal, None, "Africa/Cairo")
        db.commit()
        assert a == {"client": True, "policy": True, "commission": True, "referral": False}
        assert b == {"client": False, "policy": False, "commission": False, "referral": False}
        assert db.scalar(select(func.count(Policy.id))) == 1
        assert db.scalar(select(func.count(Commission.id))) == 1


def test_seconds_until_is_within_a_day():
    s = seconds_until("08:15", "Africa/Cairo")
    assert 0 < s <= 86400
