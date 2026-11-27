#!/usr/bin/env python3
"""Create (or update) the broker CRM databases in Notion from notion_schema.json.

Usage:
    python3 notion/setup_notion.py --validate          # check the schema only, no network
    python3 notion/setup_notion.py --dry-run           # print the API payloads, no network
    python3 notion/setup_notion.py                     # create/update databases under the parent page

Reads NOTION_TOKEN and NOTION_PARENT_PAGE_ID from the environment or from .env
at the project root. The script is idempotent: databases that already exist under
the parent page (matched by title) are reused and only missing properties are added.
Existing properties are never deleted or retyped.

Writes the database IDs to notion/notion_ids.json (git-ignored), which
scripts/render_workflows.py uses to fill the n8n workflows.

The token is never printed. Standard library only (no pip install needed).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parent.parent
SCHEMA_PATH = ROOT / "notion" / "notion_schema.json"
IDS_PATH = ROOT / "notion" / "notion_ids.json"
ENV_PATH = ROOT / ".env"
API_BASE = "https://api.notion.com/v1"

SIMPLE_TYPES = {
    "title", "rich_text", "number", "date", "email", "phone_number",
    "checkbox", "url", "created_time", "last_edited_time", "people", "files",
}
OPTION_TYPES = {"select", "multi_select"}
NUMBER_FORMATS = {
    "number", "number_with_commas", "percent", "dollar", "euro", "pound",
    "yen", "ruble", "rupee", "won", "yuan",
}
COLORS = {"default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"}


class SetupError(Exception):
    pass


# --------------------------------------------------------------------------- env
def load_env(path: Path = ENV_PATH) -> dict[str, str]:
    """Minimal .env parser. Real environment variables take precedence."""
    values: dict[str, str] = {}
    if path.exists():
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, val = line.partition("=")
            key = key.strip().removeprefix("export ").strip()
            val = val.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
                val = val[1:-1]
            values[key] = val
    for key in list(values) + ["NOTION_TOKEN", "NOTION_PARENT_PAGE_ID"]:
        if os.environ.get(key):
            values[key] = os.environ[key]
    return values


def normalize_page_id(value: str) -> str:
    """Accept a raw id, a dashed UUID, or a Notion page URL; return a dashed UUID."""
    value = value.strip()
    candidates = re.findall(r"[0-9a-fA-F]{32}|[0-9a-fA-F-]{36}", value)
    for cand in reversed(candidates):  # the id is the last hex run in a Notion URL
        hex32 = cand.replace("-", "")
        if len(hex32) == 32 and re.fullmatch(r"[0-9a-fA-F]{32}", hex32):
            h = hex32.lower()
            return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"
    raise SetupError("NOTION_PARENT_PAGE_ID is not a valid Notion page id or URL")


# ------------------------------------------------------------------------ schema
def load_schema(path: Path = SCHEMA_PATH) -> dict[str, Any]:
    with path.open(encoding="utf-8") as fh:
        return json.load(fh)


def validate_schema(schema: dict[str, Any]) -> list[str]:
    """Return a list of human-readable problems (empty list == valid)."""
    errors: list[str] = []
    dbs = schema.get("databases")
    if not isinstance(dbs, list) or not dbs:
        return ["'databases' must be a non-empty list"]
    keys = [db.get("key") for db in dbs]
    titles = [db.get("title") for db in dbs]
    for label, values in (("key", keys), ("title", titles)):
        dupes = {v for v in values if values.count(v) > 1}
        if dupes:
            errors.append(f"duplicate database {label}(s): {sorted(dupes)}")
    for db in dbs:
        name = db.get("title") or db.get("key") or "<unnamed>"
        if not db.get("key") or not db.get("title"):
            errors.append(f"{name}: 'key' and 'title' are required")
        props = db.get("properties") or {}
        if not isinstance(props, dict) or not props:
            errors.append(f"{name}: 'properties' must be a non-empty object")
            continue
        n_title = sum(1 for p in props.values() if p.get("type") == "title")
        if n_title != 1:
            errors.append(f"{name}: exactly one 'title' property required, found {n_title}")
        for pname, spec in props.items():
            ptype = spec.get("type")
            where = f"{name}.{pname}"
            if ptype in SIMPLE_TYPES:
                fmt = spec.get("format")
                if fmt is not None and (ptype != "number" or fmt not in NUMBER_FORMATS):
                    errors.append(f"{where}: invalid format {fmt!r}")
            elif ptype in OPTION_TYPES:
                opts = spec.get("options") or []
                names = [o.get("name") for o in opts]
                if not opts or any(not n for n in names):
                    errors.append(f"{where}: options need a non-empty 'name'")
                if len(set(names)) != len(names):
                    errors.append(f"{where}: duplicate option names")
                for o in opts:
                    if any(c in (o.get("name") or "") for c in ","):
                        errors.append(f"{where}: option {o.get('name')!r} may not contain a comma")
                    if o.get("color", "default") not in COLORS:
                        errors.append(f"{where}: invalid color {o.get('color')!r}")
            elif ptype == "relation":
                if spec.get("target") not in keys:
                    errors.append(f"{where}: relation target {spec.get('target')!r} is not a database key")
            else:
                errors.append(f"{where}: unsupported property type {ptype!r}")
    return errors


def property_payload(spec: dict[str, Any], ids: dict[str, str] | None = None) -> dict[str, Any]:
    """Translate one schema property into a Notion API property definition."""
    ptype = spec["type"]
    if ptype == "number":
        return {"number": {"format": spec.get("format", "number")}}
    if ptype in OPTION_TYPES:
        return {ptype: {"options": [
            {"name": o["name"], "color": o.get("color", "default")} for o in spec["options"]
        ]}}
    if ptype == "relation":
        if not ids or spec["target"] not in ids:
            raise SetupError(f"relation target {spec['target']!r} has no database id yet")
        return {"relation": {"database_id": ids[spec["target"]], "single_property": {}}}
    return {ptype: {}}


def create_payload(db: dict[str, Any], parent_page_id: str) -> dict[str, Any]:
    """Database creation payload. Relations are added in a second pass."""
    payload: dict[str, Any] = {
        "parent": {"type": "page_id", "page_id": parent_page_id},
        "title": [{"type": "text", "text": {"content": db["title"]}}],
        "properties": {
            name: property_payload(spec)
            for name, spec in db["properties"].items()
            if spec["type"] != "relation"
        },
    }
    if db.get("icon"):
        payload["icon"] = {"type": "emoji", "emoji": db["icon"]}
    return payload


# ------------------------------------------------------------------------ client
class NotionClient:
    def __init__(self, token: str, notion_version: str,
                 opener: Callable[..., Any] | None = None, max_retries: int = 5):
        self._token = token
        self._version = notion_version
        self._open = opener or urllib.request.urlopen
        self._max_retries = max_retries

    def _redact(self, text: str) -> str:
        return text.replace(self._token, "***") if self._token else text

    def request(self, method: str, path: str, body: dict | None = None) -> dict:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        for attempt in range(self._max_retries + 1):
            req = urllib.request.Request(
                API_BASE + path, data=data, method=method,
                headers={
                    "Authorization": f"Bearer {self._token}",
                    "Notion-Version": self._version,
                    "Content-Type": "application/json",
                },
            )
            try:
                with self._open(req, timeout=60) as resp:
                    return json.loads(resp.read().decode("utf-8") or "{}")
            except urllib.error.HTTPError as err:
                raw = err.read().decode("utf-8", "replace")
                retryable = err.code == 429 or err.code >= 500
                if retryable and attempt < self._max_retries:
                    wait = float(err.headers.get("Retry-After") or 2 ** attempt)
                    time.sleep(min(wait, 30))
                    continue
                try:
                    detail = json.loads(raw).get("message", raw)
                except ValueError:
                    detail = raw
                hint = ""
                if err.code == 404:
                    hint = (" (is the parent page shared with your integration? "
                            "Page menu → Connections → add the integration)")
                elif err.code == 401:
                    hint = " (NOTION_TOKEN is invalid or revoked)"
                raise SetupError(self._redact(
                    f"Notion API {method} {path} failed: HTTP {err.code}: {detail}{hint}")) from None
            except urllib.error.URLError as err:
                if attempt < self._max_retries:
                    time.sleep(2 ** attempt)
                    continue
                raise SetupError(self._redact(f"network error calling Notion: {err.reason}")) from None
        raise SetupError("unreachable")

    def child_databases(self, page_id: str) -> dict[str, str]:
        """Map title -> database id for databases that are direct children of the page."""
        found: dict[str, str] = {}
        cursor = None
        while True:
            qs = "?page_size=100" + (f"&start_cursor={cursor}" if cursor else "")
            res = self.request("GET", f"/blocks/{page_id}/children{qs}")
            for block in res.get("results", []):
                if block.get("type") == "child_database":
                    found.setdefault(block["child_database"]["title"], block["id"])
            if not res.get("has_more"):
                return found
            cursor = res.get("next_cursor")


# ------------------------------------------------------------------------- setup
def run_setup(schema: dict[str, Any], client: NotionClient, parent_page_id: str,
              log: Callable[[str], None] = print) -> dict[str, Any]:
    existing = client.child_databases(parent_page_id)
    ids: dict[str, str] = {}
    created, reused = [], []

    # Pass 1: create missing databases (without relations).
    for db in schema["databases"]:
        if db["title"] in existing:
            ids[db["key"]] = existing[db["title"]]
            reused.append(db["title"])
            log(f"= reuse   {db['title']:<12} {ids[db['key']]}")
        else:
            res = client.request("POST", "/databases", create_payload(db, parent_page_id))
            ids[db["key"]] = res["id"]
            created.append(db["title"])
            log(f"+ created {db['title']:<12} {res['id']}")

    # Pass 2: add any missing properties (including all relations).
    warnings: list[str] = []
    for db in schema["databases"]:
        current = client.request("GET", f"/databases/{ids[db['key']]}").get("properties", {})
        missing: dict[str, Any] = {}
        for name, spec in db["properties"].items():
            if spec["type"] == "title":
                title_name = next((n for n, p in current.items() if p.get("type") == "title"), None)
                if title_name and title_name != name:
                    missing[title_name] = {"name": name}  # rename default "Name" title
                continue
            if name not in current:
                missing[name] = property_payload(spec, ids)
            elif current[name].get("type") != spec["type"]:
                warnings.append(f"{db['title']}.{name} exists as {current[name].get('type')!r}, "
                                f"schema wants {spec['type']!r} — left unchanged")
            elif spec["type"] in OPTION_TYPES:
                have = {o["name"] for o in current[name][spec["type"]].get("options", [])}
                want = [o for o in spec["options"] if o["name"] not in have]
                if want:
                    missing[name] = {spec["type"]: {"options": (
                        current[name][spec["type"]]["options"]
                        + [{"name": o["name"], "color": o.get("color", "default")} for o in want])}}
        if missing:
            client.request("PATCH", f"/databases/{ids[db['key']]}", {"properties": missing})
            log(f"~ updated {db['title']:<12} {', '.join(sorted(missing))}")
    for w in warnings:
        log(f"! warning {w}")
    return {"ids": ids, "created": created, "reused": reused, "warnings": warnings}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--validate", action="store_true", help="validate the schema and exit")
    mode.add_argument("--dry-run", action="store_true", help="print payloads, make no API calls")
    ap.add_argument("--schema", type=Path, default=SCHEMA_PATH)
    ap.add_argument("--ids-out", type=Path, default=IDS_PATH)
    args = ap.parse_args(argv)

    try:
        schema = load_schema(args.schema)
        problems = validate_schema(schema)
        if problems:
            for p in problems:
                print(f"schema error: {p}", file=sys.stderr)
            return 2
        n_props = sum(len(db["properties"]) for db in schema["databases"])
        print(f"schema OK: {len(schema['databases'])} databases, {n_props} properties")
        if args.validate:
            return 0
        if args.dry_run:
            fake_parent = "00000000-0000-0000-0000-000000000000"
            fake_ids = {db["key"]: f"<{db['key']}-database-id>" for db in schema["databases"]}
            for db in schema["databases"]:
                print(f"\nPOST /databases  ({db['title']})")
                print(json.dumps(create_payload(db, fake_parent), ensure_ascii=False, indent=2))
                rel = {n: property_payload(s, fake_ids) for n, s in db["properties"].items()
                       if s["type"] == "relation"}
                if rel:
                    print(f"PATCH /databases/<{db['key']}-database-id>  (relations)")
                    print(json.dumps({"properties": rel}, indent=2))
            return 0

        env = load_env()
        token = env.get("NOTION_TOKEN", "").strip()
        parent = env.get("NOTION_PARENT_PAGE_ID", "").strip()
        if not token or not parent:
            print("missing NOTION_TOKEN or NOTION_PARENT_PAGE_ID (set them in .env)", file=sys.stderr)
            return 2
        parent_id = normalize_page_id(parent)
        client = NotionClient(token, schema.get("notion_version", "2022-06-28"))
        result = run_setup(schema, client, parent_id)
        out = {"parent_page_id": parent_id, "notion_version": client._version, **result["ids"]}
        args.ids_out.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
        print(f"\nwrote {args.ids_out.relative_to(ROOT) if args.ids_out.is_relative_to(ROOT) else args.ids_out}"
              f" — created {len(result['created'])}, reused {len(result['reused'])}")
        return 0
    except SetupError as err:
        print(f"error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
