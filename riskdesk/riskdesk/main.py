"""App factory: database, sessions, security headers, static web app and the daily renewal job."""
from __future__ import annotations

import asyncio
import contextlib
import logging
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import func, select, text
from starlette.middleware.sessions import SessionMiddleware

from . import __version__
from . import services as svc
from .api import router
from .config import Settings
from .db import Base, make_engine, make_sessionmaker, upgrade_schema
from .models import User
from .security import hash_password

log = logging.getLogger("riskdesk")
STATIC = Path(__file__).parent / "static"
CSP = ("default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; "
       "font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; "
       "base-uri 'none'; form-action 'self'")


def bootstrap_admin(settings: Settings, sm) -> None:
    if not (settings.admin_email and settings.admin_password):
        return
    with sm() as db:
        if db.scalar(select(func.count(User.id))) == 0:
            db.add(User(email=settings.admin_email.lower(), name=settings.admin_name,
                        password_hash=hash_password(settings.admin_password), role="admin"))
            db.commit()
            log.info("created first admin %s", settings.admin_email)


def seconds_until(hhmm: str, tz: str) -> float:
    h, m = (int(x) for x in hhmm.split(":"))
    now = datetime.now(ZoneInfo(tz))
    nxt = now.replace(hour=h, minute=m, second=0, microsecond=0)
    if nxt <= now:
        nxt += timedelta(days=1)
    return (nxt - now).total_seconds()


async def renewal_loop(app: FastAPI) -> None:
    s: Settings = app.state.settings
    first = True
    while True:
        if not first:
            await asyncio.sleep(seconds_until(s.renewal_job_time, s.timezone))
        first = False
        try:
            def job():
                with app.state.sessionmaker() as db:
                    return {**svc.run_renewals(db, s.timezone), **{f"unit_{k}": v for k, v in svc.run_units(db, s.timezone).items()}}
            result = await asyncio.to_thread(job)
            log.info("renewal job: %s", result)
        except Exception:  # keep the loop alive; the next run retries
            log.exception("renewal job failed")


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    engine = make_engine(settings.database_url)
    Base.metadata.create_all(engine)
    for col in upgrade_schema(engine):
        log.info("database upgraded: added %s", col)
    sm = make_sessionmaker(engine)
    bootstrap_admin(settings, sm)
    if settings.ephemeral_secret:
        log.warning("SECRET_KEY is not set: sessions will reset when the server restarts")

    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI):
        task = asyncio.create_task(renewal_loop(app)) if settings.renewal_job_enabled else None
        yield
        if task:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    app = FastAPI(title="Risk Desk", version=__version__, lifespan=lifespan, docs_url="/api/docs", redoc_url=None,
                  openapi_url="/api/openapi.json")
    app.state.settings, app.state.engine, app.state.sessionmaker = settings, engine, sm
    app.add_middleware(SessionMiddleware, secret_key=settings.secret_key, session_cookie="rd_session",
                       max_age=settings.session_days * 86400, same_site="lax", https_only=settings.secure_cookies)

    @app.middleware("http")
    async def security_headers(request: Request, call_next):
        resp = await call_next(request)
        resp.headers.setdefault("Content-Security-Policy", CSP)
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("Referrer-Policy", "same-origin")
        resp.headers.setdefault("X-Frame-Options", "DENY")
        if request.url.path.startswith("/api/"):
            resp.headers.setdefault("Cache-Control", "no-store")
        return resp

    app.include_router(router)

    @app.get("/healthz", include_in_schema=False)
    def healthz():
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        return JSONResponse({"ok": True, "version": __version__})

    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.get("/", include_in_schema=False)
    def index():
        return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})

    return app

