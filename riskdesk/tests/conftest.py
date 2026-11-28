import os
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from riskdesk.config import Settings  # noqa: E402
from riskdesk.main import create_app  # noqa: E402
from riskdesk import api as api_module  # noqa: E402
from riskdesk.security import LoginThrottle  # noqa: E402

PW = "correct-horse-battery"
H = {"X-Requested-With": "riskdesk"}


@pytest.fixture
def app():
    api_module.throttle = LoginThrottle()
    url = os.environ.get("TEST_DATABASE_URL", "sqlite:///:memory:")
    if not url.startswith("sqlite"):  # fresh schema per test on a real server database
        from riskdesk.db import Base, make_engine
        eng = make_engine(url)
        Base.metadata.drop_all(eng)
        eng.dispose()
    return create_app(Settings(database_url=url, secret_key="test-secret", renewal_job_enabled=False,
                               report_api_key="report-key-123"))


@pytest.fixture
def client(app):
    with TestClient(app) as c:
        yield c


def make_user(app, email, role, name=None):
    from riskdesk.models import User
    from riskdesk.security import hash_password
    with app.state.sessionmaker() as db:
        u = User(email=email, name=name or email.split("@")[0], role=role, password_hash=hash_password(PW))
        db.add(u)
        db.commit()
        return u.id


def login(c, email):
    r = c.post("/api/auth/login", json={"email": email, "password": PW})
    assert r.status_code == 200, r.text
    return c


@pytest.fixture
def admin(app, client):
    make_user(app, "admin@firm.test", "admin", "Essam")
    return login(client, "admin@firm.test")
