"""Passwords (scrypt, standard library), session cookie auth, roles and a small login throttle."""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import threading
import time

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy.orm import Session

from .models import User

_N, _R, _P = 2 ** 14, 8, 1
ROLE_RANK = {"viewer": 0, "member": 1, "admin": 2}
MIN_PASSWORD = 10


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, n=_N, r=_R, p=_P, dklen=32)
    return f"scrypt${_N}${_R}${_P}${base64.b64encode(salt).decode()}${base64.b64encode(dk).decode()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt, dk = stored.split("$")
        if algo != "scrypt":
            return False
        got = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p),
                             dklen=len(base64.b64decode(dk)))
        return hmac.compare_digest(got, base64.b64decode(dk))
    except (ValueError, TypeError):
        return False


def check_password_strength(password: str) -> None:
    if len(password or "") < MIN_PASSWORD:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"Password must be at least {MIN_PASSWORD} characters")


class LoginThrottle:
    """At most `limit` failed attempts per key per `window` seconds."""

    def __init__(self, limit: int = 8, window: int = 900):
        self.limit, self.window = limit, window
        self._fails: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def check(self, key: str) -> None:
        now = time.monotonic()
        with self._lock:
            recent = [t for t in self._fails.get(key, []) if now - t < self.window]
            self._fails[key] = recent
            if len(recent) >= self.limit:
                raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "Too many failed attempts. Try again later.")

    def fail(self, key: str) -> None:
        with self._lock:
            self._fails.setdefault(key, []).append(time.monotonic())

    def reset(self, key: str) -> None:
        with self._lock:
            self._fails.pop(key, None)


def get_db(request: Request):
    db: Session = request.app.state.sessionmaker()
    try:
        yield db
    finally:
        db.close()


def current_user(request: Request, db: Session = Depends(get_db)) -> User:
    data = request.session.get("auth") or {}
    user = db.get(User, data.get("uid")) if data.get("uid") else None
    if not user or not user.active or user.session_version != data.get("sv"):
        request.session.clear()
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not signed in")
    # Basic CSRF defence on top of SameSite=Lax cookies: state-changing calls must come from our own JS.
    if request.method not in ("GET", "HEAD", "OPTIONS") and request.headers.get("x-requested-with") != "riskdesk":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Missing X-Requested-With header")
    return user


def require(role: str):
    def dep(user: User = Depends(current_user)) -> User:
        if ROLE_RANK.get(user.role, -1) < ROLE_RANK[role]:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Your role does not allow this action")
        return user
    return dep
