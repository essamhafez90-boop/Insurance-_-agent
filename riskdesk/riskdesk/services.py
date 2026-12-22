"""Business rules. Everything that creates records is idempotent and backed by database unique constraints."""
from __future__ import annotations

import calendar
import re
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .models import (AppSetting, AuditEvent, Client, Commission, Deal, Policy, ReferralPayout, Referrer, Renewal,
                     Unit, UnitPeriod)

DEFAULT_SETTINGS = {
    "default_commission_rate": 0.10,
    "commission_due_days": 45,
    "renewal_window_days": 60,
    "renewal_urgent_days": 30,
    "goal_new_policies": 2,
    "goal_retention": 0.85,
}
SETTING_LIMITS = {
    "default_commission_rate": (0.0001, 1), "commission_due_days": (0, 365), "renewal_window_days": (15, 180),
    "renewal_urgent_days": (1, 120), "goal_new_policies": (0, 1000), "goal_retention": (0, 1),
}


# ------------------------------------------------------------------ helpers
def today(tz: str) -> date:
    return datetime.now(ZoneInfo(tz)).date()


def add_years(d: date, n: int) -> date:
    y = d.year + n
    return d.replace(year=y, day=min(d.day, calendar.monthrange(y, d.month)[1]))


def default_end(start: date) -> date:
    return add_years(start, 1) - timedelta(days=1)


def r2(x: float) -> float:
    return round((x or 0) + 0.0, 2)


def name_key(name: str) -> str:
    return re.sub(r"\s+", " ", (name or "").strip()).casefold()


def money(v: float, cur: str) -> str:
    return f"{cur} {v:,.0f}"


def money_map(m: dict[str, float]) -> str:
    parts = [money(v, c) for c, v in sorted(m.items()) if v]
    return " · ".join(parts) if parts else "0"


def sum_by(rows, field: str) -> dict[str, float]:
    out: dict[str, float] = {}
    for r in rows:
        out[r.currency] = r2(out.get(r.currency, 0) + (getattr(r, field) or 0))
    return out


def audit(db: Session, user_id: int | None, action: str, entity: str, entity_id: int | None, detail: str = "") -> None:
    db.add(AuditEvent(user_id=user_id, action=action, entity=entity, entity_id=entity_id, detail=detail[:500]))


def get_settings(db: Session) -> dict[str, float]:
    out = dict(DEFAULT_SETTINGS)
    for row in db.scalars(select(AppSetting)):
        if row.key in out:
            out[row.key] = row.value
    return out


def save_settings(db: Session, values: dict[str, float]) -> dict[str, float]:
    for key, val in values.items():
        if key not in DEFAULT_SETTINGS or val is None:
            continue
        lo, hi = SETTING_LIMITS[key]
        val = min(max(float(val), lo), hi)
        row = db.get(AppSetting, key)
        if row:
            row.value = val
        else:
            db.add(AppSetting(key=key, value=val))
    db.flush()
    return get_settings(db)


def find_or_create_client(db: Session, name: str, user_id: int | None) -> tuple[Client, bool]:
    key = name_key(name)
    existing = db.scalar(select(Client).where(Client.name_key == key))
    if existing:
        return existing, False
    client = Client(name=name.strip(), name_key=key, status="Active", created_by_id=user_id)
    db.add(client)
    try:
        with db.begin_nested():
            db.flush()
    except IntegrityError:  # someone created it a moment ago
        return db.scalar(select(Client).where(Client.name_key == key)), False
    return client, True


# --------------------------------------------------------------- won / lost
def process_won(db: Session, deal: Deal, user_id: int | None, tz: str) -> dict[str, bool]:
    """Deal is Won: create (or reuse) the client, then one policy and one commission for this deal."""
    st = get_settings(db)
    created = {"client": False, "policy": False, "commission": False, "referral": False}

    client = db.get(Client, deal.client_id) if deal.client_id else None
    if client is None:
        client, created["client"] = find_or_create_client(db, deal.new_client_name or deal.title, user_id)
        deal.client_id, deal.new_client_name = client.id, None
    elif client.status != "Active":
        client.status = "Active"

    # Referrer: the deal's own, else the one who introduced the client. The first introduction sticks to the client.
    if deal.referrer_id is None and client.referrer_id is not None and deal.kind != "renewal":
        deal.referrer_id = client.referrer_id
    if deal.referrer_id is not None and client.referrer_id is None:
        client.referrer_id = deal.referrer_id

    deal.won_date = deal.won_date or today(tz)
    start = deal.start_date or deal.won_date
    end = deal.end_date if deal.end_date and deal.end_date > start else default_end(start)
    rate = deal.commission_rate if deal.commission_rate is not None else st["default_commission_rate"]
    premium = deal.premium or 0

    policy = db.scalar(select(Policy).where(Policy.deal_id == deal.id))
    if policy is None:
        policy = Policy(deal_id=deal.id, client_id=client.id, name=f"{client.name} – {deal.lob} – {start.year}",
                        policy_number=deal.policy_number or "", lob=deal.lob, insurer=deal.insurer or "",
                        currency=deal.currency, premium=premium, sum_insured=deal.sum_insured, commission_rate=rate,
                        start_date=start, end_date=end, won_date=deal.won_date, status="Active",
                        renewal_status="NotStarted", renewal_of_id=deal.renewal_of_id, owner_id=deal.owner_id,
                        referrer_id=deal.referrer_id, referral_rate=deal.referral_rate)
        db.add(policy)
        try:
            with db.begin_nested():
                db.flush()
            created["policy"] = True
        except IntegrityError:
            policy = db.scalar(select(Policy).where(Policy.deal_id == deal.id))

    commission = db.scalar(select(Commission).where(Commission.deal_id == deal.id))
    if commission is None:
        commission = Commission(deal_id=deal.id, policy_id=policy.id, client_id=client.id,
                          name=f"Commission – {client.name} – {deal.lob} – {start.year}", currency=deal.currency,
                          premium=premium, rate=rate, amount=r2(premium * rate),
                          due_date=start + timedelta(days=int(st["commission_due_days"])), status="Expected")
        db.add(commission)
        try:
            with db.begin_nested():
                db.flush()
            created["commission"] = True
        except IntegrityError:
            commission = db.scalar(select(Commission).where(Commission.deal_id == deal.id))

    created["referral"] = create_referral_payout(db, deal, policy, commission, client) if deal.referrer_id else False

    if deal.kind == "renewal" and deal.renewal_of_id:
        old = db.get(Policy, deal.renewal_of_id)
        if old:
            old.status, old.renewal_status = "Renewed", "Renewed"
            ren = db.scalar(select(Renewal).where(Renewal.policy_id == old.id, Renewal.expiry_date == old.end_date))
            if ren:
                ren.status = "Bound"
    audit(db, user_id, "deal.won", "deal", deal.id,
          f"client={'new' if created['client'] else 'existing'} policy={created['policy']} commission={created['commission']}")
    return created


def referral_terms(db: Session, referrer_id: int | None, override_rate: float | None) -> tuple[Referrer | None, float | None]:
    ref = db.get(Referrer, referrer_id) if referrer_id else None
    if ref is None:
        return None, None
    return ref, override_rate if override_rate is not None else ref.rate


def payout_amounts(basis: str, rate: float, commission: Commission) -> tuple[float, float]:
    base = commission.amount if basis == "commission" else commission.premium
    return r2(base), r2(base * rate)


def create_referral_payout(db: Session, deal: Deal, policy: Policy, commission: Commission, client: Client) -> bool:
    """One payout per won deal for the referrer who brought the business."""
    if db.scalar(select(ReferralPayout.id).where(ReferralPayout.deal_id == deal.id)):
        return False
    ref, rate = referral_terms(db, deal.referrer_id, deal.referral_rate)
    if ref is None or not rate:
        return False
    base, amount = payout_amounts(ref.basis, rate, commission)
    payout = ReferralPayout(deal_id=deal.id, referrer_id=ref.id, policy_id=policy.id, commission_id=commission.id,
                            client_id=client.id, name=f"Referral – {ref.name} – {client.name} – {deal.lob}",
                            basis=ref.basis, rate=rate, base_amount=base, amount=amount, currency=commission.currency,
                            status="Due" if commission.status == "Received" else "Pending")
    db.add(payout)
    try:
        with db.begin_nested():
            db.flush()
    except IntegrityError:
        return False
    return True


def sync_payouts_with_commission(db: Session, commission: Commission) -> None:
    """The referrer is paid from what the broker actually collects: Received makes the payout Due,
    a written-off commission cancels it, and an amount change recalculates unpaid payouts."""
    for p in db.scalars(select(ReferralPayout).where(ReferralPayout.commission_id == commission.id)):
        if p.status in ("Pending", "Due"):
            p.base_amount, p.amount = payout_amounts(p.basis, p.rate, commission)
        if commission.status == "Received" and p.status == "Pending":
            p.status = "Due"
        elif commission.status == "WrittenOff" and p.status in ("Pending", "Due"):
            p.status = "Cancelled"
        elif commission.status in ("Expected", "Invoiced") and p.status == "Due":
            p.status = "Pending"


def process_lost(db: Session, deal: Deal, user_id: int | None) -> None:
    if deal.kind == "renewal" and deal.renewal_of_id:
        old = db.get(Policy, deal.renewal_of_id)
        if old:
            old.renewal_status = "Lost"
            ren = db.scalar(select(Renewal).where(Renewal.policy_id == old.id, Renewal.expiry_date == old.end_date))
            if ren:
                ren.status = "Lost"
    audit(db, user_id, "deal.lost", "deal", deal.id)


# ----------------------------------------------------------------- renewals
def run_renewals(db: Session, tz: str, on: date | None = None) -> dict[str, int]:
    """Daily job: open one renewal (record + deal) per active policy expiring within the window,
    and mark lapsed policies as Expired. Safe to run any number of times."""
    st = get_settings(db)
    t = on or today(tz)
    horizon = t + timedelta(days=int(st["renewal_window_days"]))
    created = expired = 0

    due = db.scalars(select(Policy).where(Policy.status == "Active", Policy.renewal_status == "NotStarted",
                                          Policy.end_date >= t, Policy.end_date <= horizon)).all()
    for p in due:
        if db.scalar(select(Renewal.id).where(Renewal.policy_id == p.id, Renewal.expiry_date == p.end_date)):
            p.renewal_status = "InProgress"
            continue
        start = p.end_date + timedelta(days=1)
        try:
            with db.begin_nested():
                deal = Deal(title=f"Renewal – {p.name}", kind="renewal", stage="lead", client_id=p.client_id, lob=p.lob,
                            insurer=p.insurer, premium=p.premium, currency=p.currency, sum_insured=p.sum_insured,
                            commission_rate=p.commission_rate, start_date=start, end_date=default_end(start),
                            renewal_of_id=p.id, owner_id=p.owner_id)
                if p.referrer_id:
                    ref = db.get(Referrer, p.referrer_id)
                    if ref and ref.include_renewals:
                        deal.referrer_id, deal.referral_rate = ref.id, p.referral_rate
                db.add(deal)
                db.flush()
                db.add(Renewal(policy_id=p.id, expiry_date=p.end_date, deal_id=deal.id,
                               days_at_creation=(p.end_date - t).days, status="Open"))
                db.flush()
            p.renewal_status = "InProgress"
            audit(db, None, "renewal.opened", "policy", p.id, f"expires {p.end_date.isoformat()}")
            created += 1
        except IntegrityError:  # another worker opened it at the same moment
            continue

    for p in db.scalars(select(Policy).where(Policy.status == "Active", Policy.end_date < t)):
        p.status = "Expired"  # renewal status is left as is: a late renewal can still be won
        expired += 1
    db.commit()
    return {"renewals_created": created, "policies_expired": expired}


# ---------------------------------------------------------------------- EOS
def compute_eos(db: Session, tz: str, days: int = 7, on: date | None = None) -> dict:
    st = get_settings(db)
    t = on or today(tz)
    days = max(1, min(int(days), 366))
    frm = t - timedelta(days=days - 1)
    policies = db.scalars(select(Policy)).all()
    comms = db.scalars(select(Commission)).all()
    payouts = db.scalars(select(ReferralPayout).where(ReferralPayout.status != "Cancelled")).all()
    open_deals = db.scalars(select(Deal).where(Deal.stage.notin_(["won", "lost"]))).all()

    new_biz = [p for p in policies if frm <= p.won_date <= t]
    new_ids = {p.id for p in new_biz}
    new_comms = [c for c in comms if c.policy_id in new_ids]
    new_payouts = [p for p in payouts if p.policy_id in new_ids]
    net_new = sum_by(new_comms, "amount")
    for cur, v in sum_by(new_payouts, "amount").items():
        net_new[cur] = r2(net_new.get(cur, 0) - v)
    payouts_due = [p for p in payouts if p.status == "Due"]
    units_active = db.scalars(select(Unit).where(Unit.status == "Active")).all()
    collected_periods = db.scalars(select(UnitPeriod).where(UnitPeriod.status == "Collected",
                                                            UnitPeriod.collected_date >= frm, UnitPeriod.collected_date <= t)).all()
    fees_collected = sum_by(collected_periods, "profit_amount")
    overdue_periods = db.scalars(select(UnitPeriod).where(UnitPeriod.status == "Expected", UnitPeriod.period_end < t)).all()
    payouts_pending = [p for p in payouts if p.status == "Pending"]
    window = sorted((p for p in policies if p.status == "Active" and 0 <= (p.end_date - t).days <= st["renewal_window_days"]),
                    key=lambda p: p.end_date)
    urgent = [p for p in window if (p.end_date - t).days <= st["renewal_urgent_days"] and p.renewal_status == "NotStarted"]
    outstanding = [c for c in comms if c.status in ("Expected", "Invoiced")]
    overdue = [c for c in outstanding if c.due_date < t]
    year_ago = t - timedelta(days=365)
    decided = [p for p in policies if year_ago <= p.end_date <= t + timedelta(days=int(st["renewal_window_days"]))
               and p.renewal_status in ("Renewed", "Lost")]
    retention = r2(sum(p.renewal_status == "Renewed" for p in decided) / len(decided)) if decided else None

    def m(key, label, op, goal, actual, display=None, goal_display=None):
        status = "info"
        if op and actual is None:
            status = "no_data"
        elif op == ">=":
            status = "on_track" if actual >= goal else "off_track"
        elif op == "<=":
            status = "on_track" if actual <= goal else "off_track"
        sym = {">=": "≥", "<=": "≤"}.get(op)
        return {"key": key, "label": label, "goal": f"{sym} {goal_display if goal_display is not None else goal}" if op else None,
                "actual": actual, "display": display if display is not None else str(actual if actual is not None else "—"),
                "status": status}

    goal_new = int(st["goal_new_policies"])
    measurables = [
        m("new_policies", "New policies bound", ">=", goal_new, len(new_biz)),
        m("new_premium", "New gross premium", None, None, sum_by(new_biz, "premium"), money_map(sum_by(new_biz, "premium"))),
        m("new_commission", "New commission booked", None, None, sum_by(new_comms, "amount"), money_map(sum_by(new_comms, "amount"))),
        m("new_net_commission", "New commission after referral shares", None, None, net_new, money_map(net_new)),
        m("referral_payouts_due", "Referral payouts due to referrers", None, None, len(payouts_due),
          f"{len(payouts_due)} — {money_map(sum_by(payouts_due, 'amount'))}" if payouts_due else "0"),
        m("units_managed", "Units under management", None, None, len(units_active)),
        m("management_fees_collected", "Management profit collected (after expenses)", None, None, fees_collected, money_map(fees_collected)),
        m("unit_periods_overdue", "Unit periods not collected after period end", "<=", 0, len(overdue_periods)),
        m("open_pipeline", "Open deals in pipeline", None, None, len(open_deals),
          f"{len(open_deals)} — {money_map(sum_by(open_deals, 'premium'))}" if open_deals else "0"),
        m("renewals_due", f"Renewals due ≤ {int(st['renewal_window_days'])} days", None, None, len(window)),
        m("urgent_renewals_not_started", f"Renewals ≤ {int(st['renewal_urgent_days'])} days not started", "<=", 0, len(urgent)),
        m("overdue_commissions", "Overdue commission receivables", "<=", 0, len(overdue)),
        m("renewal_retention", "Renewal retention (12 months)", ">=", st["goal_retention"], retention,
          "no data" if retention is None else f"{round(retention * 100)}%", f"{round(st['goal_retention'] * 100)}%"),
    ]
    issues = [f"Off track: {x['label']} — actual {x['display']}, goal {x['goal']}" for x in measurables if x["status"] == "off_track"]
    issues += [f"Renewal not started: {p.name} expires {p.end_date} ({(p.end_date - t).days} days)" for p in urgent]
    issues += [f"Commission overdue: {c.name} — {money(c.amount, c.currency)} due {c.due_date}" for c in overdue]
    issues += [f"Referral payout due: {p.name} — {money(p.amount, p.currency)}" for p in payouts_due]
    return {
        "report": "EOS Weekly Scorecard" if days == 7 else f"EOS Scorecard ({days} days)",
        "generatedAt": datetime.now(ZoneInfo(tz)).isoformat(timespec="seconds"),
        "period": {"from": frm.isoformat(), "to": t.isoformat(), "days": days, "timezone": tz},
        "measurables": measurables,
        "newBusiness": {"count": len(new_biz), "premiumByCurrency": sum_by(new_biz, "premium"),
                        "commissionByCurrency": sum_by(new_comms, "amount"),
                        "policies": [{"name": p.name, "policyNumber": p.policy_number or None, "lineOfBusiness": p.lob,
                                      "premium": p.premium, "currency": p.currency, "wonDate": p.won_date.isoformat()} for p in new_biz]},
        "renewals": {"dueWithinWindow": len(window), "urgentNotStarted": len(urgent), "retentionRate": retention,
                     "upcoming": [{"name": p.name, "endDate": p.end_date.isoformat(), "daysToExpiry": (p.end_date - t).days,
                                   "renewalStatus": p.renewal_status, "premium": p.premium, "currency": p.currency} for p in window]},
        "commissions": {"outstandingByCurrency": sum_by(outstanding, "amount"), "overdueCount": len(overdue),
                        "overdueByCurrency": sum_by(overdue, "amount")},
        "referrals": {"newPayoutsByCurrency": sum_by(new_payouts, "amount"), "netNewCommissionByCurrency": net_new,
                      "dueCount": len(payouts_due), "dueByCurrency": sum_by(payouts_due, "amount"),
                      "pendingByCurrency": sum_by(payouts_pending, "amount")},
        "issues": issues,
    }


def eos_markdown(r: dict) -> str:
    icon = {"on_track": "✅ on track", "off_track": "❌ off track", "no_data": "⚪ no data", "info": "ℹ️ info"}
    cell = lambda s: str("—" if s is None else s).replace("|", "/")  # noqa: E731
    out = [f"# {r['report']} — {r['period']['from']} to {r['period']['to']}", "", "## Scorecard", "",
           "| Measurable | Goal | Actual | Status |", "|---|---|---|---|"]
    out += [f"| {cell(m['label'])} | {cell(m['goal'])} | {cell(m['display'])} | {icon[m['status']]} |" for m in r["measurables"]]
    nb = r["newBusiness"]
    out += ["", f"## New business ({nb['count']})", ""]
    for p in nb["policies"]:
        number = f" ({p['policyNumber']})" if p["policyNumber"] else ""
        out.append(f"- {p['name']}{number} — {money(p['premium'], p['currency'])} — won {p['wonDate']}")
    if not nb["policies"]:
        out.append("- None this period")
    rn = r["renewals"]
    out += ["", f"## Renewals due ({rn['dueWithinWindow']})", ""]
    out += [f"- {p['name']} — expires {p['endDate']} ({p['daysToExpiry']} days) — {p['renewalStatus']}" for p in rn["upcoming"]] or ["- None"]
    c = r["commissions"]
    out += ["", "## Commissions", "", f"- Outstanding: {money_map(c['outstandingByCurrency'])}",
            f"- Overdue: {c['overdueCount']} ({money_map(c['overdueByCurrency'])})", "",
            "## Referral partners", "", f"- New referral shares this period: {money_map(r['referrals']['newPayoutsByCurrency'])}",
            f"- Net new commission after shares: {money_map(r['referrals']['netNewCommissionByCurrency'])}",
            f"- Due to referrers now: {r['referrals']['dueCount']} ({money_map(r['referrals']['dueByCurrency'])})",
            f"- Pending (waiting for our collection): {money_map(r['referrals']['pendingByCurrency'])}",
            "", f"## Issues (IDS) ({len(r['issues'])})", ""]
    out += [f"- {s}" for s in r["issues"]] or ["- No issues"]
    return "\n".join(out) + "\n"


# ------------------------------------------------------------ managed units
PERIOD_MONTHS = 3


def add_months(d: date, n: int) -> date:
    m = d.month - 1 + n
    y, m = d.year + m // 12, m % 12 + 1
    return date(y, m, min(d.day, calendar.monthrange(y, m)[1]))


def unit_referral_terms(db: Session, unit: Unit) -> tuple[Referrer | None, float | None]:
    return referral_terms(db, unit.referrer_id, unit.referral_rate)


def sync_unit(db: Session, unit: Unit, on: date) -> dict[str, int]:
    """Create every 3-month period that has started (up to `on`, and before the agreement ends), and the
    referrer's share for periods inside the referral window. Existing periods are never touched."""
    made = {"periods": 0, "payouts": 0}
    owner = db.get(Client, unit.owner_client_id)
    ref, rate = unit_referral_terms(db, unit)
    referral_until = add_months(unit.start_date, unit.referral_months or 0)
    i = 0
    while True:
        start = add_months(unit.start_date, i * PERIOD_MONTHS)
        if start > on or (unit.end_date and start > unit.end_date):
            break
        end = add_months(unit.start_date, (i + 1) * PERIOD_MONTHS) - timedelta(days=1)
        full_end = end
        if unit.end_date and end > unit.end_date:
            end = unit.end_date
        i += 1
        period = db.scalar(select(UnitPeriod).where(UnitPeriod.unit_id == unit.id, UnitPeriod.period_start == start))
        if period is None:
            # a period cut short by the end of the agreement is charged pro rata by day
            share = 1 if end == full_end else ((end - start).days + 1) / ((full_end - start).days + 1)
            rent = r2(unit.monthly_rent * PERIOD_MONTHS * share)
            period = UnitPeriod(unit_id=unit.id, period_start=start, period_end=end, rent_amount=rent,
                                fee_amount=r2(rent * unit.management_fee_rate), currency=unit.currency, status="Expected")
            db.add(period)
            try:
                with db.begin_nested():
                    db.flush()
                made["periods"] += 1
            except IntegrityError:
                period = db.scalar(select(UnitPeriod).where(UnitPeriod.unit_id == unit.id, UnitPeriod.period_start == start))
        if ref is None or not rate or start >= referral_until:
            continue
        if db.scalar(select(ReferralPayout.id).where(ReferralPayout.unit_period_id == period.id)):
            continue
        payout = ReferralPayout(unit_id=unit.id, unit_period_id=period.id, referrer_id=ref.id, client_id=owner.id if owner else None,
                                name=f"Referral – {ref.name} – {unit.name} – {start.isoformat()}", basis="management_fee",
                                rate=rate, base_amount=period.profit_amount, amount=r2(period.profit_amount * rate),
                                currency=period.currency, status="Due" if period.status == "Collected" else "Pending")
        db.add(payout)
        try:
            with db.begin_nested():
                db.flush()
            made["payouts"] += 1
        except IntegrityError:
            pass
    return made


def run_units(db: Session, tz: str, on: date | None = None) -> dict[str, int]:
    t = on or today(tz)
    total = {"periods": 0, "payouts": 0}
    for unit in db.scalars(select(Unit).where(Unit.status == "Active")):
        made = sync_unit(db, unit, t)
        total["periods"] += made["periods"]
        total["payouts"] += made["payouts"]
    db.commit()
    return total


def sync_payouts_with_period(db: Session, period: UnitPeriod) -> None:
    """Same rule as insurance commissions: the referrer is paid from what the company collected."""
    for p in db.scalars(select(ReferralPayout).where(ReferralPayout.unit_period_id == period.id)):
        if p.status in ("Pending", "Due"):
            p.base_amount, p.amount = period.profit_amount, r2(period.profit_amount * p.rate)
        if period.status == "Collected" and p.status == "Pending":
            p.status = "Due"
        elif period.status == "WrittenOff" and p.status in ("Pending", "Due"):
            p.status = "Cancelled"
        elif period.status == "Expected" and p.status == "Due":
            p.status = "Pending"
