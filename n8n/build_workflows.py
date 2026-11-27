#!/usr/bin/env python3
"""Build n8n/n8n_workflows.json from the JavaScript in n8n/code/.

The JSON file is generated: edit the .js files (or this script), then run
    python3 n8n/build_workflows.py
Every Code node gets n8n/code/_lib.js prepended, so the tests and n8n run
exactly the same code. Workflows are always exported with "active": false.
"""
from __future__ import annotations

import json
import sys
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
CODE = HERE / "code"
OUT = HERE / "n8n_workflows.json"
NOTION_VERSION = "2022-06-28"
NS = uuid.UUID("5b7f2c1e-8d3a-4f6b-9a1c-2e4d6f8a0b1c")  # stable node ids between builds

CRED = {
    "notion": {"notionApi": {"id": "__N8N_CRED_NOTION_ID__", "name": "Notion – Broker CRM"}},
    "pipedrive": {"pipedriveApi": {"id": "__N8N_CRED_PIPEDRIVE_ID__", "name": "Pipedrive – Broker CRM"}},
    "basic": {"httpBasicAuth": {"id": "__N8N_CRED_WEBHOOK_BASIC_ID__", "name": "Pipedrive Webhook Basic Auth"}},
    "header": {"httpHeaderAuth": {"id": "__N8N_CRED_REPORT_HEADER_ID__", "name": "EOS Report API Key"}},
}
RETRY = {"retryOnFail": True, "maxTries": 3, "waitBetweenTries": 2000}
# n8n reads this from options.pagination.pagination (note the double key).
PAGINATION = {"pagination": {
    "pagination": {
        "paginationMode": "updateAParameterInEachRequest",
        "parameters": {"parameters": [
            {"type": "body", "name": "start_cursor", "value": "={{ $response.body.next_cursor }}"},
        ]},
        "paginationCompleteWhen": "other",
        "completeExpression": "={{ !$response.body.has_more }}",
        "limitPagesFetched": True,
        "maxRequests": 50,
        "requestInterval": 350,
    }
}}
BATCH = {"batching": {"batch": {"batchSize": 1, "batchInterval": 350}}}  # Notion: ~3 req/s


def code(file: str) -> str:
    lib = (CODE / "_lib.js").read_text(encoding="utf-8")
    body = (CODE / file).read_text(encoding="utf-8")
    return f"{lib}\n// ---- node: {file} ----\n{body}"


class WF:
    def __init__(self, wf_id: str, name: str):
        self.id, self.name = wf_id, name
        self.nodes: list[dict] = []
        self.connections: dict[str, dict] = {}
        self._x = 0

    def add(self, name: str, ntype: str, version: float, params: dict, *, y: int = 0,
            creds: dict | None = None, extra: dict | None = None) -> str:
        node = {
            "parameters": params,
            "id": str(uuid.uuid5(NS, f"{self.id}/{name}")),
            "name": name,
            "type": ntype,
            "typeVersion": version,
            "position": [self._x, y],
        }
        if creds:
            node["credentials"] = creds
        if extra:
            node.update(extra)
        self.nodes.append(node)
        self._x += 220
        return name

    def code(self, name: str, file: str, y: int = 0) -> str:
        return self.add(name, "n8n-nodes-base.code", 2, {"jsCode": code(file)}, y=y)

    def notion(self, name: str, method: str, url: str, body: str | None, *, y: int = 0,
               paginate: bool = False, per_item: bool = False, once: bool = False) -> str:
        params: dict = {
            "method": method,
            "url": url,
            "authentication": "predefinedCredentialType",
            "nodeCredentialType": "notionApi",
            "sendHeaders": True,
            "headerParameters": {"parameters": [{"name": "Notion-Version", "value": NOTION_VERSION}]},
        }
        if body is not None:
            params.update({"sendBody": True, "specifyBody": "json", "jsonBody": body})
        options: dict = {}
        if paginate:
            options.update(PAGINATION)
        if per_item:
            options.update(BATCH)
        params["options"] = options
        extra = dict(RETRY)
        if once:
            extra["executeOnce"] = True
        return self.add(name, "n8n-nodes-base.httpRequest", 4.2, params, y=y,
                        creds=CRED["notion"], extra=extra)

    def pipedrive(self, name: str, method: str, url: str, body: str | None = None, *, y: int = 0) -> str:
        params: dict = {
            "method": method,
            "url": url,
            "authentication": "predefinedCredentialType",
            "nodeCredentialType": "pipedriveApi",
        }
        if body is not None:
            params.update({"sendBody": True, "specifyBody": "json", "jsonBody": body})
        params["options"] = {}
        return self.add(name, "n8n-nodes-base.httpRequest", 4.2, params, y=y,
                        creds=CRED["pipedrive"], extra=dict(RETRY))

    def if_true(self, name: str, expr: str, y: int = 0) -> str:
        params = {
            "conditions": {
                "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "strict", "version": 2},
                "conditions": [{
                    "id": str(uuid.uuid5(NS, f"{self.id}/{name}/cond")),
                    "leftValue": expr,
                    "rightValue": "",
                    "operator": {"type": "boolean", "operation": "true", "singleValue": True},
                }],
                "combinator": "and",
            },
            "options": {},
        }
        return self.add(name, "n8n-nodes-base.if", 2.2, params, y=y)

    def link(self, src: str, dst: str, output: int = 0) -> None:
        outs = self.connections.setdefault(src, {"main": []})["main"]
        while len(outs) <= output:
            outs.append([])
        outs[output].append({"node": dst, "type": "main", "index": 0})

    def chain(self, *names: str) -> None:
        for a, b in zip(names, names[1:]):
            self.link(a, b)

    def export(self, description: str) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "active": False,
            "nodes": self.nodes,
            "connections": self.connections,
            "settings": {
                "executionOrder": "v1",
                "timezone": "Africa/Cairo",
                "saveDataErrorExecution": "all",
                "saveDataSuccessExecution": "all",
                "saveManualExecutions": True,
                "callerPolicy": "workflowsFromSameOwner",
            },
            "pinData": {},
            "meta": {"templateCredsSetupCompleted": False, "description": description},
            "tags": [],
        }


CFG = "$('Config').first().json.config"
NOTION_DB = "https://api.notion.com/v1/databases/{{ " + CFG + ".notion.%s }}/query"


def won_workflow() -> dict:
    w = WF("BrkWonDealNotion", "Broker CRM – Pipedrive Won Deal → Notion Client, Policy & Commission")
    hook = w.add("Pipedrive Deal Webhook", "n8n-nodes-base.webhook", 2, {
        "httpMethod": "POST", "path": "pipedrive/deal-won", "authentication": "basicAuth",
        "responseMode": "onReceived", "options": {},
    }, creds=CRED["basic"], extra={"webhookId": str(uuid.uuid5(NS, "webhook/deal-won"))})
    w.chain(hook, w.code("Config", "config.js"), w.code("Detect Won Deal", "won_detect.js"),
            w.pipedrive("Get Deal", "GET", "=https://api.pipedrive.com/v1/deals/{{ $json.dealId }}"),
            w.pipedrive("Get Deal Fields", "GET", "https://api.pipedrive.com/v1/dealFields?limit=500"),
            w.code("Normalize Deal", "won_normalize.js"),
            w.notion("Find Client", "POST", "=" + NOTION_DB % "clientsDb", "={{ JSON.stringify($json.clientQuery) }}"),
            w.code("Resolve Client", "won_resolve_client.js"),
            w.if_true("Client Exists?", "={{ $json.exists }}"))
    w.notion("Create Client", "POST", "https://api.notion.com/v1/pages", "={{ JSON.stringify($json.createBody) }}", y=200)
    w.code("Client Ref", "won_client_ref.js")
    w.link("Client Exists?", "Client Ref", 0)
    w.link("Client Exists?", "Create Client", 1)
    w.link("Create Client", "Client Ref")

    w.chain("Client Ref",
            w.notion("Find Policy", "POST", "=" + NOTION_DB % "policiesDb",
                     "={{ JSON.stringify({ filter: { property: 'Pipedrive Deal ID', number: { equals: "
                     "$('Normalize Deal').first().json.dealId } }, page_size: 1 }) }}"),
            w.code("Resolve Policy", "won_resolve_policy.js"),
            w.if_true("Policy Exists?", "={{ $json.exists }}"))
    w.notion("Create Policy", "POST", "https://api.notion.com/v1/pages", "={{ JSON.stringify($json.createBody) }}", y=200)
    w.code("Policy Ref", "won_policy_ref.js")
    w.link("Policy Exists?", "Policy Ref", 0)
    w.link("Policy Exists?", "Create Policy", 1)
    w.link("Create Policy", "Policy Ref")

    w.chain("Policy Ref",
            w.notion("Find Commission", "POST", "=" + NOTION_DB % "commissionsDb",
                     "={{ JSON.stringify({ filter: { property: 'Pipedrive Deal ID', number: { equals: "
                     "$('Normalize Deal').first().json.dealId } }, page_size: 1 }) }}"),
            w.code("Resolve Commission", "won_resolve_commission.js"),
            w.if_true("Commission Exists?", "={{ $json.exists }}"))
    w.notion("Create Commission", "POST", "https://api.notion.com/v1/pages", "={{ JSON.stringify($json.createBody) }}", y=200)
    w.code("Summary", "won_summary.js")
    w.link("Commission Exists?", "Summary", 0)
    w.link("Commission Exists?", "Create Commission", 1)
    w.link("Create Commission", "Summary")
    return w.export("When a Pipedrive deal changes to Won, create (or reuse) the Notion client, "
                    "policy and expected commission. Safe to re-run: every record is looked up by "
                    "Pipedrive ID before it is created.")


def renewal_workflow() -> dict:
    w = WF("BrkRenewals60Day", "Broker CRM – Renewals 60 Days Before Expiry")
    trig = w.add("Daily 08:15", "n8n-nodes-base.scheduleTrigger", 1.2, {
        "rule": {"interval": [{"field": "days", "triggerAtHour": 8, "triggerAtMinute": 15}]},
    })
    w.chain(trig, w.code("Config", "config.js"), w.code("Build Renewal Query", "renew_query.js"),
            w.notion("Query Expiring Policies", "POST", "=" + NOTION_DB % "policiesDb",
                     "={{ JSON.stringify($json.query) }}", paginate=True),
            w.code("Plan Renewals", "renew_plan.js"),
            w.notion("Find Renewal", "POST", "=" + NOTION_DB % "renewalsDb",
                     "={{ JSON.stringify($json.findBody) }}", per_item=True),
            w.code("Filter New Renewals", "renew_filter_new.js"),
            w.notion("Create Renewal", "POST", "https://api.notion.com/v1/pages",
                     "={{ JSON.stringify($json.createBody) }}", per_item=True),
            w.code("Prepare Pipedrive Deals", "renew_prepare_deals.js"),
            w.pipedrive("Create Renewal Deal", "POST", "https://api.pipedrive.com/v1/deals",
                        "={{ JSON.stringify($json.dealBody) }}"),
            w.code("Prepare Updates", "renew_prepare_updates.js"),
            w.notion("Link Deal To Renewal", "PATCH", "=https://api.notion.com/v1/pages/{{ $json.renewalPageId }}",
                     "={{ JSON.stringify($json.renewalPatch) }}", per_item=True),
            w.notion("Mark Policy In Progress", "PATCH",
                     "=https://api.notion.com/v1/pages/{{ $('Prepare Updates').item.json.policyId }}",
                     "={{ JSON.stringify($('Prepare Updates').item.json.policyPatch) }}", per_item=True),
            w.code("Summary", "renew_summary.js"))
    return w.export("Daily: for every active policy expiring within 60 days whose renewal has not "
                    "started, create one Notion renewal record and one Pipedrive renewal deal. "
                    "Duplicates are prevented by the policy's Renewal Status and a unique Renewal Key.")


def eos_workflow() -> dict:
    w = WF("BrkEosScorecard1", "Broker CRM – EOS Weekly Scorecard (JSON / Markdown)")
    hook = w.add("Report Webhook", "n8n-nodes-base.webhook", 2, {
        "httpMethod": "GET", "path": "eos-report", "authentication": "headerAuth",
        "responseMode": "responseNode", "options": {},
    }, creds=CRED["header"], extra={"webhookId": str(uuid.uuid5(NS, "webhook/eos-report"))})
    sched = w.add("Weekly Sunday 07:45", "n8n-nodes-base.scheduleTrigger", 1.2, {
        "rule": {"interval": [{"field": "weeks", "triggerAtDay": [0], "triggerAtHour": 7, "triggerAtMinute": 45}]},
    }, y=200)
    cfg = w.code("Config", "config.js")
    w.link(hook, cfg)
    w.link(sched, cfg)
    w.chain(cfg,
            w.notion("Query Policies", "POST", "=" + NOTION_DB % "policiesDb", '={"page_size": 100}', paginate=True),
            w.notion("Query Commissions", "POST", "=" + NOTION_DB % "commissionsDb", '={"page_size": 100}',
                     paginate=True, once=True),
            w.notion("Query Renewals", "POST", "=" + NOTION_DB % "renewalsDb", '={"page_size": 100}',
                     paginate=True, once=True),
            w.code("Build EOS Report", "eos_build.js"),
            w.if_true("From Webhook?", "={{ $json.fromWebhook }}"))
    w.add("Respond", "n8n-nodes-base.respondToWebhook", 1.1, {
        "respondWith": "text",
        "responseBody": "={{ $json.responseBody }}",
        "options": {"responseCode": 200, "responseHeaders": {"entries": [
            {"name": "Content-Type", "value": "={{ $json.contentType }}"},
        ]}},
    })
    w.notion("Create Report Page", "POST", "https://api.notion.com/v1/pages",
             "={{ JSON.stringify($json.notionPage) }}", y=200)
    w.link("From Webhook?", "Respond", 0)
    w.link("From Webhook?", "Create Report Page", 1)
    return w.export("EOS weekly scorecard from Notion. GET /webhook/eos-report?format=json|markdown&days=7 "
                    "returns it on demand; the Sunday schedule saves it as a Notion page.")


def build() -> list[dict]:
    return [won_workflow(), renewal_workflow(), eos_workflow()]


def main() -> int:
    data = build()
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    if "--check" in sys.argv:
        if not OUT.exists() or OUT.read_text(encoding="utf-8") != text:
            print("n8n_workflows.json is out of date — run: python3 n8n/build_workflows.py", file=sys.stderr)
            return 1
        print("n8n_workflows.json is up to date")
        return 0
    OUT.write_text(text, encoding="utf-8")
    print(f"wrote {OUT.relative_to(HERE.parent)} ({len(data)} workflows, "
          f"{sum(len(w['nodes']) for w in data)} nodes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
