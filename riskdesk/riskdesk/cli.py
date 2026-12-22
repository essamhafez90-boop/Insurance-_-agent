"""Admin commands:
    python -m riskdesk.cli create-admin --email you@firm.com --name "Name"   (asks for the password)
    python -m riskdesk.cli run-renewals
"""
from __future__ import annotations

import argparse
import getpass
import json
import sys

from sqlalchemy import select

from . import services as svc
from .config import Settings
from .db import Base, make_engine, make_sessionmaker
from .models import User
from .security import MIN_PASSWORD, hash_password


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="riskdesk")
    sub = ap.add_subparsers(dest="cmd", required=True)
    ca = sub.add_parser("create-admin", help="create an admin user (or reset an existing user to admin)")
    ca.add_argument("--email", required=True)
    ca.add_argument("--name", default="Admin")
    sub.add_parser("run-renewals", help="open due renewals now")
    args = ap.parse_args(argv)

    s = Settings()
    engine = make_engine(s.database_url)
    Base.metadata.create_all(engine)
    sm = make_sessionmaker(engine)
    with sm() as db:
        if args.cmd == "create-admin":
            pw = getpass.getpass("Password: ")
            if len(pw) < MIN_PASSWORD:
                print(f"password must be at least {MIN_PASSWORD} characters", file=sys.stderr)
                return 2
            u = db.scalar(select(User).where(User.email == args.email.lower()))
            if u:
                u.role, u.active, u.password_hash = "admin", True, hash_password(pw)
                u.session_version += 1
            else:
                db.add(User(email=args.email.lower(), name=args.name, role="admin", password_hash=hash_password(pw)))
            db.commit()
            print(f"admin ready: {args.email.lower()}")
        elif args.cmd == "run-renewals":
            print(json.dumps({**svc.run_renewals(db, s.timezone), "units": svc.run_units(db, s.timezone)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
