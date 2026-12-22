"""Database tables. Uniqueness that protects against duplicates lives here, in the database itself:
one policy and one commission per deal, one renewal per (policy, expiry date), one client per name."""
from __future__ import annotations

from datetime import date, datetime, timezone

from sqlalchemy import (Boolean, Date, DateTime, Float, ForeignKey, Integer, String, Text, UniqueConstraint)
from sqlalchemy.orm import Mapped, mapped_column

from .db import Base

LINES_OF_BUSINESS = [
    "Property All Risks", "Business Interruption", "Engineering", "Liability", "Product Liability",
    "Environmental Liability", "Cyber", "D&O", "Professional Indemnity", "Marine", "Political Violence",
    "Event Cancellation", "Trade Credit", "Medical", "Motor", "Other",
]
CURRENCIES = ["EGP", "USD", "EUR"]
STAGES = ["lead", "quote", "negotiation", "won", "lost"]
ROLES = ["admin", "member", "viewer"]
POLICY_STATUSES = ["Active", "Expired", "Cancelled", "Renewed"]
RENEWAL_STATUSES = ["NotStarted", "InProgress", "Renewed", "Lost"]
COMMISSION_STATUSES = ["Expected", "Invoiced", "Received", "WrittenOff"]
CLIENT_STATUSES = ["Prospect", "Active", "Lapsed"]
REFERRAL_BASES = ["commission", "premium"]  # share of the broker's commission, or a % of the premium
UNIT_STATUSES = ["Active", "Ended"]
PERIOD_STATUSES = ["Expected", "Collected", "WrittenOff"]
PAYOUT_STATUSES = ["Pending", "Due", "Paid", "Cancelled"]


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String(254), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(120))
    password_hash: Mapped[str] = mapped_column(String(300))
    role: Mapped[str] = mapped_column(String(20), default="member")
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    session_version: Mapped[int] = mapped_column(Integer, default=1)  # bump to sign the user out everywhere
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Client(Base):
    __tablename__ = "clients"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    name_key: Mapped[str] = mapped_column(String(200), unique=True, index=True)  # normalized, for dedup
    industry: Mapped[str] = mapped_column(String(200), default="")
    contact_name: Mapped[str] = mapped_column(String(200), default="")
    email: Mapped[str] = mapped_column(String(254), default="")
    phone: Mapped[str] = mapped_column(String(60), default="")
    status: Mapped[str] = mapped_column(String(20), default="Prospect")
    risk_notes: Mapped[str] = mapped_column(Text, default="")
    # The referrer (introducer) who brought this client; new deals for the client default to them.
    referrer_id: Mapped[int | None] = mapped_column(ForeignKey("referrers.id", ondelete="SET NULL"), nullable=True)
    created_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Deal(Base):
    __tablename__ = "deals"
    id: Mapped[int] = mapped_column(primary_key=True)
    title: Mapped[str] = mapped_column(String(250))
    kind: Mapped[str] = mapped_column(String(20), default="new")  # new | renewal
    stage: Mapped[str] = mapped_column(String(20), default="lead", index=True)
    client_id: Mapped[int | None] = mapped_column(ForeignKey("clients.id", ondelete="SET NULL"), nullable=True, index=True)
    new_client_name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    lob: Mapped[str] = mapped_column(String(60), default="Other")
    insurer: Mapped[str] = mapped_column(String(200), default="")
    premium: Mapped[float] = mapped_column(Float, default=0)
    currency: Mapped[str] = mapped_column(String(3), default="EGP")
    sum_insured: Mapped[float | None] = mapped_column(Float, nullable=True)
    commission_rate: Mapped[float | None] = mapped_column(Float, nullable=True)  # fraction: 0.125 = 12.5%
    policy_number: Mapped[str] = mapped_column(String(100), default="")
    start_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    end_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    won_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    notes: Mapped[str] = mapped_column(Text, default="")
    # deals <-> policies reference each other; this side is added after both tables exist.
    renewal_of_id: Mapped[int | None] = mapped_column(
        ForeignKey("policies.id", ondelete="SET NULL", use_alter=True, name="fk_deals_renewal_of_policy"), nullable=True)
    owner_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    referrer_id: Mapped[int | None] = mapped_column(ForeignKey("referrers.id", ondelete="SET NULL"), nullable=True)
    referral_rate: Mapped[float | None] = mapped_column(Float, nullable=True)  # overrides the referrer's default rate
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)


class Policy(Base):
    __tablename__ = "policies"
    id: Mapped[int] = mapped_column(primary_key=True)
    deal_id: Mapped[int | None] = mapped_column(ForeignKey("deals.id", ondelete="SET NULL"), unique=True, nullable=True)
    client_id: Mapped[int | None] = mapped_column(ForeignKey("clients.id", ondelete="SET NULL"), nullable=True, index=True)
    name: Mapped[str] = mapped_column(String(300))
    policy_number: Mapped[str] = mapped_column(String(100), default="")
    lob: Mapped[str] = mapped_column(String(60))
    insurer: Mapped[str] = mapped_column(String(200), default="")
    currency: Mapped[str] = mapped_column(String(3))
    premium: Mapped[float] = mapped_column(Float, default=0)
    sum_insured: Mapped[float | None] = mapped_column(Float, nullable=True)
    commission_rate: Mapped[float] = mapped_column(Float)
    start_date: Mapped[date] = mapped_column(Date)
    end_date: Mapped[date] = mapped_column(Date, index=True)
    won_date: Mapped[date] = mapped_column(Date)
    status: Mapped[str] = mapped_column(String(20), default="Active", index=True)
    renewal_status: Mapped[str] = mapped_column(String(20), default="NotStarted")
    renewal_of_id: Mapped[int | None] = mapped_column(ForeignKey("policies.id", ondelete="SET NULL"), nullable=True)
    owner_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    referrer_id: Mapped[int | None] = mapped_column(ForeignKey("referrers.id", ondelete="SET NULL"), nullable=True)
    referral_rate: Mapped[float | None] = mapped_column(Float, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Commission(Base):
    __tablename__ = "commissions"
    id: Mapped[int] = mapped_column(primary_key=True)
    deal_id: Mapped[int | None] = mapped_column(ForeignKey("deals.id", ondelete="SET NULL"), unique=True, nullable=True)
    policy_id: Mapped[int | None] = mapped_column(ForeignKey("policies.id", ondelete="SET NULL"), nullable=True, index=True)
    client_id: Mapped[int | None] = mapped_column(ForeignKey("clients.id", ondelete="SET NULL"), nullable=True)
    name: Mapped[str] = mapped_column(String(300))
    currency: Mapped[str] = mapped_column(String(3))
    premium: Mapped[float] = mapped_column(Float, default=0)
    rate: Mapped[float] = mapped_column(Float)
    amount: Mapped[float] = mapped_column(Float)
    due_date: Mapped[date] = mapped_column(Date)
    status: Mapped[str] = mapped_column(String(20), default="Expected")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Referrer(Base):
    """An outside intermediary (introducer / sub-agent) who brings clients and earns a share."""
    __tablename__ = "referrers"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    phone: Mapped[str] = mapped_column(String(60), default="")
    email: Mapped[str] = mapped_column(String(254), default="")
    basis: Mapped[str] = mapped_column(String(20), default="commission")  # commission | premium
    rate: Mapped[float] = mapped_column(Float, default=0.2)  # fraction of the basis: 0.2 = 20%
    include_renewals: Mapped[bool] = mapped_column(Boolean, default=True)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    notes: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Unit(Base):
    """A property unit the company manages for its owner. The company keeps a share of the rent
    (its management profit); a referrer who brought the owner earns part of that share for a limited time."""
    __tablename__ = "units"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    owner_client_id: Mapped[int] = mapped_column(ForeignKey("clients.id", ondelete="RESTRICT"), index=True)
    address: Mapped[str] = mapped_column(String(300), default="")
    unit_type: Mapped[str] = mapped_column(String(60), default="")
    monthly_rent: Mapped[float] = mapped_column(Float)
    currency: Mapped[str] = mapped_column(String(3), default="EGP")
    management_fee_rate: Mapped[float] = mapped_column(Float)  # company's share of the rent, from the owner
    start_date: Mapped[date] = mapped_column(Date)  # management agreement start; periods run every 3 months from here
    end_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    status: Mapped[str] = mapped_column(String(20), default="Active")
    referrer_id: Mapped[int | None] = mapped_column(ForeignKey("referrers.id", ondelete="SET NULL"), nullable=True)
    referral_rate: Mapped[float | None] = mapped_column(Float, nullable=True)  # referrer's share of the company's profit
    referral_months: Mapped[int] = mapped_column(Integer, default=36)
    notes: Mapped[str] = mapped_column(Text, default="")
    owner_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class UnitPeriod(Base):
    """One 3-month period of a managed unit: rent, the company's profit from it, and whether it was collected."""
    __tablename__ = "unit_periods"
    __table_args__ = (UniqueConstraint("unit_id", "period_start", name="uq_unit_period"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    unit_id: Mapped[int] = mapped_column(ForeignKey("units.id", ondelete="CASCADE"), index=True)
    period_start: Mapped[date] = mapped_column(Date)
    period_end: Mapped[date] = mapped_column(Date)
    rent_amount: Mapped[float] = mapped_column(Float)
    fee_amount: Mapped[float] = mapped_column(Float)  # the company's share of the rent, taken from the owner
    expenses_amount: Mapped[float] = mapped_column(Float, default=0)  # costs the company bore for the unit this period
    expenses_note: Mapped[str] = mapped_column(String(500), default="")
    currency: Mapped[str] = mapped_column(String(3))
    status: Mapped[str] = mapped_column(String(20), default="Expected")
    collected_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    @property
    def profit_amount(self) -> float:
        """The company's net profit from the unit for the period: its share minus its expenses (never below 0)."""
        return round(max((self.fee_amount or 0) - (self.expenses_amount or 0), 0), 2)


class ReferralPayout(Base):
    """What the company owes a referrer: either for one won insurance deal, or for one 3-month period of a
    managed unit. Pending until the company collects its own money, then Due, then Paid.
    One per deal and one per unit period (database-enforced)."""
    __tablename__ = "referral_payouts"
    id: Mapped[int] = mapped_column(primary_key=True)
    deal_id: Mapped[int | None] = mapped_column(ForeignKey("deals.id", ondelete="SET NULL"), unique=True, nullable=True)
    unit_id: Mapped[int | None] = mapped_column(ForeignKey("units.id", ondelete="SET NULL"), nullable=True, index=True)
    unit_period_id: Mapped[int | None] = mapped_column(ForeignKey("unit_periods.id", ondelete="SET NULL"), unique=True, nullable=True)
    referrer_id: Mapped[int] = mapped_column(ForeignKey("referrers.id", ondelete="RESTRICT"), index=True)
    policy_id: Mapped[int | None] = mapped_column(ForeignKey("policies.id", ondelete="SET NULL"), nullable=True)
    commission_id: Mapped[int | None] = mapped_column(ForeignKey("commissions.id", ondelete="SET NULL"), nullable=True, index=True)
    client_id: Mapped[int | None] = mapped_column(ForeignKey("clients.id", ondelete="SET NULL"), nullable=True)
    name: Mapped[str] = mapped_column(String(300))
    basis: Mapped[str] = mapped_column(String(20))
    rate: Mapped[float] = mapped_column(Float)
    base_amount: Mapped[float] = mapped_column(Float)
    amount: Mapped[float] = mapped_column(Float)
    currency: Mapped[str] = mapped_column(String(3))
    status: Mapped[str] = mapped_column(String(20), default="Pending")
    paid_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Renewal(Base):
    __tablename__ = "renewals"
    __table_args__ = (UniqueConstraint("policy_id", "expiry_date", name="uq_renewal_policy_expiry"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    policy_id: Mapped[int] = mapped_column(ForeignKey("policies.id", ondelete="CASCADE"))
    expiry_date: Mapped[date] = mapped_column(Date)
    deal_id: Mapped[int | None] = mapped_column(ForeignKey("deals.id", ondelete="SET NULL"), nullable=True)
    days_at_creation: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(20), default="Open")  # Open | Bound | Lost
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class AppSetting(Base):
    __tablename__ = "settings"
    key: Mapped[str] = mapped_column(String(60), primary_key=True)
    value: Mapped[float] = mapped_column(Float)


class AuditEvent(Base):
    __tablename__ = "audit_events"
    id: Mapped[int] = mapped_column(primary_key=True)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    action: Mapped[str] = mapped_column(String(60))
    entity: Mapped[str] = mapped_column(String(30))
    entity_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    detail: Mapped[str] = mapped_column(String(500), default="")
