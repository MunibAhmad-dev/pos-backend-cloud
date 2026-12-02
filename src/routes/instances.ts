import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { Prisma } from '@prisma/client';
import prisma from '../db';
import { rejectBlockedIp, allowAccountCreation, noteAccountCreated } from '../middleware/accountGuard';
import { requireInstance } from '../middleware/instanceAuth';
import { signMobileToken } from '../middleware/auth';
import '../types';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';

const router = Router();

/**
 * POST /api/instances/register
 *
 * Idempotent — returns existing api_key if mobile already registered.
 */
router.post('/register', rejectBlockedIp, async (req: Request, res: Response) => {
  const {
    instance_id, store_name, owner_name, owner_mobile, owner_email,
    store_address, business_name, license_key, fingerprint, app_version, branch_name,
    enabled_modules, active_modules, modules,
  } = req.body as Record<string, any>;

  // Normalise modules to a comma-separated string
  let activeModulesStr = '';
  if (typeof active_modules === 'string' && active_modules.trim()) {
    activeModulesStr = active_modules.trim();
  } else if (Array.isArray(enabled_modules) && enabled_modules.length) {
    activeModulesStr = enabled_modules.filter(Boolean).join(', ');
  } else if (modules && typeof modules === 'object') {
    activeModulesStr = Object.entries(modules).filter(([, v]) => v === true || v === 1).map(([k]) => k).join(', ');
  }

  if (!instance_id || !owner_mobile) {
    res.status(400).json({ success: false, error: 'instance_id and owner_mobile are required' });
    return;
  }

  const existing = await prisma.instance.findUnique({ where: { instance_id } });

  if (existing) {
    // Update metadata — only overwrite if the incoming value is non-empty
    await prisma.instance.update({
      where: { instance_id },
      data: {
        store_name:         store_name    || undefined,
        owner_name:         owner_name    || undefined,
        owner_email:        owner_email   || undefined,
        store_address:      store_address || undefined,
        business_name:      business_name || undefined,
        device_fingerprint: fingerprint   || undefined,
        app_version:        app_version   || undefined,
        branch_name:        branch_name   || undefined,
        last_seen:          new Date(),
        ...(activeModulesStr ? { active_modules: activeModulesStr } : {}),
      } as any,
    });

    return res.json({
      success: true,
      api_key:         existing.api_key,
      approval_status: existing.approval_status,
      license_plan:    existing.license_plan,
      license_expiry:  existing.license_expiry,
      message: 'Instance already registered. api_key returned.',
    });
  }

  // ── Mobile-number fallback ────────────────────────────────────────────────
  // A fresh install generates a NEW instance_id (UUID), so findUnique above
  // won't match the previously-approved record. Avoid creating a duplicate
  // pending entry by looking up the most-recent instance for this mobile number.
  const existingByMobile = await prisma.instance.findFirst({
    where:   { owner_mobile: owner_mobile.trim() },
    orderBy: { created_at: 'desc' },
  });
  if (existingByMobile) {
    await prisma.instance.update({
      where: { instance_id: existingByMobile.instance_id },
      data: {
        store_name:         store_name    || undefined,
        owner_name:         owner_name    || undefined,
        owner_email:        owner_email   || undefined,
        store_address:      store_address || undefined,
        business_name:      business_name || undefined,
        device_fingerprint: fingerprint   || undefined,
        app_version:        app_version   || undefined,
        branch_name:        branch_name   || undefined,
        last_seen:          new Date(),
        ...(activeModulesStr ? { active_modules: activeModulesStr } : {}),
      } as any,
    });
    return res.json({
      success:         true,
      api_key:         existingByMobile.api_key,
      instance_id:     existingByMobile.instance_id,   // tell client to re-anchor to this ID
      approval_status: existingByMobile.approval_status,
      license_plan:    existingByMobile.license_plan,
      license_expiry:  existingByMobile.license_expiry,
      message:         'Existing instance reconnected via mobile number.',
    });
  }
  // ─────────────────────────────────────────────────────────────────────────

  // Genuinely new instance — per-IP creation limit first
  if (!allowAccountCreation(req, res)) return;

  // resolve license if provided
  const api_key = uuidv4();
  let license_plan   = 'none';
  let license_expiry: string | null = null;

  if (license_key) {
    const lic = await prisma.licenseKey.findFirst({
      where: { license_key, is_active: true },
    });
    if (lic) {
      license_plan   = lic.plan;
      license_expiry = lic.expires_at ?? null;
      await prisma.licenseKey.update({
        where: { license_key },
        data:  { instance_id },
      });
    }
  }

  await prisma.instance.create({
    data: {
      instance_id,
      store_name:         store_name    || '',
      owner_name:         owner_name    || '',
      owner_mobile,
      owner_email:        owner_email   || '',
      store_address:      store_address || '',
      business_name:      business_name || '',
      api_key,
      license_key:        license_key   || '',
      license_plan,
      license_expiry,
      device_fingerprint: fingerprint   || '',
      app_version:        app_version   || '',
      branch_name:        branch_name   || 'Main Branch',
      approval_status:    'pending',
      active_modules:     activeModulesStr,
    } as any,
  });
  noteAccountCreated(req);

  res.status(201).json({
    success: true,
    api_key,
    approval_status: 'pending',
    license_plan,
    license_expiry,
    message: 'Instance registered. Awaiting admin approval.',
  });
});

/**
 * GET /api/instances/status   [instanceAuth]
 */
// ─── Staff sign-in for the web POS ────────────────────────────────────────────
// The desktop syncs its staff accounts (pos_user rows, password encrypted with the desktop's key).
// The web POS asks "who is working?" — the password is checked HERE, so stored passwords never need
// to be handled by the browser.
const STAFF_ENC_KEY = crypto.createHash('sha256').update('OsaTechPOS_UserKey_2024!@#Munib').digest(); // same as the desktop app
function decryptStaffPassword(enc: string): string {
  try {
    const [ivH, dataH] = String(enc || '').split(':');
    const d = crypto.createDecipheriv('aes-256-cbc', STAFF_ENC_KEY, Buffer.from(ivH, 'hex'));
    return Buffer.concat([d.update(Buffer.from(dataH, 'hex')), d.final()]).toString('utf8');
  } catch { return ''; }
}
async function loadStaff(instanceId: string): Promise<any[]> {
  const evs = await prisma.syncEvent.findMany({
    where: { instance_id: instanceId, entity_type: 'pos_user' }, orderBy: { id: 'asc' },
    select: { operation: true, payload: true },
  });
  const byId = new Map<string, any>();
  for (const e of evs) {
    let p: any; try { p = JSON.parse(e.payload); } catch { continue; }
    if (!p || p.id == null) continue;
    const k = String(p.id);
    if (e.operation === 'delete') byId.delete(k); else byId.set(k, { ...(byId.get(k) || {}), ...p });
  }
  return [...byId.values()].filter(u => Number(u.is_active ?? 1) === 1 && u.username);
}

/** GET /api/instances/staff — who can sign in on the web POS (names and roles only). */
router.get('/staff', requireInstance, async (req: Request, res: Response) => {
  try {
    const inst = req.instance!;
    const users = (await loadStaff(inst.instance_id)).map(u => ({ id: u.id, full_name: u.full_name || u.username, username: u.username, role: u.role || 'staff' }));
    res.json({ success: true, owner: { name: (inst as any).owner_name || inst.store_name || 'Owner' }, users });
  } catch (e: any) { res.status(500).json({ success: false, error: e.message }); }
});

/** POST /api/instances/staff-login { username | owner: true, password } */
router.post('/staff-login', requireInstance, async (req: Request, res: Response) => {
  // Wrong password answers 200 { success: false } — never 401, which clients read as "the shop's key is invalid".
  try {
    const inst = req.instance!;
    const { username, password, owner } = req.body as { username?: string; password?: string; owner?: boolean };
    const pw = String(password || '').trim();
    if (!pw) { res.json({ success: false, error: 'Enter the password' }); return; }
    if (owner) {
      const hash = (inst as any).password_hash;
      if (!hash) { res.status(400).json({ success: false, error: 'This shop has no account password yet — ask OsaTech to set one.' }); return; }
      if (!(await bcrypt.compare(pw, hash))) { res.json({ success: false, error: 'Incorrect password' }); return; }
      res.json({ success: true, user: { id: 0, full_name: (inst as any).owner_name || 'Owner', username: (inst as any).owner_mobile || 'owner', role: 'owner' } });
      return;
    }
    const u = (await loadStaff(inst.instance_id)).find(x => String(x.username).toLowerCase() === String(username || '').trim().toLowerCase());
    if (!u) { res.json({ success: false, error: 'No such staff account' }); return; }
    if (decryptStaffPassword(u.password_enc) !== pw) { res.json({ success: false, error: 'Incorrect password' }); return; }
    res.json({ success: true, user: { id: u.id, full_name: u.full_name || u.username, username: u.username, role: u.role || 'staff' } });
  } catch (e: any) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/status', requireInstance, (req: Request, res: Response) => {
  const inst = req.instance!;
  res.json({
    success:          true,
    instance_id:      inst.instance_id,
    approval_status:  inst.approval_status,
    license_key:      inst.license_key || null,
    license_plan:     inst.license_plan,
    license_expiry:   inst.license_expiry,
    license_revoked:  inst.license_revoked || 0,
    block_reason:     inst.block_reason || null,
    store_name:       inst.store_name,
    cloud_blocked:    (inst as any).cloud_blocked    ?? false,
    db_upload_status: (inst as any).db_upload_status ?? 'none',
  });
});

/**
 * POST /api/instances/request-db-upload   [instanceAuth]
 * Body: { note?: string }
 *
 * Store owner asks admin permission to upload their full database.
 * Creates a pending request the admin can approve/reject from the dashboard.
 */
router.post('/request-db-upload', requireInstance, async (req: Request, res: Response) => {
  const inst = req.instance!;
  const { note } = req.body as { note?: string };

  const current = (inst as any).db_upload_status ?? 'none';

  // Already approved — no need to re-request
  if (current === 'approved') {
    res.json({ success: true, db_upload_status: 'approved', message: 'Upload already approved — proceed with the upload.' });
    return;
  }

  await prisma.instance.update({
    where: { instance_id: inst.instance_id },
    data: {
      db_upload_status: 'requested',
      db_upload_note:   note?.trim() || '',
    } as any,
  });

  res.json({
    success:          true,
    db_upload_status: 'requested',
    message:          'Upload request sent. You will be notified when the admin approves it.',
  });
});

/**
 * POST /api/instances/complete-db-upload   [instanceAuth]
 *
 * Called by the POS after a successful upload to reset the request status.
 */
router.post('/complete-db-upload', requireInstance, async (req: Request, res: Response) => {
  const inst = req.instance!;
  await prisma.instance.update({
    where: { instance_id: inst.instance_id },
    data:  { db_upload_status: 'none', db_upload_note: '' } as any,
  });
  res.json({ success: true, db_upload_status: 'none', message: 'Upload marked complete.' });
});

/**
 * POST /api/instances/heartbeat   [instanceAuth]
 */
router.post('/heartbeat', requireInstance, async (req: Request, res: Response) => {
  const inst = req.instance!;
  const { store_name, total_sales, total_revenue, total_customers, total_products, operating_mode, app_version, enabled_modules, active_modules, modules } = req.body as Record<string, any>;

  // Build active_modules string from whichever format the POS sent
  let activeModulesStr: string | undefined;
  if (typeof active_modules === 'string' && active_modules.trim()) {
    activeModulesStr = active_modules.trim();
  } else if (Array.isArray(enabled_modules) && enabled_modules.length) {
    activeModulesStr = enabled_modules.filter(Boolean).join(', ');
  } else if (modules && typeof modules === 'object') {
    activeModulesStr = Object.entries(modules).filter(([, v]) => v === true || v === 1).map(([k]) => k).join(', ');
  }

  await prisma.instance.update({
    where: { instance_id: inst.instance_id },
    data: {
      last_seen:       new Date(),
      store_name:      store_name    || undefined,
      total_sales:     total_sales   != null ? Number(total_sales)   : undefined,
      total_revenue:   total_revenue != null ? Number(total_revenue) : undefined,
      total_customers: total_customers != null ? Number(total_customers) : undefined,
      total_products:  total_products  != null ? Number(total_products)  : undefined,
      operating_mode:  operating_mode === 'sales' ? 'sales' : operating_mode === 'full' ? 'full' : undefined,
      app_version:     app_version   || undefined,
      ...(activeModulesStr !== undefined ? { active_modules: activeModulesStr } : {}),
    },
  } as any);

  const updated = await prisma.instance.findUnique({
    where:  { instance_id: inst.instance_id },
    select: { approval_status: true, license_plan: true, license_expiry: true,
              block_reason: true, cloud_blocked: true, db_upload_status: true },
  });

  res.json({
    success:          true,
    approval_status:  updated?.approval_status,
    license_plan:     updated?.license_plan,
    license_expiry:   updated?.license_expiry,
    cloud_blocked:    updated?.cloud_blocked    ?? false,
    db_upload_status: (updated as any)?.db_upload_status ?? 'none',
    message: updated?.approval_status === 'blocked'
               ? (updated.block_reason || 'Account blocked')
               : (updated?.cloud_blocked ? (updated.block_reason || 'Cloud sync blocked by administrator') : null),
  });
});

/**
 * GET /api/instances/notifications   [instanceAuth]
 *
 * Returns unread notifications and marks them read in one transaction.
 */
router.get('/notifications', requireInstance, async (req: Request, res: Response) => {
  const instanceId = req.instance!.instance_id;
  // ?peek=1 (web POS): recent active notices whether or not a PC already read them, and nothing is
  // marked read — so the browser can't swallow a popup the shop's PCs still need to show.
  const peek = String(req.query.peek || '') === '1';

  const now = new Date();

  // Find unread active notifications — exclude expired ones
  const notifications = await prisma.notification.findMany({
    where: {
      is_active: true,
      OR: [{ target_instance_id: null }, { target_instance_id: instanceId }],
      ...(peek
        ? { sent_at: { gte: new Date(now.getTime() - 14 * 86_400_000) } }
        : { notification_reads: { none: { instance_id: instanceId } } }),
      // Show if not expired (expires_at IS NULL means permanent)
      AND: [{ OR: [{ expires_at: null }, { expires_at: { gt: now } }] }],
    },
    orderBy: { sent_at: 'desc' },
    take:    20,
    select:  { id: true, title: true, body: true, sent_at: true, display_type: true, style: true, expires_at: true },
  });

  // Mark all as read
  if (!peek && notifications.length > 0) {
    await prisma.notificationRead.createMany({
      data:           notifications.map(n => ({ notification_id: n.id, instance_id: instanceId })),
      skipDuplicates: true,
    });
  }

  // Also return current active marquee notifications (re-send even if read — for display)
  const marquees = await prisma.notification.findMany({
    where: {
      is_active: true,
      display_type: 'marquee',
      OR: [{ target_instance_id: null }, { target_instance_id: instanceId }],
      AND: [{ OR: [{ expires_at: null }, { expires_at: { gt: now } }] }],
    },
    orderBy: { sent_at: 'desc' },
    take: 5,
    select: { id: true, title: true, body: true, sent_at: true, display_type: true, style: true, expires_at: true },
  });

  res.json({ success: true, data: notifications, marquees });
});

/**
 * GET /api/instances/export   [instanceAuth]
 *
 * Returns all synced data for this instance in POS-compatible format.
 */
router.get('/export', requireInstance, async (req: Request, res: Response) => {
  const instanceId = req.instance!.instance_id;

  // A full export genuinely needs every event this instance has ever synced
  // — unlike pull-data/analytics, there's no smaller "correct" scope to bound
  // it to. But loading that in one findMany() (previously no `take` at all)
  // meant Postgres would hand back a single unbounded result set and Node
  // would hold the whole thing in memory at once — on a long-running store
  // that's easily hundreds of MB, on a single-process 400MB-capped backend.
  // Reading it in fixed-size batches keeps peak memory bounded to one batch
  // regardless of total history size, and yielding to the event loop between
  // batches lets other shops' requests get served in between rather than
  // this one call monopolizing the process for its entire duration.
  const EXPORT_BATCH_SIZE = 5000;
  const entityMap: Record<string, Map<string, any>> = {};
  const deletedKeys: Record<string, Set<string>> = {};
  let cursorId = 0;
  let rawEventCount = 0;
  for (;;) {
    const batch = await prisma.syncEvent.findMany({
      where:   { instance_id: instanceId, id: { gt: cursorId } },
      orderBy: { id: 'asc' },
      take:    EXPORT_BATCH_SIZE,
    });
    if (batch.length === 0) break;
    rawEventCount += batch.length;

    for (const event of batch) {
      const type = event.entity_type;
      if (!entityMap[type]) entityMap[type] = new Map();
      let payload: any = null;
      try { payload = JSON.parse(event.payload); } catch { continue; }
      if (!payload) continue;
      const key = String(payload?.id ?? payload?.barcode ?? event.id);
      if (event.operation === 'delete') { entityMap[type].delete(key); (deletedKeys[type] ||= new Set()).add(key); }
      else { entityMap[type].set(key, payload); deletedKeys[type]?.delete(key); }
    }

    cursorId = batch[batch.length - 1].id;
    if (batch.length < EXPORT_BATCH_SIZE) break;
    await new Promise(r => setImmediate(r)); // yield — let other requests interleave
  }

  const structured: Record<string, any[]> = {};
  for (const [type, items] of Object.entries(entityMap)) {
    structured[type] = Array.from(items.values());
  }

  // ── Fallbacks for data that may exist in flattened tables even without full sync events ──
  const fallbackSales = structured.sale?.length ? [] :
    await prisma.instanceSale.findMany({ where: { instance_id: instanceId }, orderBy: { date_created: 'asc' } });

  // Inventory batches: purchase payloads carry their lines, and batches also arrive as their own events.
  // Merge both — separate events win, deleted batches stay deleted. (Using only one source dropped every
  // purchase's lines as soon as a single standalone batch event existed.)
  const batchById = new Map<string, any>();
  for (const pur of structured.purchase || []) {
    if (Array.isArray((pur as any).items)) {
      for (const b of (pur as any).items) {
        const k = String(b?.id ?? '');
        if (k && !deletedKeys.inventory_batch?.has(k)) batchById.set(k, b);
      }
    }
  }
  for (const b of structured.inventory_batch || []) batchById.set(String(b?.id), b);
  const invBatches: any[] = Array.from(batchById.values());

  // Settings: use synced settings_info if available, otherwise use instance fields
  const settingsRow: any = (structured.settings || [])[0] || null;

  res.json({
    exported_at:            new Date().toISOString(),
    // ── Settings (store info) ────────────────────────────────────────────────
    // Returned as a 1-row array so import-data handler processes it like a table
    settings: settingsRow
      ? [{ id: 1, ...settingsRow }]
      : [{
          id: 1,
          store_name:      req.instance!.store_name,
          owner_full_name: req.instance!.owner_name,
          owner_mobile:    req.instance!.owner_mobile,
          store_phone:     req.instance!.owner_mobile,
          business_name:   req.instance!.store_name,
        }],
    // ── Core ────────────────────────────────────────────────────────────────
    products:               structured.product          || [],
    customers:              structured.customer         || [],
    vendors:                structured.vendor           || [],
    employees:              structured.employee         || [],
    employee_advances:      structured.employee_advance || [],
    // ── Sales ───────────────────────────────────────────────────────────────
    sales:                  structured.sale?.length     ? structured.sale : fallbackSales,
    sale_items:             structured.sale_item        || [],
    sale_returns:           structured.sale_return      || [],
    sale_return_items:      structured.sale_return_item || [],
    // ── Purchases & Stock ────────────────────────────────────────────────────
    purchases:              structured.purchase         || [],
    inventory_batches:      invBatches,
    product_batches:        structured.product_batch    || [],
    purchase_returns:       structured.purchase_return  || [],
    purchase_return_items:  structured.purchase_return_item || [],
    stock_adjustments:      structured.stock_adjustment || [],
    // ── Payments ────────────────────────────────────────────────────────────
    customer_payments:      structured.customer_payment || [],
    vendor_payments:        structured.vendor_payment   || [],
    // ── Finance ─────────────────────────────────────────────────────────────
    expenses:               structured.expense          || [],
    accounts:               structured.account          || [],
    account_txns:           structured.account_txn      || [],
    registers:              structured.register         || [],
    financial_transactions: structured.financial_transaction || [],
    // ── Warranty ────────────────────────────────────────────────────────────
    warranty_claims:        structured.warranty_claim || [],
    // ── Custom Bills, cheques, route book, DMS — keyed by the desktop's table names. A cloud restore
    //    wipes local tables first, so anything missing here was lost on "Fetch All Data from Cloud". ──
    vendor_khata:              structured.vendor_khata || [],
    vendor_khatas:             structured.vendor_khata || [],   // older desktop builds
    vendor_khata_payments:     structured.vendor_khata_payment || [],
    customer_khata:            structured.customer_khata || [],
    customer_khata_payments:   structured.customer_khata_payment || [],
    vendor_cheques:            structured.vendor_cheque || [],
    customer_locations:        structured.customer_location || [],
    customer_location_members: structured.customer_location_member || [],
    dms_companies:             structured.dms_company || [],
    dms_orders:                structured.dms_order || [],
    dms_recoveries:            structured.dms_recovery || [],
    dms_partnerships:          structured.dms_partnership || [],
    dms_partner_drawings:      structured.dms_partner_drawing || [],
    customer_product_prices:   structured.customer_product_price || [],
    // ── History ─────────────────────────────────────────────────────────────
    entity_history:         structured.entity_history || [],
    // Who did what (desktop + web POS) — the web POS Activity page; a desktop sign-in also restores it.
    activity_log:           structured.activity_log || [],
    // ── Meta ────────────────────────────────────────────────────────────────
    raw_events_count:       rawEventCount,
  });
});

// ─── Branch listing (instance-authenticated) ─────────────────────────────────

/**
 * GET /api/instances/branches   [instanceAuth]
 *
 * Returns all child instances (branches) that registered under this parent.
 * Used by the local POS Branches page to show linked branch devices.
 */
router.get('/branches', requireInstance, async (req: Request, res: Response) => {
  const instanceId = req.instance!.instance_id;

  const branches = await prisma.instance.findMany({
    where:   { parent_instance_id: instanceId } as any,
    orderBy: { created_at: 'desc' },
    select: {
      instance_id:    true,
      store_name:     true,
      branch_name:    true,
      branch_code:    true,
      owner_mobile:   true,
      approval_status:true,
      last_seen:      true,
      app_version:    true,
      total_sales:    true,
      total_revenue:  true,
    } as any,
  });

  res.json({ success: true, data: branches, total: branches.length });
});

/**
 * GET /api/instances/parent   [instanceAuth]
 *
 * For a branch instance — returns the parent's basic info.
 * Returns null data if this instance has no parent.
 */
router.get('/parent', requireInstance, async (req: Request, res: Response) => {
  const parentId = (req.instance as any).parent_instance_id;

  if (!parentId) {
    res.json({ success: true, data: null });
    return;
  }

  const parent = await prisma.instance.findUnique({
    where: { instance_id: parentId },
    select: {
      instance_id:    true,
      store_name:     true,
      branch_name:    true,
      owner_mobile:   true,
      approval_status:true,
      last_seen:      true,
    } as any,
  });

  res.json({ success: true, data: parent ?? null });
});

// ─── Cloud entity counts ─────────────────────────────────────────────────────
/**
 * GET /api/instances/cloud-counts   [instanceAuth]
 *
 * Returns the count of DISTINCT entities in the cloud for each entity type.
 * Uses DISTINCT deduplication (latest event wins per entity id) so the number
 * matches what "Fetch from Cloud" would actually restore.
 */
router.get('/cloud-counts', requireInstance, async (req: Request, res: Response) => {
  const instanceId = req.instance!.instance_id;

  // Count live entities per type: latest event per (entity_type, id) must not be a delete.
  const rows = await prisma.$queryRaw<Array<{ entity_type: string; distinct_count: bigint }>>(
    Prisma.sql`
      WITH latest AS (
        SELECT entity_type,
               (payload::jsonb)->>'id' AS entity_id,
               operation,
               ROW_NUMBER() OVER (
                 PARTITION BY entity_type, (payload::jsonb)->>'id'
                 ORDER BY id DESC
               ) AS rn
        FROM   sync_events
        WHERE  instance_id = ${instanceId}
      )
      SELECT entity_type,
             COUNT(DISTINCT entity_id) AS distinct_count
      FROM   latest
      WHERE  rn = 1
        AND  operation != 'delete'
      GROUP  BY entity_type
    `
  );

  const counts: Record<string, number> = {};
  for (const row of rows) {
    counts[row.entity_type] = Number(row.distinct_count ?? 0);
  }

  res.json({ success: true, data: counts });
});

// ─── Sync Status (for POS Settings "What's backed up") ───────────────────────
/**
 * GET /api/instances/sync-status   [instanceAuth]
 *
 * Returns a breakdown of what's been synced to the cloud vs what's still local.
 * The POS Settings page uses this to show "X products synced, Y pending" etc.
 */
router.get('/sync-status', requireInstance, async (req: Request, res: Response) => {
  const instanceId = req.instance!.instance_id;

  // Count distinct entity types that have been synced
  const syncedCounts = await prisma.syncEvent.groupBy({
    by:        ['entity_type'],
    where:     { instance_id: instanceId },
    _count:    { _all: true },
  });

  const syncedByType: Record<string, number> = {};
  for (const row of syncedCounts) {
    syncedByType[row.entity_type] = row._count._all;
  }

  const lastEvent = await prisma.syncEvent.findFirst({
    where:   { instance_id: instanceId },
    orderBy: { received_at: 'desc' },
    select:  { received_at: true },
  });

  const salesCount = await prisma.instanceSale.count({ where: { instance_id: instanceId } });

  res.json({
    success: true,
    data: {
      instance_id:    instanceId,
      last_synced_at: lastEvent?.received_at ?? null,
      synced_sales:   salesCount,
      by_entity:      syncedByType,
      total_events:   Object.values(syncedByType).reduce((s, v) => s + v, 0),
    },
  });
});

// ─── Mobile Token Exchange ────────────────────────────────────────────────────
/**
 * POST /api/instances/mobile-token   [instanceAuth]
 *
 * Called by the POS app (or from the mobile app's "Sign in with store" flow).
 * Returns a long-lived JWT scoped to this instance for mobile app access.
 *
 * Requirements:
 *  - Instance must be approved
 *  - Admin must have enabled mobile_access for this instance
 *
 * The POS app calls this after the admin enables mobile access, saves the token
 * to local settings, and shows it to the store owner in the Settings screen.
 *
 * The mobile app can then use this token directly as a "sign in with store" credential.
 */
router.post('/mobile-token', requireInstance, async (req: Request, res: Response) => {
  const inst = req.instance!;

  // pending = waiting for admin to approve the store
  if (inst.approval_status === 'pending') {
    res.status(403).json({
      success:   false,
      error:     'pending',
      message:   'Your store is pending approval. Please contact OsaTech admin to approve your store first.',
    });
    return;
  }

  // Fetch latest mobile_access flag fresh from DB (admin may have just toggled it)
  const row = await prisma.instance.findUnique({
    where:  { instance_id: inst.instance_id },
    select: { mobile_access: true, store_name: true, owner_mobile: true, approval_status: true },
  });

  if (!row) {
    res.status(404).json({ success: false, error: 'Instance not found' });
    return;
  }

  if (!row.mobile_access) {
    res.status(403).json({
      success: false,
      error:   'mobile_not_enabled',
      message: 'Mobile app access is not enabled for your store. Contact OsaTech admin to enable it from the admin panel.',
    });
    return;
  }

  const token = signMobileToken({
    instance_id:  inst.instance_id,
    store_name:   row.store_name   || inst.instance_id,
    owner_mobile: row.owner_mobile || '',
    scope:        'mobile',
  });

  res.json({
    success: true,
    mobile_token: token,
    instance_id:  inst.instance_id,
    store_name:   row.store_name,
    // Tell the mobile app what to display on the login screen
    login_hint:   `Sign in as: ${row.store_name || inst.instance_id}`,
  });
});

/**
 * GET /api/instances/mobile-status   [instanceAuth]
 *
 * Lightweight endpoint the POS app polls to check if mobile access was
 * enabled/disabled since the last check.
 */
router.get('/mobile-status', requireInstance, async (req: Request, res: Response) => {
  const inst = req.instance!;
  const row = await prisma.instance.findUnique({
    where:  { instance_id: inst.instance_id },
    select: { mobile_access: true },
  });
  res.json({ success: true, mobile_access: !!row?.mobile_access });
});

/**
 * GET /api/instances/dashboard   [instanceAuth]
 *
 * Lightweight dashboard KPIs for this store only.
 */
router.get('/dashboard', requireInstance, async (req: Request, res: Response) => {
  const instanceId = req.instance!.instance_id;
  const inst = req.instance!;

  // Aggregated in Postgres, not loaded into Node memory — the old version
  // pulled the instance's ENTIRE sales history into a JS array just to sum
  // it, which on a large/long-running store could be a multi-hundred-MB
  // load on a single-process, memory-capped backend shared by every shop.
  // date_created is a STRING column holding two formats: ISO ("2026-08-01T14:00:00.000Z",
  // web clients) and SQLite localtime ("2026-08-01 19:00:00", desktop). Comparing
  // against a full ISO timestamp breaks lexicographically for desktop rows
  // (' ' < 'T'), silently excluding every desktop sale from today/month revenue.
  // A date-only floor ("2026-08-01") compares correctly against BOTH formats.
  // Floors are taken in Pakistan time (UTC+5) — the server runs in UTC, so its own
  // midnight put 00:00–05:00 PKT sales on the wrong day.
  const pkNow = new Date(Date.now() + 5 * 3600_000).toISOString();
  const todayFloor = pkNow.slice(0, 10);
  const monthFloor = `${pkNow.slice(0, 7)}-01`;

  // Revenue statuses on the desktop: completed / paid / partial, in any case.
  const activeStatus = {
    OR: ['completed', 'paid', 'partial'].map((s) => ({ status: { equals: s, mode: 'insensitive' as const } })),
  };

  const [todayAgg, monthAgg, totalAgg] = await Promise.all([
    prisma.instanceSale.aggregate({
      where: { instance_id: instanceId, ...activeStatus, date_created: { gte: todayFloor } },
      _sum: { total: true },
    }),
    prisma.instanceSale.aggregate({
      where: { instance_id: instanceId, ...activeStatus, date_created: { gte: monthFloor } },
      _sum: { total: true },
    }),
    prisma.instanceSale.aggregate({
      where: { instance_id: instanceId, ...activeStatus },
      _sum: { total: true },
      _count: { _all: true },
    }),
  ]);

  const todayRevenue = Number(todayAgg._sum.total || 0);
  const monthRevenue = Number(monthAgg._sum.total || 0);
  const totalRevenue = Number(totalAgg._sum.total || 0);
  const totalSales   = totalAgg._count._all;

  // Counts from sync_events
  const counts = await prisma.syncEvent.groupBy({
    by: ['entity_type'],
    where: { instance_id: instanceId, operation: { not: 'delete' } },
    _count: { _all: true },
  });
  const countMap: Record<string, number> = {};
  for (const c of counts) countMap[c.entity_type] = c._count._all;

  res.json({
    success: true,
    data: {
      store_name:      inst.store_name,
      approval_status: inst.approval_status,
      license_plan:    inst.license_plan,
      license_expiry:  inst.license_expiry,
      today_revenue:   todayRevenue,
      month_revenue:   monthRevenue,
      total_revenue:   totalRevenue,
      total_sales:     totalSales,
      total_products:  inst.total_products  ?? countMap['product']  ?? 0,
      total_customers: inst.total_customers ?? countMap['customer'] ?? 0,
    },
  });
});

/**
 * GET /api/instances/analytics   [instanceAuth]
 * Query: date_from, date_to (ISO strings, optional)
 *
 * Store-scoped analytics: sales trend, top products, P&L.
 */
router.get('/analytics', requireInstance, async (req: Request, res: Response) => {
  const instanceId = req.instance!.instance_id;
  const { date_from, date_to } = req.query as Record<string, string>;

  const from = date_from ? new Date(date_from) : new Date(Date.now() - 30 * 86400000);
  const to   = date_to   ? new Date(date_to)   : new Date();
  // Hard safety caps on every query below — the previous version had NO limit
  // on any of these (two of the four had no date filter at all, regardless of
  // the date_from/date_to the caller passed in), so a store with enough
  // history could load its entire lifetime of events into this one request.
  // On a single-process, 400MB-capped backend shared by every shop, that's
  // enough to OOM the whole service, not just slow down this one call.
  const ANALYTICS_ROW_CAP = 20_000;

  // Sales by day — date_created is a string column holding BOTH ISO (web) and
  // SQLite localtime (desktop) formats, so full-timestamp string comparison is
  // broken at the boundaries (' ' < 'T'). Query with widened date-only floors
  // (which compare correctly against both formats), then filter precisely in
  // JS with real Date parsing. Cancelled sales are excluded — they are not
  // revenue.
  const dayFloorStr = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const dayAfterTo = new Date(to.getTime() + 86400000);
  const salesRaw = await prisma.instanceSale.findMany({
    where: {
      instance_id: instanceId,
      OR: ['completed', 'paid', 'partial'].map((st) => ({ status: { equals: st, mode: 'insensitive' as const } })),
      date_created: { gte: dayFloorStr(new Date(from.getTime() - 86400000)), lt: dayFloorStr(dayAfterTo) },
    },
    select: { total: true, date_created: true },
    orderBy: { date_created: 'asc' },
    take: ANALYTICS_ROW_CAP,
  });
  const parseDate = (s: string) => new Date(s.includes('T') ? s : s.replace(' ', 'T'));
  const sales = salesRaw.filter((s) => {
    if (!s.date_created) return false;
    const d = parseDate(s.date_created);
    return !isNaN(d.getTime()) && d >= from && d <= to;
  });

  const salesByDayMap: Record<string, { revenue: number; count: number }> = {};
  for (const s of sales) {
    if (!s.date_created) continue;
    const day = s.date_created.slice(0, 10);
    if (!salesByDayMap[day]) salesByDayMap[day] = { revenue: 0, count: 0 };
    salesByDayMap[day].revenue += Number(s.total || 0);
    salesByDayMap[day].count   += 1;
  }
  const salesByDay = Object.entries(salesByDayMap).map(([day, v]) => ({ day, ...v }));

  // Product price/name lookup (sale_item lines often carry no line total, so
  // revenue must be derived from quantity × the product's price). Reference
  // data, not time-series, so no date bound applies — just a hard row cap.
  const productInfoEvents = await prisma.syncEvent.findMany({
    where: { instance_id: instanceId, entity_type: 'product', operation: { not: 'delete' } },
    select: { payload: true },
    take: ANALYTICS_ROW_CAP,
  });
  const priceById: Record<string, number> = {};
  const costById: Record<string, number> = {};
  const nameById: Record<string, string> = {};
  for (const e of productInfoEvents) {
    try {
      const p = JSON.parse(e.payload) as any;
      const id = String(p.id);
      priceById[id] = Number(p.price ?? p.sale_price ?? 0);
      costById[id]  = Number(p.purchase_price ?? p.cost_price ?? p.cost ?? 0);
      nameById[id]  = p.name ?? p.product_name ?? id;
    } catch { continue; }
  }

  // Top products from sale_item events — previously had NO date filter at
  // all (unlike the sales query above), so it loaded every sale_item ever
  // synced regardless of the requested range. Bounded by received_at now,
  // same range as the sales query.
  const productEvents = await prisma.syncEvent.findMany({
    where: {
      instance_id: instanceId, entity_type: 'sale_item',
      received_at: { gte: from, lte: to },
    },
    select: { payload: true, operation: true },
    orderBy: { id: 'asc' },
    take: ANALYTICS_ROW_CAP,
  });

  // Latest version per sale_item id — re-synced/edited lines were counted once per event.
  const latestItems = new Map<string, any>();
  for (const e of productEvents) {
    try {
      const p = JSON.parse(e.payload) as any;
      const key = String(p.id ?? Math.random());
      if (e.operation === 'delete') latestItems.delete(key);
      else latestItems.set(key, p);
    } catch { continue; }
  }
  const productMap: Record<string, { name: string; quantity: number; revenue: number }> = {};
  for (const p of latestItems.values()) {
    const pid = String(p.product_id ?? '');
    const key = pid || String(p.product_name || p.name || '');
    if (!key) continue;
    const qty = Number(p.quantity ?? p.qty ?? 0);
    // Prefer an explicit line total; fall back to unit price × qty.
    let lineRev = Number(p.total ?? p.subtotal ?? p.line_total ?? p.total_price ?? p.amount ?? 0);
    if (!lineRev) {
      const unit = Number(p.price ?? p.unit_price ?? p.sale_price ?? priceById[pid] ?? 0);
      lineRev = unit * qty;
    }
    if (!productMap[key]) {
      productMap[key] = { name: p.product_name || p.name || nameById[pid] || key, quantity: 0, revenue: 0 };
    }
    productMap[key].quantity += qty;
    productMap[key].revenue  += lineRev;
  }
  const topProducts = Object.entries(productMap)
    .map(([id, v]) => ({ product_id: id, ...v }))
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 10);

  const expenseEvents = await prisma.syncEvent.findMany({
    where: {
      instance_id: instanceId, entity_type: 'expense',
      received_at: { gte: from, lte: to },
    },
    select: { payload: true, operation: true },
    orderBy: { id: 'asc' },
    take: ANALYTICS_ROW_CAP,
  });
  // Latest version per expense id; deleted expenses drop out; bucketed by the expense's own date.
  const latestExpenses = new Map<string, any>();
  for (const e of expenseEvents) {
    try {
      const x = JSON.parse(e.payload) as any;
      const key = String(x.id ?? Math.random());
      if (e.operation === 'delete') latestExpenses.delete(key);
      else latestExpenses.set(key, x);
    } catch { continue; }
  }
  let totalExpenses = 0;
  const expenseByDayMap: Record<string, number> = {};
  for (const x of latestExpenses.values()) {
    const amt = Number(x.amount || 0);
    totalExpenses += amt;
    const day = String(x.date_added ?? x.date ?? x.date_created ?? x.created_at ?? '').slice(0, 10);
    if (day) expenseByDayMap[day] = (expenseByDayMap[day] || 0) + amt;
  }
  const expensesByDay = Object.entries(expenseByDayMap).map(([day, amount]) => ({ day, amount }));

  const totalRevenue = sales.reduce((sum, s) => sum + Number(s.total || 0), 0);

  res.json({
    success: true,
    data: {
      salesByDay,
      expensesByDay,
      topProducts,
      totals: {
        revenue:  totalRevenue,
        sales:    sales.length,
        expenses: totalExpenses,
        profit:   totalRevenue - totalExpenses,
      },
    },
  });
});

/**
 * GET /api/instances/cloud-sales
 *
 * Returns recent InstanceSale records for the authenticated instance.
 * Used by the manager computer (Full Management mode) to see sales that were
 * synced from other POS computers sharing the same cloud credentials.
 *
 * Query: ?since=<ISO> (default: last 24 h)
 */
router.get('/cloud-sales', requireInstance as any, async (req: Request, res: Response) => {
  const instance = (req as any).instance;
  const sinceParam = req.query.since as string | undefined;
  const since = sinceParam ? new Date(sinceParam) : new Date(Date.now() - 24 * 3600_000);

  const sales = await prisma.instanceSale.findMany({
    where: {
      instance_id: instance.instance_id,
      synced_at:   { gt: since },
    },
    orderBy: { synced_at: 'desc' },
    take: 100,
  });

  res.json({ success: true, data: sales });
});

/**
 * POST /api/instances/report-deletion
 *
 * POS calls this after a selective delete to tell the cloud which data
 * categories were wiped. pull-data will then skip entity types for those
 * categories so the data is never re-pulled.
 */
const CATEGORY_ENTITY_TYPES: Record<string, string[]> = {
  sales:             ['sale', 'sale_item', 'sale_return', 'sale_return_item', 'customer_payment'],
  customer_ledger:   ['customer_payment'],
  customer_balances: ['customer_payment'],
  customers:         ['customer', 'customer_payment', 'customer_product_price'],
  khata:             ['customer_khata', 'customer_khata_payment'],
  route_book:        ['customer_location', 'customer_location_member'],
  products:          ['product', 'inventory_batch', 'product_batch'],
  stock_only:        [],
  vendors_purchases: ['vendor', 'purchase', 'purchase_return', 'purchase_return_item', 'inventory_batch', 'vendor_payment', 'vendor_khata', 'vendor_khata_payment'],
  expenses:          ['expense'],
  employees:         ['employee', 'employee_advance'],
};

router.post('/report-deletion', requireInstance as any, async (req: Request, res: Response) => {
  const instance = (req as any).instance;
  const { categories } = req.body as { categories?: string[] };
  if (!Array.isArray(categories) || categories.length === 0) {
    res.status(400).json({ success: false, error: 'categories array required' });
    return;
  }

  let existing: string[] = [];
  try { existing = JSON.parse(instance.deleted_categories || '[]'); } catch {}
  const merged = Array.from(new Set([...existing, ...categories]));

  await prisma.instance.update({
    where: { instance_id: instance.instance_id },
    data: { deleted_categories: JSON.stringify(merged) },
  });

  res.json({ success: true, deleted_categories: merged });
});

/**
 * GET /api/instances/pull-data
 *
 * Returns deduplicated records from sync_events for this instance.
 * The POS uses INSERT OR IGNORE when merging so existing local rows
 * are never overwritten — only missing records are added.
 * Entity types for categories the shop has selectively deleted are excluded.
 *
 * Query: ?since=<ISO>  (default: epoch — pull everything ever synced)
 */
// Hard cap per pull — without this, an instance whose local `since` cursor
// was ever lost (e.g. app restart before the fix below, since it used to
// live only in renderer memory) would request its ENTIRE history in one
// query. On a single-process, 400MB-capped backend, one such request could
// OOM the process and take the whole service down for every other shop.
// The client now loops on `hasMore` to catch up across several small calls
// instead of one unbounded one.
const PULL_DATA_LIMIT = 3000;

router.get('/pull-data', requireInstance as any, async (req: Request, res: Response) => {
  const instance = (req as any).instance;
  // sinceId (event id cursor) is preferred — unambiguous, no tie-breaking
  // issues from multiple events sharing a millisecond timestamp. `since`
  // (date-based) is kept as a fallback for any client not yet updated.
  const sinceIdParam = req.query.sinceId as string | undefined;
  const sinceParam   = req.query.since   as string | undefined;

  const where: any = { instance_id: instance.instance_id };
  if (sinceIdParam) {
    where.id = { gt: Number(sinceIdParam) || 0 };
  } else {
    const since = sinceParam ? new Date(sinceParam) : new Date(0);
    where.received_at = { gte: since };
  }

  // Fetch one extra row to detect whether more pages remain, without a
  // separate COUNT query.
  const events = await prisma.syncEvent.findMany({
    where,
    orderBy: { id: 'asc' },
    take: PULL_DATA_LIMIT + 1,
  });

  const hasMore = events.length > PULL_DATA_LIMIT;
  const page = hasMore ? events.slice(0, PULL_DATA_LIMIT) : events;
  const lastId = page.length ? page[page.length - 1].id : (Number(sinceIdParam) || 0);

  // Deduplicate: events are ordered oldest→newest so the last event wins.
  // Delete events remove the entity from the reconstructed state AND get
  // recorded in `deletedMap` — previously deletes were silently absorbed
  // here with no trace, so the response was purely additive. The POS client
  // only ever INSERT OR IGNOREs from `data`, so it had no way to learn "this
  // record used to exist and should now be removed locally" — a delete
  // never actually propagated to sibling devices sharing the same instance.
  // Worse, since those devices' local copy never got removed, their own
  // periodic full-resync would re-push it as a "new" create, resurrecting
  // it everywhere on the next pull. `deleted` below closes that hole.
  // Build the set of entity types to skip for categories this shop deleted
  let deletedCats: string[] = [];
  try { deletedCats = JSON.parse(instance.deleted_categories || '[]'); } catch {}
  const blockedEntityTypes = new Set<string>(
    deletedCats.flatMap(cat => CATEGORY_ENTITY_TYPES[cat] ?? [])
  );

  const entityMap: Record<string, Map<string, any>> = {};
  const deletedMap: Record<string, Set<string>> = {};
  for (const ev of page) {
    if (blockedEntityTypes.has(ev.entity_type)) continue;
    if (!entityMap[ev.entity_type]) entityMap[ev.entity_type] = new Map();
    if (!deletedMap[ev.entity_type]) deletedMap[ev.entity_type] = new Set();
    let payload: any;
    try { payload = JSON.parse(ev.payload as string); } catch { continue; }
    if (!payload) continue;
    const key = String(payload?.id ?? ev.id);
    if (ev.operation === 'delete') {
      entityMap[ev.entity_type].delete(key);
      deletedMap[ev.entity_type].add(key);
    } else {
      entityMap[ev.entity_type].set(key, payload);
      // A later create/update for the same key within this page un-deletes it
      // (create → delete → re-create all inside one batch is rare but possible).
      deletedMap[ev.entity_type].delete(key);
    }
  }

  const result: Record<string, any[]> = {};
  for (const [type, map] of Object.entries(entityMap)) {
    result[type] = Array.from(map.values());
  }
  const deleted: Record<string, string[]> = {};
  for (const [type, set] of Object.entries(deletedMap)) {
    if (set.size) deleted[type] = Array.from(set);
  }

  const total = Object.values(result).reduce((s, arr) => s + arr.length, 0);

  // Deliver the resync flag then clear it atomically so the device acts on it
  // exactly once — no user interaction needed. The POS will trigger full-resync
  // + push on this same pull cycle.
  const needsResync = !!(instance as any).needs_resync;
  if (needsResync) {
    await prisma.instance.update({
      where: { instance_id: instance.instance_id },
      data:  { needs_resync: false },
    });
  }

  res.json({
    success:       true,
    data:          result,
    deleted,
    pulled_at:     new Date().toISOString(),
    total_records: total,
    hasMore,
    lastId,
    needs_resync:  needsResync,
  });
});

export default router;
