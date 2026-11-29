// 资产调拨申请的唯一创建实现。
// 旧 POST /assets/:id/transfer 保留 URL，但语义改为“创建调拨申请”；
// 审批/接收由 routes/assetOps.ts 统一处理，避免直接改 location 与审批流两套逻辑并存。
import type { PoolClient } from 'pg';
import { AppError } from '../middleware/error.js';
import { emitDomainEvent } from '../db/eventBus.js';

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
  input: { assetId: string; toLocation: string; reason?: string | null; actor: string },
): Promise<AssetTransferRequestRow> {
  const toLocation = input.toLocation.trim();
  if (!toLocation) throw new AppError('BAD_PARAM', 'to_location is required', 400);

  const a = await client.query<{ id: string; location: string | null; status: string }>(
    `SELECT id, location, status FROM asset WHERE id=$1 AND tenant_id=$2`,
    [input.assetId, tenantId],
  );
  if (a.rowCount === 0) throw new AppError('NOT_FOUND', 'asset not found', 404);
  const asset = a.rows[0];
  if (asset.status === 'disposed') throw new AppError('CONFLICT', '已处置资产不能调拨', 409);
  if ((asset.location ?? '') === toLocation) {
    throw new AppError('BAD_PARAM', '目标位置与当前位置相同', 400);
  }

  const active = await client.query(
    `SELECT 1 FROM asset_transfer_request
      WHERE tenant_id=$1 AND asset_id=$2 AND status IN ('pending','approved') LIMIT 1`,
    [tenantId, input.assetId],
  );
  if (active.rowCount) throw new AppError('CONFLICT', '该资产已有待审批/待接收的调拨申请', 409);

  const r = await client.query<AssetTransferRequestRow>(
    `INSERT INTO asset_transfer_request
       (tenant_id, asset_id, from_location, to_location, reason, status, requested_by)
     VALUES ($1,$2,$3,$4,$5,'pending',$6) RETURNING *`,
    [tenantId, input.assetId, asset.location, toLocation, input.reason ?? null, input.actor],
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
