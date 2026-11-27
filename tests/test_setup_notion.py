"""Tests for notion/setup_notion.py and scripts/render_workflows.py (no network).

Run: python3 -m unittest discover -s tests -p "test_*.py"
"""
from __future__ import annotations

import copy
import io
import json
import re
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "notion"))
sys.path.insert(0, str(ROOT / "scripts"))
import setup_notion as sn  # noqa: E402
import render_workflows as rw  # noqa: E402

TOKEN = "ntn_TEST_FAKE_TOKEN_0123456789abcdef"
PARENT = "11111111-2222-3333-4444-555555555555"


class FakeResp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeNotionAPI:
    """Just enough of the Notion API for setup_notion.py."""

    def __init__(self, fail_with: int | None = None):
        self.dbs: dict[str, dict] = {}
        self.children: list[dict] = []
        self.calls: list[tuple[str, str]] = []
        self.fail_with = fail_with
        self._n = 0

    def __call__(self, req, timeout=None):
        assert req.get_header("Authorization") == f"Bearer {TOKEN}"
        assert req.get_header("Notion-version") == "2022-06-28"
        path = req.full_url.removeprefix(sn.API_BASE)
        method = req.get_method()
        self.calls.append((method, path))
        body = json.loads(req.data) if req.data else None
        if self.fail_with:
            raise urllib.error.HTTPError(req.full_url, self.fail_with, "err", {},
                                         io.BytesIO(json.dumps({"message": f"bad token {TOKEN}"}).encode()))
        if method == "GET" and path.startswith(f"/blocks/{PARENT}/children"):
            return FakeResp(json.dumps({"results": self.children, "has_more": False}).encode())
        if method == "POST" and path == "/databases":
            self._n += 1
            db_id = f"db{self._n:030d}"
            assert body["parent"]["page_id"] == PARENT
            for spec in body["properties"].values():
                assert "relation" not in spec, "relations must be added in pass 2"
            props = {name: {"type": next(iter(spec)), **spec} for name, spec in body["properties"].items()}
            title = body["title"][0]["text"]["content"]
            self.dbs[db_id] = {"id": db_id, "title": title, "properties": props}
            self.children.append({"id": db_id, "type": "child_database", "child_database": {"title": title}})
            return FakeResp(json.dumps({"id": db_id}).encode())
        m = re.fullmatch(r"/databases/(\w+)", path)
        if m and method == "GET":
            return FakeResp(json.dumps(self.dbs[m.group(1)]).encode())
        if m and method == "PATCH":
            db = self.dbs[m.group(1)]
            for name, spec in body["properties"].items():
                if "relation" in spec:
                    assert spec["relation"]["database_id"] in self.dbs, "relation must target a real database"
                if set(spec) == {"name"}:
                    db["properties"][spec["name"]] = db["properties"].pop(name)
                else:
                    db["properties"][name] = {"type": next(iter(spec)), **spec}
            return FakeResp(json.dumps(db).encode())
        raise AssertionError(f"unexpected {method} {path}")


def quiet(fn, *a, **kw):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        rc = fn(*a, **kw)
    return rc, out.getvalue(), err.getvalue()


class SchemaTests(unittest.TestCase):
    def setUp(self):
        self.schema = sn.load_schema()

    def test_schema_is_valid(self):
        self.assertEqual(sn.validate_schema(self.schema), [])

    def test_validator_catches_mistakes(self):
        bad = copy.deepcopy(self.schema)
        props = bad["databases"][1]["properties"]
        props["Client"]["target"] = "nope"
        props["Status"]["options"].append({"name": "Active"})
        props["Weird"] = {"type": "formula"}
        bad["databases"][0]["properties"]["Second Title"] = {"type": "title"}
        errors = "\n".join(sn.validate_schema(bad))
        for needle in ("relation target 'nope'", "duplicate option", "unsupported property type 'formula'",
                       "exactly one 'title'"):
            self.assertIn(needle, errors)

    def test_workflow_property_names_exist_in_schema(self):
        """Every Notion property the workflows write or filter on must exist in the schema."""
        props = {p for db in self.schema["databases"] for p in db["properties"]}
        code = "".join((ROOT / "n8n" / "code" / f).read_text() for f in
                       ("won_resolve_client.js", "won_resolve_policy.js", "won_resolve_commission.js",
                        "renew_query.js", "renew_plan.js", "renew_filter_new.js", "renew_prepare_updates.js",
                        "eos_build.js", "won_normalize.js"))
        used = set(re.findall(r"'([A-Z][A-Za-z ]+)': N\.", code))
        used |= set(re.findall(r"property: '([^']+)'", code))
        used |= set(re.findall(r"readProp\(\w+, '([^']+)'\)", code))
        self.assertTrue(used)
        self.assertEqual(sorted(used - props), [])

    def test_dry_run_needs_no_token(self):
        rc, out, _ = quiet(sn.main, ["--dry-run"])
        self.assertEqual(rc, 0)
        self.assertIn('"single_property"', out)
        self.assertNotIn("ntn_", out)

    def test_normalize_page_id(self):
        url = "https://www.notion.so/acme/Broker-CRM-Test-0123456789abcdef0123456789abcdef?pvs=4"
        self.assertEqual(sn.normalize_page_id(url), "01234567-89ab-cdef-0123-456789abcdef")
        self.assertEqual(sn.normalize_page_id(PARENT), PARENT)
        with self.assertRaises(sn.SetupError):
            sn.normalize_page_id("not-a-page")


class SetupRunTests(unittest.TestCase):
    def test_creates_then_is_idempotent(self):
        api = FakeNotionAPI()
        client = sn.NotionClient(TOKEN, "2022-06-28", opener=api)
        schema = sn.load_schema()
        r1 = sn.run_setup(schema, client, PARENT, log=lambda *_: None)
        self.assertEqual(len(r1["created"]), 4)
        policies = api.dbs[r1["ids"]["policies"]]["properties"]
        self.assertEqual(policies["Client"]["relation"]["database_id"], r1["ids"]["clients"])
        for db in schema["databases"]:
            self.assertEqual(set(api.dbs[r1["ids"][db["key"]]]["properties"]), set(db["properties"]))

        api.calls.clear()
        r2 = sn.run_setup(schema, client, PARENT, log=lambda *_: None)
        self.assertEqual(r2["created"], [])
        self.assertEqual(len(r2["reused"]), 4)
        self.assertEqual(r2["ids"], r1["ids"])
        self.assertFalse([c for c in api.calls if c[0] in ("POST", "PATCH")], "second run must not write")

    def test_adds_missing_property_to_existing_database(self):
        api = FakeNotionAPI()
        client = sn.NotionClient(TOKEN, "2022-06-28", opener=api)
        schema = sn.load_schema()
        ids = sn.run_setup(schema, client, PARENT, log=lambda *_: None)["ids"]
        del api.dbs[ids["renewals"]]["properties"]["Renewal Key"]
        sn.run_setup(schema, client, PARENT, log=lambda *_: None)
        self.assertIn("Renewal Key", api.dbs[ids["renewals"]]["properties"])

    def test_errors_never_contain_the_token(self):
        client = sn.NotionClient(TOKEN, "2022-06-28", opener=FakeNotionAPI(fail_with=401), max_retries=0)
        with self.assertRaises(sn.SetupError) as ctx:
            client.request("GET", "/databases/x")
        self.assertNotIn(TOKEN, str(ctx.exception))
        self.assertIn("invalid or revoked", str(ctx.exception))


class RenderTests(unittest.TestCase):
    def setUp(self):
        self.template = json.loads((ROOT / "n8n" / "n8n_workflows.json").read_text())
        self.ids = {"clients": "c" * 32, "policies": "p" * 32, "commissions": "m" * 32,
                    "renewals": "r" * 32, "parent_page_id": PARENT}

    def test_render_fills_every_placeholder_and_stays_inactive(self):
        values = rw.collect_values({"N8N_CRED_NOTION_ID": "abc123"}, self.ids)
        out, notes = rw.render(self.template, values)
        text = json.dumps(out)
        self.assertIsNone(re.search(r"__[A-Z][A-Z0-9_]+__", text))
        self.assertTrue(all(w["active"] is False for w in out))
        self.assertIn('"id": "abc123"', text)
        self.assertTrue(any("Pipedrive" in n for n in notes))  # pipedrive cred id not given -> note

    def test_render_refuses_without_database_ids(self):
        with self.assertRaises(sn.SetupError):
            rw.render(self.template, rw.collect_values({}, {}))


class WorkflowStaticTests(unittest.TestCase):
    def setUp(self):
        self.wfs = json.loads((ROOT / "n8n" / "n8n_workflows.json").read_text())

    def test_json_is_up_to_date_with_code(self):
        r = subprocess.run([sys.executable, str(ROOT / "n8n" / "build_workflows.py"), "--check"],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_structure(self):
        self.assertEqual(len(self.wfs), 3)
        for wf in self.wfs:
            names = [n["name"] for n in wf["nodes"]]
            self.assertEqual(len(names), len(set(names)), wf["name"])
            self.assertFalse(wf["active"])
            for src, conns in wf["connections"].items():
                self.assertIn(src, names)
                for out in conns["main"]:
                    for c in out:
                        self.assertIn(c["node"], names)
            # every node reachable from a trigger
            triggers = [n["name"] for n in wf["nodes"] if n["type"].endswith(("webhook", "scheduleTrigger"))]
            seen, stack = set(), list(triggers)
            while stack:
                n = stack.pop()
                if n in seen:
                    continue
                seen.add(n)
                for out in wf["connections"].get(n, {}).get("main", []):
                    stack.extend(c["node"] for c in out)
            self.assertEqual(seen, set(names), wf["name"])
            # referenced nodes in expressions exist
            refs = set(re.findall(r"\$\('([^']+)'\)", json.dumps(wf)))
            self.assertLessEqual(refs, set(names), wf["name"])

    def test_no_secrets_in_template(self):
        text = (ROOT / "n8n" / "n8n_workflows.json").read_text()
        for pattern in (r"ntn_\w{10,}", r"secret_\w{10,}", r"api_token=\w", r"Bearer [A-Za-z0-9]"):
            self.assertIsNone(re.search(pattern, text), pattern)


if __name__ == "__main__":
    unittest.main()
