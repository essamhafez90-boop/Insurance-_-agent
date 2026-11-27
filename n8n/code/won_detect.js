// Detect a genuine "deal became Won" event from a Pipedrive webhook (v1 or v2 payload).
// Returns no items (workflow stops quietly) for anything else.
const input = $('Config').first().json;
let body = input.body !== undefined ? input.body : input;
if (typeof body === 'string') {
  try { body = JSON.parse(body); } catch (e) { return []; }
}
const meta = body.meta || {};
const isV2 = String(meta.version || '').startsWith('2') || (body.data !== undefined && body.current === undefined);
const entity = meta.entity || meta.object || (String(body.event || '').split('.')[1]) || 'deal';
const action = meta.action || String(body.event || '').split('.')[0];
if (entity !== 'deal' || ['delete', 'deleted'].includes(action)) return [];

const current = isV2 ? body.data : body.current;
const previous = body.previous || null;
if (!current || current.status !== 'won') return [];

let alreadyWon;
if (!previous) {
  alreadyWon = false;                       // e.g. deal created directly as won
} else if (Object.prototype.hasOwnProperty.call(previous, 'status')) {
  alreadyWon = previous.status === 'won';
} else {
  alreadyWon = isV2;                        // v2 'previous' lists changed fields only -> status unchanged
}
if (alreadyWon) return [];

const dealId = Number(current.id || meta.entity_id || meta.id);
if (!dealId) return [];
return [{ json: { dealId, webhookVersion: isV2 ? 2 : 1, receivedAt: new Date().toISOString() } }];
