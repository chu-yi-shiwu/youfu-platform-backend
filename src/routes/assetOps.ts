// 资产借还 + 调拨审批（2026-11-29）。
// 调拨创建仍复用 POST /assets/:id/transfer（语义改为创建申请），本 router 负责列表/审批/接收。
// 权限：借出/归还/取消 = asset.manage 或 asset.loan.execute（执行面，默认不授予）；
//       调拨申请/审批/接收 = asset.manage；审批强制“申请人不能审批自己”。
import { Router } from 'express';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { withTenantClient } from '../db/pool.js';
import { AppError } from '../middleware/error.js';
import { requireAnyPermission, requirePermission } from '../middleware/role.js';
import { emitDomainEvent } from '../db/eventBus.js';
import { requireModuleWrites } from '../middleware/moduleGuard.js';

const router = Router();
router.use(requireModuleWrites('asset'));

function actorOf(auth: any): string {
  return String(auth?.username || auth?.userId || auth?.role || 'system');
}

function parseDueDate(raw?: string | null): string | null {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new AppError('BAD_PARAM', 'due_at is invalid', 400);
  return d.toISOString();
}

async function requireAsset(client: PoolClient, tenantId: string, assetId: string) {
  // 与调拨创建使用同一把资产行锁，保证“借出 ↔ 调拨”的互斥检查串行化。
  const r = await client.query(
    `SELECT id, status, location FROM asset WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
    [assetId, tenantId],
  );
  if (r.rowCount === 0) throw new AppError('NOT_FOUND', 'asset not found', 404);
  return r.rows[0];
}

// ============ 借出/归还 ============

const loanSchema = z.object({
  // 内部借用人只能选 worker；borrower_name 仅兼容历史调用，服务端必须解析到 worker。
  borrower_worker_id: z.string().trim().min(1).max(100).optional(),
  borrower_name: z.string().trim().min(1).max(100).optional(),
  borrower_phone: z.string().trim().max(30).optional(),
  purpose: z.string().trim().max(500).optional(),
  due_at: z.string().trim().max(40).optional(),
  condition_out: z.string().trim().max(500).optional(),
  note: z.string().trim().max(500).optional(),
}).refine((v) => !!(v.borrower_worker_id || v.borrower_name), {
  message: 'borrower_worker_id is required',
});

router.get('/assets/loans', async (req, res, next) => {
  try {
    const tenantId = res.locals.auth.tenantId;
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const assetId = typeof req.query.asset_id === 'string' ? req.query.asset_id : '';
    const items = await withTenantClient(tenantId, async (client) => {
      const params: unknown[] = [tenantId];
      const conds: string[] = ['l.tenant_id=$1'];
      if (status) { params.push(status); conds.push(`l.status=$${params.length}`); }
      if (assetId) { params.push(assetId); conds.push(`l.asset_id=$${params.length}`); }
      const r = await client.query(
        `SELECT l.*, a.asset_no, a.name AS asset_name, a.location AS asset_location,
                COALESCE(w.name, l.borrower_name) AS borrower_name_current,
                COALESCE(d.name, l.department) AS department_current,
                (l.status='borrowed' AND l.due_at IS NOT NULL AND l.due_at < now()) AS is_overdue
           FROM asset_loan l
           JOIN asset a ON a.id=l.asset_id AND a.tenant_id=l.tenant_id
           LEFT JOIN worker w ON w.id=l.borrower_worker_id AND w.tenant_id=l.tenant_id
           LEFT JOIN dept d ON d.id=l.department_id AND d.tenant_id=l.tenant_id
          WHERE ${conds.join(' AND ')}
          ORDER BY (l.status='borrowed') DESC, l.loan_at DESC
          LIMIT 1000`,
        params,
      );
      return r.rows;
    });
    return res.json({ ok: true, code: 0, items });
  } catch (e) { next(e); }
});

router.post('/assets/:id/loan', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = loanSchema.parse(req.body);
    const dueAt = parseDueDate(b.due_at);
    const item = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.loan.execute']);
      const asset = await requireAsset(client, tenantId, req.params.id);
      if (asset.status === 'disposed') throw new AppError('CONFLICT', '已处置资产不能借出', 409);
      // 借出与调拨是互斥的保管状态：有待审批/待接收调拨时先完成或取消，避免重复交接。
      const activeTransfer = await client.query(
        `SELECT 1 FROM asset_transfer_request
          WHERE tenant_id=$1 AND asset_id=$2 AND status IN ('pending','approved') LIMIT 1`,
        [tenantId, req.params.id],
      );
      if (activeTransfer.rowCount) {
        throw new AppError('CONFLICT', '该资产有待处理的调拨申请，请先完成或取消后再借出', 409);
      }
      const active = await client.query(
        `SELECT 1 FROM asset_loan WHERE tenant_id=$1 AND asset_id=$2 AND status='borrowed' LIMIT 1`,
        [tenantId, req.params.id],
      );
      if (active.rowCount) throw new AppError('CONFLICT', '该资产已借出，请先归还', 409);
      const w = await client.query(
        `SELECT w.id, w.name, w.phone, w.department_id, d.name AS department_name
           FROM worker w
           LEFT JOIN dept d ON d.id=w.department_id AND d.tenant_id=w.tenant_id
          WHERE w.tenant_id=$1 AND w.active=true AND (w.id=$2 OR w.name=$2)
          LIMIT 2`,
        [tenantId, b.borrower_worker_id ?? b.borrower_name],
      );
      if (w.rowCount === 0) throw new AppError('BAD_PARAM', '借用人不存在或已停用，请从人员主数据选择', 400);
      if ((w.rowCount ?? 0) > 1) throw new AppError('BAD_PARAM', '借用人名称重复，请用人员主数据 ID 选择', 400);
      const borrower = w.rows[0];
      const r = await client.query(
        `INSERT INTO asset_loan
           (tenant_id, asset_id, borrower_worker_id, department_id,
            borrower_name, borrower_phone, department, purpose,
            due_at, condition_out, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [tenantId, req.params.id, borrower.id, borrower.department_id ?? null,
          borrower.name, b.borrower_phone ?? borrower.phone ?? null, borrower.department_name ?? null,
          b.purpose ?? null, dueAt, b.condition_out ?? null, b.note ?? null, actorOf(auth)],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset', entityId: req.params.id, type: 'asset_loaned',
        actor: actorOf(auth), payload: { loan_id: r.rows[0].id, borrower_worker_id: borrower.id, borrower_name: borrower.name, due_at: dueAt },
      });
      return r.rows[0];
    });
    return res.status(201).json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

router.post('/assets/loans/:id/return', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = z.object({
      condition_in: z.string().trim().max(500).optional(),
      note: z.string().trim().max(500).optional(),
    }).parse(req.body ?? {});
    const item = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.loan.execute']);
      const cur = await client.query(
        `SELECT * FROM asset_loan WHERE id=$1 AND tenant_id=$2 AND status='borrowed' FOR UPDATE`,
        [req.params.id, tenantId],
      );
      if (cur.rowCount === 0) throw new AppError('NOT_FOUND', 'active loan not found', 404);
      const r = await client.query(
        `UPDATE asset_loan
            SET status='returned', returned_at=now(), returned_by=$3,
                condition_in=$4, note=COALESCE($5, note), updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [cur.rows[0].id, tenantId, actorOf(auth), b.condition_in ?? null, b.note ?? null],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset', entityId: cur.rows[0].asset_id, type: 'asset_returned',
        actor: actorOf(auth), payload: { loan_id: cur.rows[0].id, condition_in: b.condition_in ?? null },
      });
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

router.post('/assets/loans/:id/cancel', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const item = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.loan.execute']);
      const cur = await client.query(
        `SELECT * FROM asset_loan WHERE id=$1 AND tenant_id=$2 AND status='borrowed' FOR UPDATE`,
        [req.params.id, tenantId],
      );
      if (cur.rowCount === 0) throw new AppError('NOT_FOUND', 'active loan not found', 404);
      const r = await client.query(
        `UPDATE asset_loan SET status='cancelled', returned_at=now(), returned_by=$3, updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [cur.rows[0].id, tenantId, actorOf(auth)],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset', entityId: cur.rows[0].asset_id, type: 'asset_loan_cancelled',
        actor: actorOf(auth), payload: { loan_id: cur.rows[0].id },
      });
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

// ============ 调拨申请/审批/接收 ============

router.get('/assets/transfer-requests', async (req, res, next) => {
  try {
    const tenantId = res.locals.auth.tenantId;
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const items = await withTenantClient(tenantId, async (client) => {
      const params: unknown[] = [tenantId];
      const conds: string[] = ['t.tenant_id=$1'];
      if (status) { params.push(status); conds.push(`t.status=$${params.length}`); }
      return (await client.query(
        `SELECT t.*, a.asset_no, a.name AS asset_name, a.location AS asset_location
           FROM asset_transfer_request t JOIN asset a ON a.id=t.asset_id AND a.tenant_id=t.tenant_id
          WHERE ${conds.join(' AND ')}
          ORDER BY (t.status='pending') DESC, t.requested_at DESC
          LIMIT 1000`,
        params,
      )).rows;
    });
    return res.json({ ok: true, code: 0, items });
  } catch (e) { next(e); }
});

router.post('/assets/transfer-requests/:id/approve', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 1000) : null;
    const item = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const cur = await client.query(
        `SELECT * FROM asset_transfer_request WHERE id=$1 AND tenant_id=$2 AND status='pending' FOR UPDATE`,
        [req.params.id, tenantId],
      );
      if (cur.rowCount === 0) throw new AppError('NOT_FOUND', 'pending transfer request not found', 404);
      if (cur.rows[0].requested_by && cur.rows[0].requested_by === actorOf(auth)) {
        throw new AppError('FORBIDDEN', '调拨申请人不能审批自己的申请', 403);
      }
      const r = await client.query(
        `UPDATE asset_transfer_request
            SET status='approved', decided_by=$3, decided_at=now(), decision_note=$4, updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [cur.rows[0].id, tenantId, actorOf(auth), note],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset', entityId: cur.rows[0].asset_id, type: 'asset_transfer_approved',
        actor: actorOf(auth), payload: { request_id: cur.rows[0].id, to_location: cur.rows[0].to_location },
      });
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

router.post('/assets/transfer-requests/:id/reject', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 1000) : null;
    const item = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const cur = await client.query(
        `SELECT * FROM asset_transfer_request WHERE id=$1 AND tenant_id=$2 AND status='pending' FOR UPDATE`,
        [req.params.id, tenantId],
      );
      if (cur.rowCount === 0) throw new AppError('NOT_FOUND', 'pending transfer request not found', 404);
      if (cur.rows[0].requested_by && cur.rows[0].requested_by === actorOf(auth)) {
        throw new AppError('FORBIDDEN', '调拨申请人不能审批自己的申请', 403);
      }
      const r = await client.query(
        `UPDATE asset_transfer_request
            SET status='rejected', decided_by=$3, decided_at=now(), decision_note=$4, updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [cur.rows[0].id, tenantId, actorOf(auth), note],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset', entityId: cur.rows[0].asset_id, type: 'asset_transfer_rejected',
        actor: actorOf(auth), payload: { request_id: cur.rows[0].id, note },
      });
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

router.post('/assets/transfer-requests/:id/receive', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const out = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const cur = await client.query(
        `SELECT * FROM asset_transfer_request WHERE id=$1 AND tenant_id=$2 AND status='approved' FOR UPDATE`,
        [req.params.id, tenantId],
      );
      if (cur.rowCount === 0) throw new AppError('NOT_FOUND', 'approved transfer request not found', 404);
      const reqRow = cur.rows[0];
      // 接收前锁资产并核对“申请时的位置”仍然成立：
      // 期间被其他调拨/报废/人工改位后，不能静默覆盖当前位置。
      const curAsset = await client.query(
        `SELECT id, asset_no, name, location, location_id, status FROM asset
          WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
        [reqRow.asset_id, tenantId],
      );
      if (curAsset.rowCount === 0) throw new AppError('NOT_FOUND', 'asset not found', 404);
      const assetRow = curAsset.rows[0];
      if (assetRow.status === 'disposed') {
        throw new AppError('CONFLICT', '已处置资产不能接收调拨', 409);
      }
      const fromSame = reqRow.from_location_id
        ? String(assetRow.location_id ?? '') === String(reqRow.from_location_id)
        : (assetRow.location ?? '') === (reqRow.from_location ?? '');
      if (!fromSame) {
        throw new AppError(
          'CONFLICT',
          `资产当前位置“${assetRow.location ?? '空'}”与申请时“${reqRow.from_location ?? '空'}”不一致，请取消该申请后按当前位置重新发起`,
          409,
        );
      }
      const activeLoan = await client.query(
        `SELECT borrower_name FROM asset_loan
          WHERE tenant_id=$1 AND asset_id=$2 AND status='borrowed' LIMIT 1`,
        [tenantId, reqRow.asset_id],
      );
      if (activeLoan.rowCount) {
        throw new AppError(
          'CONFLICT',
          `资产借出中（${activeLoan.rows[0].borrower_name || '借用人'}），请先归还再接收调拨`,
          409,
        );
      }
      const a = await client.query(
        `UPDATE asset
            SET location=$3,
                location_id=COALESCE($5::uuid, location_id),
                updated_at=now()
          WHERE id=$1 AND tenant_id=$2
            AND location IS NOT DISTINCT FROM $4
            AND ($5::uuid IS NULL OR location_id IS NOT DISTINCT FROM $6::uuid)
            AND status <> 'disposed'
          RETURNING id, asset_no, name, location, location_id, status`,
        [reqRow.asset_id, tenantId, reqRow.to_location, reqRow.from_location,
          reqRow.to_location_id, reqRow.from_location_id],
      );
      if (a.rowCount === 0) {
        throw new AppError('CONFLICT', '资产位置或状态已变化，请刷新后重试', 409);
      }
      const r = await client.query(
        `UPDATE asset_transfer_request
            SET status='received', received_by=$3, received_at=now(), updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [reqRow.id, tenantId, actorOf(auth)],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset', entityId: reqRow.asset_id, type: 'asset_transfer',
        actor: actorOf(auth), payload: {
          request_id: reqRow.id, from_location: reqRow.from_location, to_location: reqRow.to_location,
        },
      });
      return { request: r.rows[0], asset: a.rows[0] };
    });
    return res.json({ ok: true, code: 0, ...out });
  } catch (e) { next(e); }
});

router.post('/assets/transfer-requests/:id/cancel', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const item = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const cur = await client.query(
        `SELECT * FROM asset_transfer_request
          WHERE id=$1 AND tenant_id=$2 AND status IN ('pending','approved') FOR UPDATE`,
        [req.params.id, tenantId],
      );
      if (cur.rowCount === 0) throw new AppError('NOT_FOUND', 'active transfer request not found', 404);
      const r = await client.query(
        `UPDATE asset_transfer_request SET status='cancelled', updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [cur.rows[0].id, tenantId],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset', entityId: cur.rows[0].asset_id, type: 'asset_transfer_cancelled',
        actor: actorOf(auth), payload: { request_id: cur.rows[0].id },
      });
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

export default router;
