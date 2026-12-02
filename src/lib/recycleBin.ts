/**
 * Recycle bin — bring back records a shop deleted.
 *
 * Nothing a POS deletes is lost in the cloud: sync_events is append-only, so the record's last full
 * payload is still there before its delete event. A record is "in the bin" when its newest event is a
 * delete. Restoring appends an ordinary `create` event with that payload (plus `restored_from_bin: 1`,
 * which desktop 2.60+ lets past the deleting PC's own "I deleted this" marker), so every PC and the web
 * POS pick it up on their next pull and recompute balances.
 *
 * What came down with it comes back with it:
 *  - customer / vendor (force delete): their payments, custom bills and those bills' payments deleted
 *    in the same go, and the bills / purchases that were unlinked from them get linked again.
 *  - a single payment / expense / custom-bill payment: the cash-account entry the app removed with it.
 *  - a custom bill: its payments deleted with it.
 * Records whose id was used again by something newer are never in the bin (their newest event isn't a delete).
 */
import prisma from '../db';

export const RESTORABLE = [
  'customer', 'vendor', 'product', 'employee', 'expense',
  'customer_payment', 'vendor_payment',
  'customer_khata', 'vendor_khata', 'customer_khata_payment', 'vendor_khata_payment',
] as const;

const LABEL: Record<string, string> = {
  customer: 'Customer', vendor: 'Vendor', product: 'Product', employee: 'Employee', expense: 'Expense',
  customer_payment: 'Customer payment', vendor_payment: 'Vendor payment',
  customer_khata: 'Customer custom bill', vendor_khata: 'Vendor custom bill',
  customer_khata_payment: 'Custom bill payment (customer)', vendor_khata_payment: 'Custom bill payment (vendor)',
  account_txn: 'Cash account entry', sale: 'Bill', purchase: 'Purchase',
};

const ID_RE = '"id":"?([^",}]*)';
const WINDOW_BEFORE_MS = 30 * 60_000;   // a force delete queues children just before the parent
const WINDOW_AFTER_MS = 5 * 60_000;
const TXN_WINDOW_MS = 5 * 60_000;

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const parse = (s: string) => { try { return JSON.parse(s); } catch { return null; } };

export interface BinItem {
  entity_type: string;
  id: string;
  label: string;
  title: string;
  amount: number | null;
  deleted_at: string;
  last_seen: string;
  delete_event_id: number;
  payload: any;
}

// received_at is stored as UTC wall time (timestamp without zone); returned as ISO text so no driver can shift it.
type Row = { entity_type: string; eid: string; did: number; lid: number; deleted_at: string; last_seen: string; payload: string };

/** Records of these types whose newest event is a delete, newest delete first. */
async function deletedRecords(instanceId: string, types: readonly string[], opts: { eid?: string; from?: Date; to?: Date; limit?: number } = {}): Promise<Row[]> {
  const limit = Math.min(Math.max(opts.limit ?? 300, 1), 2000);
  return prisma.$queryRawUnsafe<Row[]>(`
    WITH ev AS (
      SELECT id, entity_type, operation, substring(payload from '${ID_RE}') AS eid
      FROM sync_events WHERE instance_id = $1 AND entity_type = ANY($2::text[])
    ), agg AS (
      SELECT entity_type, eid,
             MAX(id) FILTER (WHERE operation = 'delete')  AS did,
             MAX(id) FILTER (WHERE operation <> 'delete') AS lid
      FROM ev WHERE eid IS NOT NULL AND eid <> '' AND eid <> 'null'
      GROUP BY entity_type, eid
    )
    SELECT a.entity_type, a.eid, a.did, a.lid,
           to_char(d.received_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS deleted_at,
           to_char(l.received_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_seen, l.payload
    FROM agg a JOIN sync_events d ON d.id = a.did JOIN sync_events l ON l.id = a.lid
    WHERE a.did > a.lid
      AND ($3::text IS NULL OR a.eid = $3::text)
      AND ($4::text IS NULL OR d.received_at >= $4::text::timestamp)
      AND ($5::text IS NULL OR d.received_at <= $5::text::timestamp)
    ORDER BY a.did DESC
    LIMIT ${limit}`,
    instanceId, types as string[], opts.eid ?? null, opts.from?.toISOString() ?? null, opts.to?.toISOString() ?? null);
}

function describe(type: string, p: any): { title: string; amount: number | null } {
  if (!p) return { title: '—', amount: null };
  switch (type) {
    case 'customer': case 'vendor': case 'employee':
      return { title: [p.name, p.phone].filter(Boolean).join(' · ') || `#${p.id}`, amount: p.outstanding_balance != null ? num(p.outstanding_balance) : null };
    case 'product':
      return { title: [p.name, p.barcode].filter(Boolean).join(' · ') || `#${p.id}`, amount: p.price != null ? num(p.price) : null };
    case 'expense':
      return { title: [p.title || p.description, p.category].filter(Boolean).join(' · ') || `#${p.id}`, amount: num(p.amount) };
    case 'customer_khata': case 'vendor_khata':
      return { title: p.title || `Custom bill #${p.id}`, amount: num(p.total_amount) };
    default: {
      const when = String(p.date_added || p.date_created || p.created_at || '').slice(0, 10);
      const bits = [`Payment of Rs ${Math.round(num(p.amount)).toLocaleString('en-PK')}`, when, p.notes || p.note, p.payment_method || p.method].filter(Boolean);
      return { title: bits.join(' · '), amount: num(p.amount) };
    }
  }
}

const toItem = (r: Row): BinItem => {
  const p = parse(r.payload);
  const d = describe(r.entity_type, p);
  return {
    entity_type: r.entity_type, id: r.eid, label: LABEL[r.entity_type] || r.entity_type,
    title: d.title, amount: d.amount, deleted_at: new Date(r.deleted_at).toISOString(), last_seen: new Date(r.last_seen).toISOString(),
    delete_event_id: Number(r.did), payload: p,
  };
};

/** Party names for payments / bills so the list says whose they were. */
async function partyNames(instanceId: string, items: BinItem[]) {
  const want: Record<string, Set<string>> = { customer: new Set(), vendor: new Set() };
  for (const it of items) {
    const p = it.payload || {};
    if (p.customer_id != null) want.customer.add(String(p.customer_id));
    if (p.vendor_id != null) want.vendor.add(String(p.vendor_id));
  }
  const names: Record<string, Map<string, string>> = { customer: new Map(), vendor: new Map() };
  for (const type of ['customer', 'vendor'] as const) {
    const ids = [...want[type]];
    if (!ids.length) continue;
    const rows = await prisma.$queryRawUnsafe<{ eid: string; payload: string }[]>(`
      SELECT DISTINCT ON (eid) eid, payload FROM (
        SELECT id, payload, substring(payload from '${ID_RE}') AS eid FROM sync_events
        WHERE instance_id = $1 AND entity_type = $2 AND operation <> 'delete'
      ) x WHERE eid = ANY($3::text[]) ORDER BY eid, id DESC`, instanceId, type, ids);
    for (const r of rows) names[type].set(r.eid, parse(r.payload)?.name || '');
  }
  return names;
}

export async function listRecycleBin(instanceId: string, opts: { type?: string; limit?: number } = {}) {
  const types = opts.type && (RESTORABLE as readonly string[]).includes(opts.type) ? [opts.type] : RESTORABLE;
  const rows = await deletedRecords(instanceId, types, { limit: opts.limit ?? 300 });
  const items = rows.map(toItem);
  const names = await partyNames(instanceId, items);
  // Which parties are themselves in the bin (a payment can only come back with, or after, its customer).
  const deletedParties = new Set(items.filter(i => i.entity_type === 'customer' || i.entity_type === 'vendor').map(i => `${i.entity_type}:${i.id}`));
  return items.map(it => {
    const p = it.payload || {};
    const partyType = p.customer_id != null ? 'customer' : p.vendor_id != null ? 'vendor' : null;
    const partyId = partyType ? String(p[`${partyType}_id`]) : null;
    return {
      ...it,
      party: partyType ? { type: partyType, id: partyId, name: names[partyType].get(partyId!) || null, deleted: deletedParties.has(`${partyType}:${partyId}`) } : null,
    };
  });
}

type PlanEvent = { entity_type: string; operation: 'create' | 'update'; payload: any; label: string; title: string; amount: number | null; why: string };

/** Latest payload of one record (any operation), or null. */
async function latestEvent(instanceId: string, type: string, eid: string) {
  const r = await prisma.$queryRawUnsafe<{ id: number; operation: string; payload: string }[]>(`
    SELECT id, operation, payload FROM sync_events
    WHERE instance_id = $1 AND entity_type = $2 AND substring(payload from '${ID_RE}') = $3
    ORDER BY id DESC LIMIT 1`, instanceId, type, eid);
  return r[0] ? { ...r[0], data: parse(r[0].payload) } : null;
}

/** Bills / purchases whose newest event unlinked them from this party around the delete time. */
async function unlinkedRecords(instanceId: string, type: 'sale' | 'purchase', fk: string, partyId: string, from: Date, to: Date) {
  const recent = await prisma.$queryRawUnsafe<{ id: number; eid: string; payload: string }[]>(`
    SELECT id, substring(payload from '${ID_RE}') AS eid, payload FROM sync_events
    WHERE instance_id = $1 AND entity_type = $2 AND operation <> 'delete'
      AND received_at BETWEEN $3::text::timestamp AND $4::text::timestamp AND payload LIKE $5
    ORDER BY id DESC`, instanceId, type, from.toISOString(), to.toISOString(), `%"${fk}":null%`);
  const out: any[] = [];
  const seen = new Set<string>();
  for (const ev of recent) {
    if (!ev.eid || seen.has(ev.eid)) continue;
    seen.add(ev.eid);
    const latest = await latestEvent(instanceId, type, ev.eid);
    if (!latest || latest.id !== ev.id || latest.operation === 'delete') continue;   // changed again since — leave it
    const before = await prisma.$queryRawUnsafe<{ n: number }[]>(`
      SELECT COUNT(*)::int AS n FROM sync_events
      WHERE instance_id = $1 AND entity_type = $2 AND id < $3 AND substring(payload from '${ID_RE}') = $4
        AND (payload LIKE $5 OR payload LIKE $6 OR payload LIKE $7)`,
      instanceId, type, ev.id, ev.eid, `%"${fk}":${partyId},%`, `%"${fk}":${partyId}}%`, `%"${fk}":"${partyId}"%`);
    if (!before[0]?.n) continue;
    const data = parse(ev.payload);
    if (data) out.push(data);
  }
  return out;
}

/** What restoring this record would add — nothing is written. */
export async function planRestore(instanceId: string, type: string, id: string) {
  if (!(RESTORABLE as readonly string[]).includes(type)) throw new Error(`${type} can't be restored from here`);
  const [row] = await deletedRecords(instanceId, [type], { eid: String(id), limit: 1 });
  if (!row) throw new Error('Not in the recycle bin — it was never deleted, or it is already back');
  const main = toItem(row);
  const delAt = new Date(row.deleted_at).getTime();
  const from = new Date(delAt - WINDOW_BEFORE_MS), to = new Date(delAt + WINDOW_AFTER_MS);
  const events: PlanEvent[] = [];
  const warnings: string[] = [];
  const add = (t: string, payload: any, why: string, operation: 'create' | 'update' = 'create') => {
    const d = describe(t, payload);
    events.push({ entity_type: t, operation, payload: operation === 'create' ? { ...payload, restored_from_bin: 1 } : payload, label: LABEL[t] || t, title: d.title, amount: d.amount, why });
  };
  add(type, main.payload, 'The deleted record');

  const fkOf = (t: string) => (t.startsWith('customer') ? 'customer_id' : 'vendor_id');
  const sameParty = (p: any, fk: string) => p && String(p[fk]) === String(id);

  if (type === 'customer' || type === 'vendor') {
    const fk = fkOf(type);
    const kids = await deletedRecords(instanceId, [`${type}_payment`, `${type}_khata`], { from, to, limit: 2000 });
    const khataIds = new Set<string>();
    for (const k of kids.map(toItem)) {
      if (!sameParty(k.payload, fk)) continue;
      if (k.entity_type.endsWith('_khata')) khataIds.add(k.id);
      add(k.entity_type, k.payload, `Deleted with this ${type}`);
    }
    if (khataIds.size) {
      const kp = await deletedRecords(instanceId, [`${type}_khata_payment`], { from, to, limit: 2000 });
      for (const k of kp.map(toItem)) if (khataIds.has(String(k.payload?.khata_id))) add(k.entity_type, k.payload, 'Payment on a custom bill deleted with it');
    }
    const relinkType = type === 'customer' ? 'sale' : 'purchase';
    for (const s of await unlinkedRecords(instanceId, relinkType, fk, String(id), from, to)) {
      const d = { ...s, [fk]: isNaN(Number(id)) ? id : Number(id) };
      events.push({ entity_type: relinkType, operation: 'update', payload: d, label: LABEL[relinkType], title: s.invoice_no ? `INV ${s.invoice_no}` : s.bill_no ? `#${s.bill_no}` : `#${s.id}`, amount: num(s.total), why: `Linked back to this ${type}` });
    }
  } else {
    // Payments and bills can't come back to a party that is still deleted.
    const fk = type.startsWith('customer') ? 'customer_id' : type.startsWith('vendor') ? 'vendor_id' : null;
    if (fk && main.payload?.[fk] != null) {
      const party = await latestEvent(instanceId, fk.replace('_id', ''), String(main.payload[fk]));
      if (party?.operation === 'delete') warnings.push(`The ${fk.replace('_id', '')} this belongs to is deleted too — restore them first.`);
    }
    if (type === 'customer_khata' || type === 'vendor_khata') {
      const kp = await deletedRecords(instanceId, [`${type}_payment`], { from, to, limit: 2000 });
      for (const k of kp.map(toItem)) if (String(k.payload?.khata_id) === String(id)) add(k.entity_type, k.payload, 'Payment on this bill, deleted with it');
    }
  }

  // The cash-account entry removed together with a payment or expense (same amount, within 5 minutes).
  if (['customer_payment', 'vendor_payment', 'expense', 'customer_khata_payment', 'vendor_khata_payment'].includes(type)) {
    const amt = Math.abs(num(main.payload?.amount));
    if (amt > 0) {
      const txns = (await deletedRecords(instanceId, ['account_txn'], { from: new Date(delAt - TXN_WINDOW_MS), to: new Date(delAt + TXN_WINDOW_MS), limit: 200 }))
        .map(toItem).filter(t => Math.abs(Math.abs(num(t.payload?.amount)) - amt) < 0.01)
        .sort((a, b) => Math.abs(new Date(a.deleted_at).getTime() - delAt) - Math.abs(new Date(b.deleted_at).getTime() - delAt));
      if (txns[0]) add('account_txn', txns[0].payload, 'Cash-account entry removed with it');
      else warnings.push('No matching cash-account entry was found — the account balance may not include this amount.');
    }
  }

  return { item: main, events, warnings };
}

export async function applyRestore(instanceId: string, type: string, id: string) {
  const plan = await planRestore(instanceId, type, id);
  if (plan.warnings.some(w => w.includes('restore them first'))) throw new Error(plan.warnings[0]);
  // Parents first: party → custom bills → their payments → payments → cash entries → relinks.
  const order = (t: string) => ['customer', 'vendor', 'product', 'employee', 'expense'].includes(t) ? 0
    : t.endsWith('_khata') ? 1 : t.endsWith('_khata_payment') ? 2 : t.endsWith('_payment') ? 3 : t === 'account_txn' ? 4 : 5;
  const evs = [...plan.events].sort((a, b) => order(a.entity_type) - order(b.entity_type));
  await prisma.syncEvent.createMany({
    data: evs.map(e => ({ instance_id: instanceId, entity_type: e.entity_type, operation: e.operation, payload: JSON.stringify(e.payload) })),
  });
  return { restored: evs.length, events: evs.map(({ payload, ...rest }) => rest), warnings: plan.warnings };
}
