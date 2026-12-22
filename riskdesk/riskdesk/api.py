"""JSON API used by the web app (and by automation for reports)."""
from __future__ import annotations

import hmac
from datetime import date

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse, PlainTextResponse
from typing import Annotated

from pydantic import AfterValidator, BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from . import services as svc
from .models import (CLIENT_STATUSES, COMMISSION_STATUSES, CURRENCIES, LINES_OF_BUSINESS, PAYOUT_STATUSES,
                     PERIOD_STATUSES, POLICY_STATUSES, REFERRAL_BASES, RENEWAL_STATUSES, ROLES, STAGES, UNIT_STATUSES,
                     AuditEvent, Client, Commission, Deal, Policy, ReferralPayout, Referrer, Renewal, Unit, UnitPeriod, User)
from .security import (LoginThrottle, check_password_strength, current_user, get_db, hash_password, require,
                       verify_password)

router = APIRouter(prefix="/api")
throttle = LoginThrottle()


class In(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


def _choice(value, allowed, field):
    if value is not None and value not in allowed:
        raise ValueError(f"{field} must be one of: {', '.join(allowed)}")
    return value


def choice(allowed, field):
    return AfterValidator(lambda v: _choice(v, allowed, field))


def _rate(v):
    if v is None:
        return None
    if v <= 0:
        raise ValueError("commission rate must be positive")
    return round(v / 100, 6) if v >= 1 else v  # 12.5 means 12.5%


# ------------------------------------------------------------- serializers
def d(v: date | None) -> str | None:
    return v.isoformat() if v else None


def user_out(u: User, full: bool) -> dict:
    out = {"id": u.id, "name": u.name, "role": u.role, "active": u.active}
    if full:
        out["email"] = u.email
    return out


def client_out(c: Client) -> dict:
    return {"id": c.id, "name": c.name, "industry": c.industry, "contactName": c.contact_name, "email": c.email,
            "phone": c.phone, "status": c.status, "riskNotes": c.risk_notes, "referrerId": c.referrer_id}


def deal_out(x: Deal) -> dict:
    return {"id": x.id, "title": x.title, "kind": x.kind, "stage": x.stage, "clientId": x.client_id,
            "newClientName": x.new_client_name, "lob": x.lob, "insurer": x.insurer, "premium": x.premium,
            "currency": x.currency, "sumInsured": x.sum_insured, "commissionRate": x.commission_rate,
            "policyNumber": x.policy_number, "startDate": d(x.start_date), "endDate": d(x.end_date),
            "wonDate": d(x.won_date), "notes": x.notes, "renewalOfId": x.renewal_of_id, "ownerId": x.owner_id,
            "referrerId": x.referrer_id, "referralRate": x.referral_rate,
            "updatedAt": x.updated_at.isoformat() if x.updated_at else None}


def policy_out(p: Policy) -> dict:
    return {"id": p.id, "dealId": p.deal_id, "clientId": p.client_id, "name": p.name, "policyNumber": p.policy_number,
            "lob": p.lob, "insurer": p.insurer, "currency": p.currency, "premium": p.premium, "sumInsured": p.sum_insured,
            "commissionRate": p.commission_rate, "startDate": d(p.start_date), "endDate": d(p.end_date),
            "wonDate": d(p.won_date), "status": p.status, "renewalStatus": p.renewal_status,
            "renewalOfId": p.renewal_of_id, "ownerId": p.owner_id, "referrerId": p.referrer_id}


def commission_out(c: Commission) -> dict:
    return {"id": c.id, "dealId": c.deal_id, "policyId": c.policy_id, "clientId": c.client_id, "name": c.name,
            "currency": c.currency, "premium": c.premium, "rate": c.rate, "amount": c.amount,
            "dueDate": d(c.due_date), "status": c.status}


def referrer_out(r: Referrer) -> dict:
    return {"id": r.id, "name": r.name, "phone": r.phone, "email": r.email, "basis": r.basis, "rate": r.rate,
            "includeRenewals": r.include_renewals, "active": r.active, "notes": r.notes}


def payout_out(p: ReferralPayout) -> dict:
    return {"id": p.id, "dealId": p.deal_id, "unitId": p.unit_id, "unitPeriodId": p.unit_period_id,
            "referrerId": p.referrer_id, "policyId": p.policy_id,
            "commissionId": p.commission_id, "clientId": p.client_id, "name": p.name, "basis": p.basis, "rate": p.rate,
            "baseAmount": p.base_amount, "amount": p.amount, "currency": p.currency, "status": p.status,
            "paidDate": d(p.paid_date)}


def unit_out(u: Unit) -> dict:
    return {"id": u.id, "name": u.name, "ownerClientId": u.owner_client_id, "address": u.address, "unitType": u.unit_type,
            "monthlyRent": u.monthly_rent, "currency": u.currency, "managementFeeRate": u.management_fee_rate,
            "startDate": d(u.start_date), "endDate": d(u.end_date), "status": u.status, "referrerId": u.referrer_id,
            "referralRate": u.referral_rate, "referralMonths": u.referral_months, "notes": u.notes, "ownerId": u.owner_id}


def period_out(p: UnitPeriod) -> dict:
    return {"id": p.id, "unitId": p.unit_id, "periodStart": d(p.period_start), "periodEnd": d(p.period_end),
            "rentAmount": p.rent_amount, "feeAmount": p.fee_amount, "expensesAmount": p.expenses_amount,
            "expensesNote": p.expenses_note, "profitAmount": p.profit_amount, "currency": p.currency, "status": p.status,
            "collectedDate": d(p.collected_date)}


def renewal_out(r: Renewal) -> dict:
    return {"id": r.id, "policyId": r.policy_id, "expiryDate": d(r.expiry_date), "dealId": r.deal_id,
            "daysAtCreation": r.days_at_creation, "status": r.status}


def tz(request: Request) -> str:
    return request.app.state.settings.timezone


# ----------------------------------------------------------- setup & auth
class SetupIn(In):
    email: str = Field(min_length=3, max_length=254)
    name: str = Field(min_length=1, max_length=120)
    password: str


class LoginIn(In):
    email: str = Field(max_length=254)
    password: str = Field(max_length=500)


@router.get("/setup")
def setup_status(db: Session = Depends(get_db)):
    return {"needsSetup": db.scalar(select(func.count(User.id))) == 0}


@router.post("/setup", status_code=201)
def setup(body: SetupIn, request: Request, db: Session = Depends(get_db)):
    if db.scalar(select(func.count(User.id))):
        raise HTTPException(status.HTTP_409_CONFLICT, "Setup is already complete")
    check_password_strength(body.password)
    u = User(email=body.email.lower(), name=body.name, password_hash=hash_password(body.password), role="admin")
    db.add(u)
    db.commit()
    request.session["auth"] = {"uid": u.id, "sv": u.session_version}
    return user_out(u, True)


@router.post("/auth/login")
def login(body: LoginIn, request: Request, db: Session = Depends(get_db)):
    key = f"{request.client.host if request.client else '-'}|{body.email.lower()}"
    throttle.check(key)
    u = db.scalar(select(User).where(User.email == body.email.lower()))
    if not u or not u.active or not verify_password(body.password, u.password_hash):
        throttle.fail(key)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Wrong email or password")
    throttle.reset(key)
    request.session.clear()
    request.session["auth"] = {"uid": u.id, "sv": u.session_version}
    return user_out(u, True)


@router.post("/auth/logout")
def logout(request: Request):
    request.session.clear()
    return {"ok": True}


@router.get("/me")
def me(user: User = Depends(current_user)):
    return user_out(user, True)


class PasswordIn(In):
    current: str
    new: str


@router.post("/me/password")
def change_password(body: PasswordIn, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    u = db.get(User, user.id)
    if not verify_password(body.current, u.password_hash):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Current password is wrong")
    check_password_strength(body.new)
    u.password_hash = hash_password(body.new)
    u.session_version += 1  # sign out other devices
    db.commit()
    request.session["auth"] = {"uid": u.id, "sv": u.session_version}
    return {"ok": True}


# ------------------------------------------------------------------- users
class UserIn(In):
    email: str = Field(min_length=3, max_length=254)
    name: str = Field(min_length=1, max_length=120)
    role: Annotated[str, choice(ROLES, "role")] = "member"
    password: str


class UserPatch(In):
    name: str | None = Field(default=None, max_length=120)
    role: Annotated[str | None, choice(ROLES, "role")] = None
    active: bool | None = None
    password: str | None = None


@router.get("/users")
def list_users(user: User = Depends(require("admin")), db: Session = Depends(get_db)):
    return [user_out(u, True) for u in db.scalars(select(User).order_by(User.name))]


@router.post("/users", status_code=201)
def create_user(body: UserIn, admin: User = Depends(require("admin")), db: Session = Depends(get_db)):
    check_password_strength(body.password)
    if db.scalar(select(User).where(User.email == body.email.lower())):
        raise HTTPException(status.HTTP_409_CONFLICT, "A user with this email already exists")
    u = User(email=body.email.lower(), name=body.name, role=body.role, password_hash=hash_password(body.password))
    db.add(u)
    db.flush()
    svc.audit(db, admin.id, "user.created", "user", u.id, body.role)
    db.commit()
    return user_out(u, True)


@router.patch("/users/{uid}")
def update_user(uid: int, body: UserPatch, admin: User = Depends(require("admin")), db: Session = Depends(get_db)):
    u = db.get(User, uid)
    if not u:
        raise HTTPException(404, "User not found")
    demoting = (body.role and body.role != "admin") or body.active is False
    if u.role == "admin" and demoting:
        admins = db.scalar(select(func.count(User.id)).where(User.role == "admin", User.active.is_(True)))
        if admins <= 1:
            raise HTTPException(status.HTTP_409_CONFLICT, "Keep at least one active admin")
    if body.name is not None:
        u.name = body.name
    if body.role is not None:
        u.role = body.role
    if body.active is not None:
        u.active = body.active
        if not body.active:
            u.session_version += 1
    if body.password:
        check_password_strength(body.password)
        u.password_hash = hash_password(body.password)
        u.session_version += 1
    svc.audit(db, admin.id, "user.updated", "user", u.id, ",".join(k for k, v in body.model_dump().items() if v is not None and k != "password"))
    db.commit()
    return user_out(u, True)


# -------------------------------------------------------------------- data
@router.get("/data")
def all_data(request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    full = user.role == "admin"
    events = db.scalars(select(AuditEvent).order_by(AuditEvent.at.desc()).limit(40)).all()
    return {
        "me": user_out(user, True),
        "today": svc.today(tz(request)).isoformat(),
        "settings": svc.get_settings(db),
        "options": {"lobs": LINES_OF_BUSINESS, "currencies": CURRENCIES, "stages": STAGES},
        "referrers": [referrer_out(r) for r in db.scalars(select(Referrer).order_by(Referrer.name))],
        "payouts": [payout_out(p) for p in db.scalars(select(ReferralPayout).order_by(ReferralPayout.created_at.desc()))],
        "units": [unit_out(u) for u in db.scalars(select(Unit).order_by(Unit.name))],
        "unitPeriods": [period_out(p) for p in db.scalars(select(UnitPeriod).order_by(UnitPeriod.unit_id, UnitPeriod.period_start))],
        "users": [user_out(u, full) for u in db.scalars(select(User).order_by(User.name))],
        "clients": [client_out(c) for c in db.scalars(select(Client).order_by(Client.name))],
        "deals": [deal_out(x) for x in db.scalars(select(Deal).order_by(Deal.updated_at.desc()))],
        "policies": [policy_out(p) for p in db.scalars(select(Policy).order_by(Policy.end_date))],
        "commissions": [commission_out(c) for c in db.scalars(select(Commission).order_by(Commission.due_date))],
        "renewals": [renewal_out(r) for r in db.scalars(select(Renewal))],
        "activity": [{"at": e.at.isoformat(), "userId": e.user_id, "action": e.action, "entity": e.entity,
                      "entityId": e.entity_id, "detail": e.detail} for e in events],
    }


# ----------------------------------------------------------------- clients
class ClientIn(In):
    name: str = Field(min_length=1, max_length=200)
    industry: str = Field(default="", max_length=200)
    contactName: str = Field(default="", max_length=200)
    email: str = Field(default="", max_length=254)
    phone: str = Field(default="", max_length=60)
    status: Annotated[str, choice(CLIENT_STATUSES, "status")] = "Prospect"
    riskNotes: str = Field(default="", max_length=20000)
    referrerId: int | None = None


def _check_referrer(db: Session, rid: int | None) -> None:
    if rid is not None and not db.get(Referrer, rid):
        raise HTTPException(422, "Unknown referrer")


def _apply_client(c: Client, b: ClientIn) -> None:
    c.name, c.name_key = b.name, svc.name_key(b.name)
    c.industry, c.contact_name, c.email, c.phone = b.industry, b.contactName, b.email, b.phone
    c.status, c.risk_notes, c.referrer_id = b.status, b.riskNotes, b.referrerId


@router.post("/clients", status_code=201)
def create_client(body: ClientIn, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    if db.scalar(select(Client).where(Client.name_key == svc.name_key(body.name))):
        raise HTTPException(status.HTTP_409_CONFLICT, "A client with this name already exists")
    _check_referrer(db, body.referrerId)
    c = Client(created_by_id=user.id)
    _apply_client(c, body)
    db.add(c)
    db.flush()
    svc.audit(db, user.id, "client.created", "client", c.id, c.name)
    db.commit()
    return client_out(c)


@router.put("/clients/{cid}")
def update_client(cid: int, body: ClientIn, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    c = db.get(Client, cid)
    if not c:
        raise HTTPException(404, "Client not found")
    other = db.scalar(select(Client).where(Client.name_key == svc.name_key(body.name), Client.id != cid))
    if other:
        raise HTTPException(status.HTTP_409_CONFLICT, "A client with this name already exists")
    _check_referrer(db, body.referrerId)
    _apply_client(c, body)
    svc.audit(db, user.id, "client.updated", "client", c.id, c.name)
    db.commit()
    return client_out(c)


@router.delete("/clients/{cid}")
def delete_client(cid: int, user: User = Depends(require("admin")), db: Session = Depends(get_db)):
    c = db.get(Client, cid)
    if not c:
        raise HTTPException(404, "Client not found")
    if db.scalar(select(func.count(Policy.id)).where(Policy.client_id == cid)):
        raise HTTPException(status.HTTP_409_CONFLICT, "This client has policies and cannot be deleted")
    svc.audit(db, user.id, "client.deleted", "client", cid, c.name)
    db.delete(c)
    db.commit()
    return {"ok": True}


# ------------------------------------------------------------------- deals
class DealIn(In):
    title: str = Field(min_length=1, max_length=250)
    clientId: int | None = None
    newClientName: str | None = Field(default=None, max_length=200)
    lob: Annotated[str, choice(LINES_OF_BUSINESS, "lob")] = "Other"
    insurer: str = Field(default="", max_length=200)
    premium: float = Field(default=0, ge=0)
    currency: Annotated[str, choice(CURRENCIES, "currency")] = "EGP"
    sumInsured: float | None = Field(default=None, ge=0)
    commissionRate: Annotated[float | None, AfterValidator(_rate)] = None
    policyNumber: str = Field(default="", max_length=100)
    startDate: date | None = None
    endDate: date | None = None
    stage: Annotated[str, choice(STAGES, "stage")] = "lead"
    notes: str = Field(default="", max_length=20000)
    ownerId: int | None = None
    referrerId: int | None = None
    referralRate: Annotated[float | None, AfterValidator(_rate)] = None


def _apply_deal(x: Deal, b: DealIn, db: Session) -> None:
    if b.clientId is not None and not db.get(Client, b.clientId):
        raise HTTPException(422, "Unknown client")
    if b.clientId is None and not (b.newClientName or "").strip():
        raise HTTPException(422, "Choose a client or type the new client's name")
    if b.startDate and b.endDate and b.endDate <= b.startDate:
        raise HTTPException(422, "End date must be after start date")
    if b.ownerId is not None and not db.get(User, b.ownerId):
        raise HTTPException(422, "Unknown owner")
    _check_referrer(db, b.referrerId)
    x.title, x.client_id = b.title, b.clientId
    x.new_client_name = None if b.clientId else b.newClientName
    x.lob, x.insurer, x.premium, x.currency = b.lob, b.insurer, b.premium, b.currency
    x.sum_insured, x.commission_rate, x.policy_number = b.sumInsured, b.commissionRate, b.policyNumber
    x.start_date, x.end_date, x.notes = b.startDate, b.endDate, b.notes
    x.referrer_id, x.referral_rate = b.referrerId, b.referralRate
    if b.ownerId is not None:
        x.owner_id = b.ownerId


def _transition(x: Deal, new_stage: str, user: User, db: Session, request: Request) -> dict | None:
    old, x.stage = x.stage, new_stage
    if new_stage == "won" and old != "won":
        return svc.process_won(db, x, user.id, tz(request))
    if new_stage == "lost" and old != "lost":
        svc.process_lost(db, x, user.id)
    return None


@router.post("/deals", status_code=201)
def create_deal(body: DealIn, request: Request, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    x = Deal(kind="new", stage="lead", owner_id=user.id)
    _apply_deal(x, body, db)
    db.add(x)
    db.flush()
    svc.audit(db, user.id, "deal.created", "deal", x.id, x.title)
    created = _transition(x, body.stage, user, db, request)
    db.commit()
    return {"deal": deal_out(x), "created": created}


@router.put("/deals/{did}")
def update_deal(did: int, body: DealIn, request: Request, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    x = db.get(Deal, did)
    if not x:
        raise HTTPException(404, "Deal not found")
    _apply_deal(x, body, db)
    created = _transition(x, body.stage, user, db, request)
    svc.audit(db, user.id, "deal.updated", "deal", x.id, f"stage={x.stage}")
    db.commit()
    return {"deal": deal_out(x), "created": created}


@router.delete("/deals/{did}")
def delete_deal(did: int, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    x = db.get(Deal, did)
    if not x:
        raise HTTPException(404, "Deal not found")
    if x.stage == "won" and user.role != "admin":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only an admin can delete a won deal")
    svc.audit(db, user.id, "deal.deleted", "deal", did, x.title)
    db.delete(x)
    db.commit()
    return {"ok": True}


# ---------------------------------------------------------------- policies
class PolicyPatch(In):
    policyNumber: str | None = Field(default=None, max_length=100)
    insurer: str | None = Field(default=None, max_length=200)
    status: Annotated[str | None, choice(POLICY_STATUSES, "status")] = None
    renewalStatus: Annotated[str | None, choice(RENEWAL_STATUSES, "renewalStatus")] = None
    startDate: date | None = None
    endDate: date | None = None


@router.patch("/policies/{pid}")
def update_policy(pid: int, body: PolicyPatch, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    p = db.get(Policy, pid)
    if not p:
        raise HTTPException(404, "Policy not found")
    start, end = body.startDate or p.start_date, body.endDate or p.end_date
    if end <= start:
        raise HTTPException(422, "End date must be after start date")
    for attr, val in (("policy_number", body.policyNumber), ("insurer", body.insurer), ("status", body.status),
                      ("renewal_status", body.renewalStatus)):
        if val is not None:
            setattr(p, attr, val)
    p.start_date, p.end_date = start, end
    svc.audit(db, user.id, "policy.updated", "policy", p.id)
    db.commit()
    return policy_out(p)


class CommissionPatch(In):
    status: Annotated[str | None, choice(COMMISSION_STATUSES, "status")] = None
    dueDate: date | None = None
    amount: float | None = Field(default=None, ge=0)


@router.patch("/commissions/{cid}")
def update_commission(cid: int, body: CommissionPatch, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    c = db.get(Commission, cid)
    if not c:
        raise HTTPException(404, "Commission not found")
    if body.status is not None:
        c.status = body.status
    if body.dueDate is not None:
        c.due_date = body.dueDate
    if body.amount is not None:
        c.amount = svc.r2(body.amount)
    svc.sync_payouts_with_commission(db, c)
    svc.audit(db, user.id, "commission.updated", "commission", c.id, c.status)
    db.commit()
    return commission_out(c)


# --------------------------------------------------------------- referrers
class ReferrerIn(In):
    name: str = Field(min_length=1, max_length=200)
    phone: str = Field(default="", max_length=60)
    email: str = Field(default="", max_length=254)
    basis: Annotated[str, choice(REFERRAL_BASES, "basis")] = "commission"
    rate: Annotated[float, Field(gt=0), AfterValidator(_rate)]
    includeRenewals: bool = True
    active: bool = True
    notes: str = Field(default="", max_length=20000)


def _apply_referrer(r: Referrer, b: ReferrerIn) -> None:
    r.name, r.phone, r.email, r.basis, r.rate = b.name, b.phone, b.email, b.basis, b.rate
    r.include_renewals, r.active, r.notes = b.includeRenewals, b.active, b.notes


@router.post("/referrers", status_code=201)
def create_referrer(body: ReferrerIn, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    r = Referrer()
    _apply_referrer(r, body)
    db.add(r)
    db.flush()
    svc.audit(db, user.id, "referrer.created", "referrer", r.id, r.name)
    db.commit()
    return referrer_out(r)


@router.put("/referrers/{rid}")
def update_referrer(rid: int, body: ReferrerIn, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    r = db.get(Referrer, rid)
    if not r:
        raise HTTPException(404, "Referrer not found")
    _apply_referrer(r, body)  # payouts already created keep the terms they were created with
    svc.audit(db, user.id, "referrer.updated", "referrer", r.id, r.name)
    db.commit()
    return referrer_out(r)


@router.delete("/referrers/{rid}")
def delete_referrer(rid: int, user: User = Depends(require("admin")), db: Session = Depends(get_db)):
    r = db.get(Referrer, rid)
    if not r:
        raise HTTPException(404, "Referrer not found")
    if db.scalar(select(func.count(ReferralPayout.id)).where(ReferralPayout.referrer_id == rid)):
        raise HTTPException(status.HTTP_409_CONFLICT, "This referrer has payouts; deactivate them instead")
    svc.audit(db, user.id, "referrer.deleted", "referrer", rid, r.name)
    db.delete(r)
    db.commit()
    return {"ok": True}


class PayoutPatch(In):
    status: Annotated[str | None, choice(PAYOUT_STATUSES, "status")] = None
    paidDate: date | None = None
    amount: float | None = Field(default=None, ge=0)


@router.patch("/payouts/{pid}")
def update_payout(pid: int, body: PayoutPatch, request: Request, user: User = Depends(require("member")),
                  db: Session = Depends(get_db)):
    p = db.get(ReferralPayout, pid)
    if not p:
        raise HTTPException(404, "Payout not found")
    if body.amount is not None:
        p.amount = svc.r2(body.amount)
    if body.status is not None:
        p.status = body.status
        if body.status != "Paid":
            p.paid_date = None
        elif not p.paid_date:
            p.paid_date = body.paidDate or svc.today(tz(request))
    if body.paidDate is not None and p.status == "Paid":
        p.paid_date = body.paidDate
    svc.audit(db, user.id, "payout.updated", "payout", p.id, p.status)
    db.commit()
    return payout_out(p)


# ------------------------------------------------------------------- units
class UnitIn(In):
    name: str = Field(min_length=1, max_length=200)
    ownerClientId: int | None = None
    newOwnerName: str | None = Field(default=None, max_length=200)
    address: str = Field(default="", max_length=300)
    unitType: str = Field(default="", max_length=60)
    monthlyRent: float = Field(gt=0)
    currency: Annotated[str, choice(CURRENCIES, "currency")] = "EGP"
    managementFeeRate: Annotated[float, Field(gt=0), AfterValidator(_rate)]
    startDate: date
    endDate: date | None = None
    status: Annotated[str, choice(UNIT_STATUSES, "status")] = "Active"
    referrerId: int | None = None
    referralRate: Annotated[float | None, AfterValidator(_rate)] = None
    referralMonths: int = Field(default=36, ge=0, le=240)
    notes: str = Field(default="", max_length=20000)


def _apply_unit(u: Unit, b: UnitIn, db: Session, user: User) -> None:
    if b.endDate and b.endDate <= b.startDate:
        raise HTTPException(422, "End date must be after start date")
    _check_referrer(db, b.referrerId)
    if b.ownerClientId is not None:
        owner = db.get(Client, b.ownerClientId)
        if not owner:
            raise HTTPException(422, "Unknown owner")
    elif (b.newOwnerName or "").strip():
        owner, _ = svc.find_or_create_client(db, b.newOwnerName, user.id)
    else:
        raise HTTPException(422, "Choose the unit owner or type the new owner's name")
    if b.referrerId and owner.referrer_id is None:
        owner.referrer_id = b.referrerId  # the owner is remembered as this referrer's client
    u.name, u.owner_client_id, u.address, u.unit_type = b.name, owner.id, b.address, b.unitType
    u.monthly_rent, u.currency, u.management_fee_rate = b.monthlyRent, b.currency, b.managementFeeRate
    u.start_date, u.end_date, u.status, u.notes = b.startDate, b.endDate, b.status, b.notes
    u.referrer_id, u.referral_rate, u.referral_months = b.referrerId, b.referralRate, b.referralMonths


@router.post("/units", status_code=201)
def create_unit(body: UnitIn, request: Request, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    u = Unit(owner_id=user.id)
    _apply_unit(u, body, db, user)
    db.add(u)
    db.flush()
    made = svc.sync_unit(db, u, svc.today(tz(request))) if u.status == "Active" else {"periods": 0, "payouts": 0}
    svc.audit(db, user.id, "unit.created", "unit", u.id, u.name)
    db.commit()
    return {"unit": unit_out(u), "created": made}


@router.put("/units/{uid}")
def update_unit(uid: int, body: UnitIn, request: Request, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    u = db.get(Unit, uid)
    if not u:
        raise HTTPException(404, "Unit not found")
    _apply_unit(u, body, db, user)  # periods and payouts already created keep their amounts
    made = svc.sync_unit(db, u, svc.today(tz(request))) if u.status == "Active" else {"periods": 0, "payouts": 0}
    svc.audit(db, user.id, "unit.updated", "unit", u.id, u.name)
    db.commit()
    return {"unit": unit_out(u), "created": made}


@router.delete("/units/{uid}")
def delete_unit(uid: int, user: User = Depends(require("admin")), db: Session = Depends(get_db)):
    u = db.get(Unit, uid)
    if not u:
        raise HTTPException(404, "Unit not found")
    if db.scalar(select(func.count(UnitPeriod.id)).where(UnitPeriod.unit_id == uid, UnitPeriod.status == "Collected")):
        raise HTTPException(status.HTTP_409_CONFLICT, "This unit has collected periods; set it to Ended instead")
    for p in db.scalars(select(ReferralPayout).where(ReferralPayout.unit_id == uid)):
        db.delete(p)
    svc.audit(db, user.id, "unit.deleted", "unit", uid, u.name)
    db.delete(u)
    db.commit()
    return {"ok": True}


class PeriodPatch(In):
    rentAmount: float | None = Field(default=None, ge=0)
    feeAmount: float | None = Field(default=None, ge=0)
    expensesAmount: float | None = Field(default=None, ge=0)
    expensesNote: str | None = Field(default=None, max_length=500)
    status: Annotated[str | None, choice(PERIOD_STATUSES, "status")] = None
    collectedDate: date | None = None


@router.patch("/unit-periods/{pid}")
def update_period(pid: int, body: PeriodPatch, request: Request, user: User = Depends(require("member")),
                  db: Session = Depends(get_db)):
    p = db.get(UnitPeriod, pid)
    if not p:
        raise HTTPException(404, "Period not found")
    if body.rentAmount is not None:
        p.rent_amount = svc.r2(body.rentAmount)
        if body.feeAmount is None:  # keep the agreed share unless the profit is given explicitly
            unit = db.get(Unit, p.unit_id)
            p.fee_amount = svc.r2(p.rent_amount * unit.management_fee_rate)
    if body.feeAmount is not None:
        p.fee_amount = svc.r2(body.feeAmount)
    if body.expensesAmount is not None:
        p.expenses_amount = svc.r2(body.expensesAmount)
    if body.expensesNote is not None:
        p.expenses_note = body.expensesNote
    if body.status is not None:
        p.status = body.status
        if body.status != "Collected":
            p.collected_date = None
        elif not p.collected_date:
            p.collected_date = body.collectedDate or svc.today(tz(request))
    if body.collectedDate is not None and p.status == "Collected":
        p.collected_date = body.collectedDate
    svc.sync_payouts_with_period(db, p)
    svc.audit(db, user.id, "period.updated", "unit", p.unit_id, f"{p.period_start} {p.status}")
    db.commit()
    return period_out(p)


@router.post("/jobs/units")
def run_units(request: Request, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    return svc.run_units(db, tz(request))


# ---------------------------------------------------------------- settings
class SettingsIn(In):
    default_commission_rate: float | None = None
    commission_due_days: float | None = None
    renewal_window_days: float | None = None
    renewal_urgent_days: float | None = None
    goal_new_policies: float | None = None
    goal_retention: float | None = None


@router.put("/settings")
def put_settings(body: SettingsIn, user: User = Depends(require("admin")), db: Session = Depends(get_db)):
    out = svc.save_settings(db, body.model_dump())
    svc.audit(db, user.id, "settings.updated", "settings", None)
    db.commit()
    return out


# ------------------------------------------------------------- jobs/report
@router.post("/jobs/renewals")
def run_renewals(request: Request, user: User = Depends(require("member")), db: Session = Depends(get_db)):
    return svc.run_renewals(db, tz(request))


def report_access(request: Request, db: Session = Depends(get_db)) -> None:
    key = request.app.state.settings.report_api_key
    given = request.headers.get("x-report-key")
    if key and given and hmac.compare_digest(key, given):
        return
    current_user(request, db)


@router.get("/reports/eos", dependencies=[Depends(report_access)])
def eos_report(request: Request, format: str = Query("json", pattern="^(json|markdown|md)$"),
               days: int = Query(7, ge=1, le=366), db: Session = Depends(get_db)):
    report = svc.compute_eos(db, tz(request), days)
    if format in ("markdown", "md"):
        return PlainTextResponse(svc.eos_markdown(report), media_type="text/markdown; charset=utf-8")
    return JSONResponse(report)


@router.get("/export")
def export_all(request: Request, user: User = Depends(require("admin")), db: Session = Depends(get_db)):
    data = all_data(request, user, db)
    data.pop("me")
    data["users"] = [user_out(u, True) for u in db.scalars(select(User))]
    return JSONResponse(data, headers={"Content-Disposition": f'attachment; filename="riskdesk-export-{data["today"]}.json"'})
