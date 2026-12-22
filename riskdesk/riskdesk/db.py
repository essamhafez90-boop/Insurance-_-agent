from __future__ import annotations

from pathlib import Path

from sqlalchemy import create_engine, event
from sqlalchemy.orm import DeclarativeBase, sessionmaker


class Base(DeclarativeBase):
    pass


def make_engine(url: str):
    if url.startswith("sqlite:///") and not url.startswith("sqlite:///:memory:"):
        Path(url.removeprefix("sqlite:///")).parent.mkdir(parents=True, exist_ok=True)
    kwargs = {"future": True, "pool_pre_ping": True}
    if url.startswith("sqlite"):
        kwargs["connect_args"] = {"check_same_thread": False}
        if ":memory:" in url:
            from sqlalchemy.pool import StaticPool
            kwargs["poolclass"] = StaticPool
    if url.startswith("postgresql://"):
        url = url.replace("postgresql://", "postgresql+psycopg://", 1)
    engine = create_engine(url, **kwargs)
    if url.startswith("sqlite"):
        @event.listens_for(engine, "connect")
        def _pragmas(conn, _):  # pragma: no cover - trivial
            cur = conn.cursor()
            cur.execute("PRAGMA foreign_keys=ON")
            cur.execute("PRAGMA journal_mode=WAL")
            cur.close()
    return engine


def make_sessionmaker(engine):
    return sessionmaker(bind=engine, expire_on_commit=False, future=True)


# Columns added after the first release. create_all() makes new tables but never alters existing ones,
# so add these (all nullable) when an older database is opened.
ADDED_COLUMNS = {
    "clients": {"referrer_id": "INTEGER REFERENCES referrers(id) ON DELETE SET NULL"},
    "deals": {"referrer_id": "INTEGER REFERENCES referrers(id) ON DELETE SET NULL", "referral_rate": "FLOAT"},
    "policies": {"referrer_id": "INTEGER REFERENCES referrers(id) ON DELETE SET NULL", "referral_rate": "FLOAT"},
    "unit_periods": {"expenses_amount": "FLOAT NOT NULL DEFAULT 0", "expenses_note": "VARCHAR(500) NOT NULL DEFAULT ''"},
    "referral_payouts": {"unit_id": "INTEGER REFERENCES units(id) ON DELETE SET NULL",
                         "unit_period_id": "INTEGER REFERENCES unit_periods(id) ON DELETE SET NULL"},
}
# Unique rules that ALTER TABLE ADD COLUMN cannot carry; created as indexes (no-op when already there).
ADDED_UNIQUE_INDEXES = {"uq_payout_unit_period": ("referral_payouts", "unit_period_id")}


def upgrade_schema(engine) -> list[str]:
    from sqlalchemy import inspect, text
    added = []
    insp = inspect(engine)
    with engine.begin() as conn:
        for table, cols in ADDED_COLUMNS.items():
            if not insp.has_table(table):
                continue
            have = {c["name"] for c in insp.get_columns(table)}
            for name, ddl in cols.items():
                if name not in have:
                    conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {name} {ddl}"))
                    added.append(f"{table}.{name}")
        for idx, (table, col) in ADDED_UNIQUE_INDEXES.items():
            if insp.has_table(table):
                conn.execute(text(f"CREATE UNIQUE INDEX IF NOT EXISTS {idx} ON {table} ({col})"))
    return added
