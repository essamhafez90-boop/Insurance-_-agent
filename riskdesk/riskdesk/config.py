"""Settings from environment variables (see .env.example)."""
from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field


def _bool(name: str, default: bool) -> bool:
    v = os.environ.get(name)
    return default if v is None else v.strip().lower() in {"1", "true", "yes", "on"}


@dataclass
class Settings:
    database_url: str = field(default_factory=lambda: os.environ.get("DATABASE_URL", "sqlite:///./data/riskdesk.db"))
    secret_key: str = field(default_factory=lambda: os.environ.get("SECRET_KEY", ""))
    timezone: str = field(default_factory=lambda: os.environ.get("APP_TIMEZONE", "Africa/Cairo"))
    secure_cookies: bool = field(default_factory=lambda: _bool("SECURE_COOKIES", False))
    session_days: int = field(default_factory=lambda: int(os.environ.get("SESSION_DAYS", "14")))
    renewal_job_enabled: bool = field(default_factory=lambda: _bool("RENEWAL_JOB_ENABLED", True))
    renewal_job_time: str = field(default_factory=lambda: os.environ.get("RENEWAL_JOB_TIME", "08:15"))
    report_api_key: str = field(default_factory=lambda: os.environ.get("REPORT_API_KEY", ""))
    admin_email: str = field(default_factory=lambda: os.environ.get("ADMIN_EMAIL", ""))
    admin_password: str = field(default_factory=lambda: os.environ.get("ADMIN_PASSWORD", ""))
    admin_name: str = field(default_factory=lambda: os.environ.get("ADMIN_NAME", "Admin"))

    def __post_init__(self) -> None:
        if not self.secret_key:
            # Fine for a local trial; sessions reset on restart. Production must set SECRET_KEY.
            self.secret_key = secrets.token_urlsafe(48)
            self.ephemeral_secret = True
        else:
            self.ephemeral_secret = False
