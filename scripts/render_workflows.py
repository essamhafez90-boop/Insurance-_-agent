#!/usr/bin/env python3
"""Fill the placeholders in n8n/n8n_workflows.json and write an import-ready copy.

    python3 scripts/render_workflows.py            # -> n8n/dist/n8n_workflows.rendered.json

Sources (in order of precedence): environment variables, .env, notion/notion_ids.json.
The output contains database ids and n8n credential ids only — never API tokens —
and is still written to the git-ignored n8n/dist/ folder. Workflows stay "active": false.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "notion"))
from setup_notion import load_env, normalize_page_id, SetupError  # noqa: E402

TEMPLATE = ROOT / "n8n" / "n8n_workflows.json"
IDS = ROOT / "notion" / "notion_ids.json"
OUT = ROOT / "n8n" / "dist" / "n8n_workflows.rendered.json"

REQUIRED = ["NOTION_DB_CLIENTS", "NOTION_DB_POLICIES", "NOTION_DB_COMMISSIONS", "NOTION_DB_RENEWALS"]
DEFAULTS = {
    "PD_FIELD_POLICY_NUMBER": "Policy Number",
    "PD_FIELD_LINE_OF_BUSINESS": "Line of Business",
    "PD_FIELD_INSURER": "Insurer",
    "PD_FIELD_START_DATE": "Policy Start Date",
    "PD_FIELD_END_DATE": "Policy End Date",
    "PD_FIELD_SUM_INSURED": "Sum Insured",
    "PD_FIELD_COMMISSION_RATE": "Commission Rate",
    "PIPEDRIVE_RENEWAL_PIPELINE_ID": "",
    "PIPEDRIVE_RENEWAL_STAGE_ID": "",
    "DEFAULT_COMMISSION_RATE": "0.10",
}
CRED_VARS = {
    "N8N_CRED_NOTION_ID", "N8N_CRED_PIPEDRIVE_ID", "N8N_CRED_WEBHOOK_BASIC_ID", "N8N_CRED_REPORT_HEADER_ID",
}


def collect_values(env: dict[str, str], ids: dict[str, str]) -> dict[str, str]:
    values = dict(DEFAULTS)
    values.update({
        "NOTION_DB_CLIENTS": ids.get("clients", ""),
        "NOTION_DB_POLICIES": ids.get("policies", ""),
        "NOTION_DB_COMMISSIONS": ids.get("commissions", ""),
        "NOTION_DB_RENEWALS": ids.get("renewals", ""),
        "NOTION_REPORTS_PAGE_ID": ids.get("parent_page_id", ""),
    })
    for key in list(values) + sorted(CRED_VARS):
        if env.get(key):
            values[key] = env[key]
    if not values.get("NOTION_REPORTS_PAGE_ID") and env.get("NOTION_PARENT_PAGE_ID"):
        values["NOTION_REPORTS_PAGE_ID"] = env["NOTION_PARENT_PAGE_ID"]
    if values.get("NOTION_REPORTS_PAGE_ID"):
        values["NOTION_REPORTS_PAGE_ID"] = normalize_page_id(values["NOTION_REPORTS_PAGE_ID"])
    return values


def render(workflows: list[dict], values: dict[str, str]) -> tuple[list[dict], list[str]]:
    missing = [k for k in REQUIRED if not values.get(k)]
    if missing:
        raise SetupError("missing Notion database ids: " + ", ".join(missing)
                         + " — run notion/setup_notion.py first (or set them in .env)")
    notes: list[str] = []
    out = json.loads(json.dumps(workflows))
    for wf in out:
        for node in wf["nodes"]:
            for cred in (node.get("credentials") or {}).values():
                m = re.fullmatch(r"__(N8N_CRED_\w+)__", str(cred.get("id", "")))
                if m:
                    if values.get(m.group(1)):
                        cred["id"] = values[m.group(1)]
                    else:
                        del cred["id"]  # n8n will ask you to pick the credential after import
                        notes.append(f"{wf['name']} / {node['name']}: select credential '{cred['name']}' after import")
    text = json.dumps(out, ensure_ascii=False)

    def sub(m: re.Match) -> str:
        key = m.group(1)
        if key not in values:
            raise SetupError(f"no value for placeholder __{key}__")
        return json.dumps(str(values[key]), ensure_ascii=False)[1:-1]

    text = re.sub(r"__([A-Z][A-Z0-9_]+)__", sub, text)
    rendered = json.loads(text)
    for wf in rendered:
        wf["active"] = False
    return rendered, notes


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--template", type=Path, default=TEMPLATE)
    ap.add_argument("--ids", type=Path, default=IDS)
    ap.add_argument("--out", type=Path, default=OUT)
    ap.add_argument("--no-env", action="store_true", help="ignore .env and environment (used by tests)")
    args = ap.parse_args(argv)
    try:
        ids = json.loads(args.ids.read_text(encoding="utf-8")) if args.ids.exists() else {}
        values = collect_values({} if args.no_env else load_env(), ids)
        rendered, notes = render(json.loads(args.template.read_text(encoding="utf-8")), values)
    except SetupError as err:
        print(f"error: {err}", file=sys.stderr)
        return 1
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(rendered, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {args.out} ({len(rendered)} workflows, all inactive)")
    for n in sorted(set(notes)):
        print(f"  note: {n}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
