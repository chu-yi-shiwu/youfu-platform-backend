// 资产调拨申请的唯一创建实现。
// 旧 POST /assets/:id/transfer 保留 URL，但语义改为“创建调拨申请”；
// 审批/接收由 routes/assetOps.ts 统一处理，避免直接改 location 与审批流两套逻辑并存。
import type { PoolClient } from 'pg';
import { AppError } from '../middleware/error.js';
import { emitDomainEvent } from '../db/eventBus.js';
import { locationPath } from './assetMasterData.js';

export interface AssetTransferRequestRow {
  id: string;
  tenant_id: string;
  asset_id: string;
  from_location: string | null;
  to_location: string;
  reason: string | null;
  status: string;
  requested_by: string | null;
  requested_at: string;
}

export async function createAssetTransferRequest(
  client: PoolClient,
  tenantId: string,
  input: { assetId: string; toLocationId?: string; toLocation?: string; reason?: string | null; actor: string },
): Promise<AssetTransferRequestRow> {
  // 新 UI 传 toLocationId；旧文本仅兼容历史调用，但必须命中位置主数据，不接受自由文本。
  let toLocationId = input.toLocationId ?? null;
  if (!toLocationId && input.toLocation) {
    const hit = await client.query(
      `SELECT id FROM location_dict
        WHERE tenant_id=$1 AND (name=$2 OR code=$2) AND enabled=true LIMIT 1`,
      [tenantId, input.toLocation.trim()],
    );
    if (hit.rowCount === 0) throw new AppError('BAD_PARAM', '目标位置不在主数据中，请从位置主数据选择', 400);
    toLocationId = hit.rows[0].id;
  }
  if (!toLocationId) throw new AppError('BAD_PARAM', 'to_location_id is required', 400);
  const target = await client.query(
    `SELECT id FROM location_dict WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`,
    [tenantId, toLocationId],
  );
  if (target.rowCount === 0) throw new AppError('BAD_PARAM', '目标位置不存在或已停用', 400);
  const toLocation = await locationPath(client, tenantId, toLocationId);
  if (!toLocation) throw new AppError('BAD_PARAM', '目标位置不存在或已停用', 400);

  // 锁资产行：借出/调拨创建都先拿同一把行锁，避免两笔并发创建都通过
  // “无 active loan / 无 active transfer”检查后同时落库。
  const a = await client.query<{ id: string; location: string | null; location_id: string | null; status: string }>(
    `SELECT id, location, location_id, status FROM asset WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
    [input.assetId, tenantId],
  );
  if (a.rowCount === 0) throw new AppError('NOT_FOUND', 'asset not found', 404);
  const asset = a.rows[0];
  if (asset.status === 'disposed') throw new AppError('CONFLICT', '已处置资产不能调拨', 409);
  if ((asset.location_id && asset.location_id === toLocationId) || (!asset.location_id && (asset.location ?? '') === toLocation)) {
    throw new AppError('BAD_PARAM', '目标位置与当前位置相同', 400);
  }

  // 借出与调拨是互斥的保管状态：借出中先归还，避免“人还没还、位置已被调走”。
  const activeLoan = await client.query<{ borrower_name: string; due_at: string | null }>(
    `SELECT borrower_name, due_at FROM asset_loan
      WHERE tenant_id=$1 AND asset_id=$2 AND status='borrowed' LIMIT 1`,
    [tenantId, input.assetId],
  );
  if (activeLoan.rowCount) {
    const who = activeLoan.rows[0].borrower_name || '借用人';
    throw new AppError('CONFLICT', `资产借出中（${who}），请先归还再申请调拨`, 409);
  }

  const active = await client.query(
    `SELECT 1 FROM asset_transfer_request
      WHERE tenant_id=$1 AND asset_id=$2 AND status IN ('pending','approved') LIMIT 1`,
    [tenantId, input.assetId],
  );
  if (active.rowCount) throw new AppError('CONFLICT', '该资产已有待审批/待接收的调拨申请', 409);

  const r = await client.query<AssetTransferRequestRow>(
    `INSERT INTO asset_transfer_request
       (tenant_id, asset_id, from_location, to_location, from_location_id, to_location_id,
        reason, status, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8) RETURNING *`,
    [tenantId, input.assetId, asset.location, toLocation, asset.location_id, toLocationId,
      input.reason ?? null, input.actor],
  );
  await emitDomainEvent(client, {
    tenantId,
    entityType: 'asset',
    entityId: input.assetId,
    type: 'asset_transfer_requested',
    actor: input.actor,
    payload: {
      request_id: r.rows[0].id,
      from_location: asset.location,
      to_location: toLocation,
      reason: input.reason ?? null,
    },
  });
  return r.rows[0];
}
