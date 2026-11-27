// Minimal n8n workflow executor + in-memory Notion and Pipedrive fakes for local tests.
// It runs the exact jsCode and expressions stored in the workflow JSON.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
export const SCHEMA = JSON.parse(fs.readFileSync(path.join(ROOT, 'notion/notion_schema.json'), 'utf8'));

// --------------------------------------------------------------------- executor
function nodeAccessor(runData, currentIndex) {
  return (name) => {
    if (!(name in runData)) {
      return {
        isExecuted: false,
        first() { throw new Error(`Referenced node "${name}" has not been executed`); },
        all() { throw new Error(`Referenced node "${name}" has not been executed`); },
        get item() { throw new Error(`Referenced node "${name}" has not been executed`); },
      };
    }
    const items = runData[name];
    return {
      isExecuted: true,
      first: () => items[0],
      last: () => items[items.length - 1],
      all: () => items,
      get item() {
        const idx = currentIndex();
        if (!items[idx]) throw new Error(`Paired item ${idx} missing in "${name}"`);
        return items[idx];
      },
    };
  };
}

function evaluate(value, ctx) {
  if (typeof value !== 'string' || !value.startsWith('=')) return value;
  const tpl = value.slice(1);
  const run = (expr) => new Function('$json', '$', '$response', `return (${expr});`)(ctx.$json, ctx.$, ctx.$response);
  const whole = tpl.match(/^\{\{([\s\S]*)\}\}$/);
  if (whole && !whole[1].includes('}}')) return run(whole[1]);
  return tpl.replace(/\{\{([\s\S]*?)\}\}/g, (_, expr) => {
    const v = run(expr);
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

export class Runner {
  constructor(workflow, { http, configOverrides = {} }) {
    this.wf = workflow;
    this.http = http;
    this.byName = Object.fromEntries(workflow.nodes.map((n) => [n.name, n]));
    this.configOverrides = configOverrides;
  }

  async run(triggerName, triggerItems) {
    const runData = {};
    const order = [];
    let response = null;
    const queue = [[triggerName, triggerItems]];
    // Depth-first like n8n's v1 execution order.
    const exec = async (name, items) => {
      const node = this.byName[name];
      if (!node) throw new Error(`Unknown node ${name}`);
      const outputs = await this.execNode(node, items, runData, (r) => { response = r; });
      runData[name] = outputs.flat();
      order.push(name);
      const conns = (this.wf.connections[name] || {}).main || [];
      for (let o = 0; o < conns.length; o++) {
        const outItems = outputs[o] || [];
        if (!outItems.length) continue;
        for (const c of conns[o] || []) await exec(c.node, outItems);
      }
    };
    const [t, it] = queue[0];
    await exec(t, it);
    return { runData, order, response, output: runData[order[order.length - 1]] };
  }

  async execNode(node, items, runData, setResponse) {
    const p = node.parameters;
    switch (node.type) {
      case 'n8n-nodes-base.webhook':
      case 'n8n-nodes-base.scheduleTrigger':
        return [items];
      case 'n8n-nodes-base.code': {
        let code = p.jsCode;
        if (node.name === 'Config') {
          for (const [k, v] of Object.entries(this.configOverrides)) {
            if (k === 'today') code = code.replace('today: null,', `today: ${JSON.stringify(v)},`);
          }
        }
        let idx = 0;
        const $ = nodeAccessor(runData, () => idx);
        const $input = { all: () => items, first: () => items[0], last: () => items[items.length - 1] };
        const fn = new AsyncFunction('$input', '$', '$json', code);
        const result = await fn($input, $, items[0] ? items[0].json : {});
        if (!Array.isArray(result)) throw new Error(`Code node "${node.name}" must return an array`);
        for (const r of result) if (!r || typeof r.json !== 'object') throw new Error(`Code node "${node.name}" returned an item without json`);
        return [result.map((r) => ({ json: JSON.parse(JSON.stringify(r.json)) }))];
      }
      case 'n8n-nodes-base.if': {
        const cond = p.conditions.conditions[0];
        const t = [], f = [];
        items.forEach((item, i) => {
          const v = evaluate(cond.leftValue, { $json: item.json, $: nodeAccessor(runData, () => i) });
          if (typeof v !== 'boolean') throw new Error(`IF "${node.name}": strict boolean expected, got ${typeof v}`);
          const ok = cond.operator.operation === 'true' ? v === true : v === false;
          (ok ? t : f).push(item);
        });
        return [t, f];
      }
      case 'n8n-nodes-base.httpRequest': {
        const list = node.executeOnce ? items.slice(0, 1) : items;
        const out = [];
        for (let i = 0; i < list.length; i++) {
          const ctx = { $json: list[i].json, $: nodeAccessor(runData, () => i) };
          const method = p.method || 'GET';
          const url = evaluate(p.url, ctx);
          let body = p.sendBody ? evaluate(p.jsonBody, ctx) : undefined;
          if (typeof body === 'string') body = JSON.parse(body);
          const headers = Object.fromEntries(((p.headerParameters || {}).parameters || []).map((h) => [h.name, evaluate(h.value, ctx)]));
          const req = { method, url, body, headers, credential: p.nodeCredentialType, node: node.name };
          const pag = p.options && p.options.pagination && p.options.pagination.pagination;
          let res = await this.http(req);
          out.push({ json: res });
          let guard = 0;
          while (pag) {
            const $response = { body: res };
            if (evaluate(pag.completeExpression, { ...ctx, $response })) break;
            if (++guard >= (pag.maxRequests || 100)) break;
            const next = { ...(body || {}) };
            for (const prm of pag.parameters.parameters) {
              if (prm.type !== 'body') throw new Error('harness supports body pagination params only');
              next[prm.name] = evaluate(prm.value, { ...ctx, $response });
            }
            res = await this.http({ ...req, body: next });
            out.push({ json: res });
          }
        }
        return [out];
      }
      case 'n8n-nodes-base.respondToWebhook': {
        const ctx = { $json: items[0].json, $: nodeAccessor(runData, () => 0) };
        const headers = Object.fromEntries(((p.options.responseHeaders || {}).entries || []).map((h) => [h.name, evaluate(h.value, ctx)]));
        setResponse({ status: p.options.responseCode || 200, headers, body: evaluate(p.responseBody, ctx) });
        return [items];
      }
      default:
        throw new Error(`harness does not support node type ${node.type}`);
    }
  }
}

// ------------------------------------------------------------------ fake Notion
let seq = 0;
const uid = (prefix) => {
  seq += 1;
  const hex = (prefix + seq.toString(16)).replace(/[^0-9a-f]/g, '0').padStart(32, '0').slice(-32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export class FakeNotion {
  constructor({ maxPageSize = 100 } = {}) {
    this.maxPageSize = maxPageSize;
    this.dbs = {};       // id -> { key, title, props }
    this.pages = {};     // id -> page
    this.calls = [];
    this.ids = {};
    for (const db of SCHEMA.databases) {
      const id = uid('db');
      this.dbs[id] = { key: db.key, title: db.title, props: db.properties };
      this.ids[db.key] = id;
    }
    this.ids.parent_page_id = uid('pp');
    this.pages[this.ids.parent_page_id] = { id: this.ids.parent_page_id, object: 'page', parent: { type: 'workspace' }, properties: {} };
  }

  rows(key) {
    const id = this.ids[key];
    return Object.values(this.pages).filter((p) => p.parent.database_id === id);
  }

  toRead(dbId, name, value) {
    const spec = this.dbs[dbId].props[name];
    if (!spec) throw httpError(400, `${name} is not a property that exists.`);
    const type = spec.type;
    const key = Object.keys(value)[0];
    if (key !== type) throw httpError(400, `${name} is expected to be ${type}.`);
    const v = value[key];
    if (type === 'title' || type === 'rich_text') {
      if (!Array.isArray(v)) throw httpError(400, `${name}.${type} should be an array`);
      return { type, [type]: v.map((t) => {
        if ((t.text?.content || '').length > 2000) throw httpError(400, 'text content length should be ≤ 2000');
        return { ...t, plain_text: t.text.content };
      }) };
    }
    if (type === 'relation') {
      for (const r of v) {
        const target = this.pages[r.id];
        if (!target || target.parent.database_id !== this.ids[spec.target]) throw httpError(400, `relation ${name} points to unknown page ${r.id}`);
      }
      return { type, relation: v.map((r) => ({ id: r.id })) };
    }
    if (type === 'number' && v !== null && typeof v !== 'number') throw httpError(400, `${name} should be a number`);
    if (type === 'select' && v !== null && (typeof v.name !== 'string' || v.name.includes(','))) throw httpError(400, `${name} invalid select`);
    if (type === 'date' && v !== null && !/^\d{4}-\d{2}-\d{2}/.test(v.start)) throw httpError(400, `${name} invalid date`);
    return { type, [type]: v };
  }

  emptyProps(dbId) {
    const out = {};
    for (const [name, spec] of Object.entries(this.dbs[dbId].props)) {
      const t = spec.type;
      out[name] = { type: t, [t]: ['title', 'rich_text', 'relation'].includes(t) ? [] : null };
    }
    return out;
  }

  insert(key, properties) {
    // Seed helper: properties in write format.
    return this.handle({ method: 'POST', url: 'https://api.notion.com/v1/pages', body: { parent: { database_id: this.ids[key] }, properties } }, true);
  }

  matches(page, filter, dbId) {
    if (filter.and) return filter.and.every((f) => this.matches(page, f, dbId));
    if (filter.or) return filter.or.some((f) => this.matches(page, f, dbId));
    const spec = this.dbs[dbId].props[filter.property];
    if (!spec) throw httpError(400, `Could not find property with name or id: ${filter.property}`);
    const cond = Object.entries(filter).find(([k]) => k !== 'property');
    const [ftype, op] = cond;
    const compatible = ftype === spec.type || (ftype === 'rich_text' && spec.type === 'title') || (ftype === 'title' && spec.type === 'title');
    if (!compatible) throw httpError(400, `filter type ${ftype} does not match property type ${spec.type}`);
    const prop = page.properties[filter.property];
    let v = prop[prop.type];
    if (spec.type === 'title' || spec.type === 'rich_text') v = v.map((t) => t.plain_text).join('');
    if (spec.type === 'select') v = v ? v.name : null;
    if (spec.type === 'date') v = v ? v.start.slice(0, 10) : null;
    const [opName, arg] = Object.entries(op)[0];
    switch (opName) {
      case 'equals': return v === arg;
      case 'is_empty': return v === null || v === '' || (Array.isArray(v) && !v.length);
      case 'is_not_empty': return !(v === null || v === '');
      case 'on_or_after': return v !== null && v >= arg;
      case 'on_or_before': return v !== null && v <= arg;
      default: throw new Error(`fake Notion: unsupported filter op ${opName}`);
    }
  }

  async handle(req, internal = false) {
    if (!internal) this.calls.push({ method: req.method, url: req.url, body: req.body, node: req.node });
    if (!internal) {
      if (req.credential !== 'notionApi') throw httpError(401, 'missing Notion credential');
      if (req.headers?.['Notion-Version'] !== SCHEMA.notion_version) throw httpError(400, 'Notion-Version header missing');
    }
    const u = new URL(req.url);
    const parts = u.pathname.split('/').filter(Boolean); // v1, ...
    if (req.method === 'POST' && parts[1] === 'databases' && parts[3] === 'query') {
      const dbId = parts[2];
      if (!this.dbs[dbId]) throw httpError(404, `Could not find database with ID: ${dbId}`);
      const body = req.body || {};
      let rows = Object.values(this.pages).filter((p) => p.parent.database_id === dbId && !p.archived);
      if (body.filter) rows = rows.filter((p) => this.matches(p, body.filter, dbId));
      for (const s of [...(body.sorts || [])].reverse()) {
        rows.sort((a, b) => {
          const av = JSON.stringify(a.properties[s.property]); const bv = JSON.stringify(b.properties[s.property]);
          return (av < bv ? -1 : av > bv ? 1 : 0) * (s.direction === 'descending' ? -1 : 1);
        });
      }
      const size = Math.min(body.page_size || 100, this.maxPageSize, 100);
      const start = body.start_cursor ? rows.findIndex((r) => r.id === body.start_cursor) : 0;
      if (start < 0) throw httpError(400, 'invalid start_cursor');
      const page = rows.slice(start, start + size);
      const next = rows[start + size];
      return { object: 'list', results: clone(page), has_more: !!next, next_cursor: next ? next.id : null };
    }
    if (req.method === 'POST' && parts[1] === 'pages') {
      const { parent, properties = {}, children } = req.body;
      const id = uid('pg');
      if (parent.database_id) {
        const dbId = parent.database_id;
        if (!this.dbs[dbId]) throw httpError(404, `Could not find database with ID: ${dbId}`);
        const props = this.emptyProps(dbId);
        for (const [k, v] of Object.entries(properties)) props[k] = this.toRead(dbId, k, v);
        const title = Object.values(this.dbs[dbId].props).some((s) => s.type === 'title');
        if (!title) throw httpError(400, 'no title');
        this.pages[id] = { object: 'page', id, parent: { type: 'database_id', database_id: dbId }, properties: props, archived: false };
      } else if (parent.page_id) {
        if (!this.pages[parent.page_id]) throw httpError(404, `Could not find page with ID: ${parent.page_id}`);
        if (children && children.length > 100) throw httpError(400, 'body.children.length should be ≤ 100');
        for (const b of children || []) validateBlock(b);
        this.pages[id] = { object: 'page', id, parent: { type: 'page_id', page_id: parent.page_id }, properties, children: children || [] };
      } else throw httpError(400, 'parent required');
      return clone(this.pages[id]);
    }
    if (req.method === 'PATCH' && parts[1] === 'pages') {
      const page = this.pages[parts[2]];
      if (!page) throw httpError(404, `Could not find page with ID: ${parts[2]}`);
      for (const [k, v] of Object.entries(req.body.properties || {})) page.properties[k] = this.toRead(page.parent.database_id, k, v);
      return clone(page);
    }
    throw httpError(400, `fake Notion: unsupported ${req.method} ${u.pathname}`);
  }
}

function validateBlock(b) {
  const allowed = ['paragraph', 'heading_1', 'heading_2', 'heading_3', 'bulleted_list_item', 'table'];
  if (!allowed.includes(b.type) || !b[b.type]) throw httpError(400, `invalid block ${b.type}`);
  if (b.type === 'table') {
    const t = b.table;
    for (const row of t.children) if (row.table_row.cells.length !== t.table_width) throw httpError(400, 'table row width mismatch');
  }
}

// --------------------------------------------------------------- fake Pipedrive
export class FakePipedrive {
  constructor() {
    this.deals = {};
    this.calls = [];
    this.nextId = 9000;
    this.dealFields = [
      { key: 'title', name: 'Title' },
      { key: 'value', name: 'Value' },
      { key: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345601', name: 'Policy Number', field_type: 'varchar' },
      { key: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345602', name: 'Line of Business', field_type: 'enum',
        options: [{ id: 31, label: 'Property All Risks' }, { id: 32, label: 'CAR' }, { id: 33, label: 'Cyber & Ransomware' }, { id: 34, label: 'D&O' }] },
      { key: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345603', name: 'Insurer', field_type: 'varchar' },
      { key: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345604', name: 'Policy Start Date', field_type: 'date' },
      { key: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345605', name: 'Policy End Date', field_type: 'date' },
      { key: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345606', name: 'Sum Insured', field_type: 'monetary' },
      { key: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345607', name: 'Commission Rate', field_type: 'double' },
    ];
  }
  key(name) { return this.dealFields.find((f) => f.name === name).key; }

  async handle(req) {
    this.calls.push({ method: req.method, url: req.url, body: req.body, node: req.node });
    if (req.credential !== 'pipedriveApi') throw httpError(401, 'missing Pipedrive credential');
    const u = new URL(req.url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (req.method === 'GET' && parts[1] === 'dealFields') return { success: true, data: clone(this.dealFields) };
    if (req.method === 'GET' && parts[1] === 'deals' && parts[2]) {
      const d = this.deals[parts[2]];
      if (!d) throw httpError(404, 'Deal not found');
      return { success: true, data: clone(d) };
    }
    if (req.method === 'POST' && parts[1] === 'deals') {
      if (!req.body || !req.body.title) throw httpError(400, 'title is required');
      const id = this.nextId++;
      this.deals[id] = { id, status: 'open', ...req.body };
      return { success: true, data: clone(this.deals[id]) };
    }
    throw httpError(400, `fake Pipedrive: unsupported ${req.method} ${u.pathname}`);
  }
}

// ---------------------------------------------------------------------- helpers
export function httpError(status, message) {
  const e = new Error(`HTTP ${status}: ${message}`);
  e.status = status;
  return e;
}
function clone(x) { return JSON.parse(JSON.stringify(x)); }

export function router(notion, pipedrive) {
  return async (req) => {
    if (req.url.startsWith('https://api.notion.com/')) return notion.handle(req);
    if (req.url.startsWith('https://api.pipedrive.com/')) return pipedrive.handle(req);
    throw new Error(`unexpected outbound request to ${req.url}`);
  };
}

export function loadWorkflows(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
