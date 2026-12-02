// 结算仓储（注册制批次三 卡4 · P0-3）：结算单/明细全部 SQL 集中于此。
// 所有函数接收 client（withTenantClient 注入的租户隔离连接），可 mock 单测真实调用路径。
// D1=A 第一阶段只记账：**无任何支付/收款端点**；paid_at/payment_ref 字段仅预留
// （支付字段预留，接微信支付待 D1 后续拍板），本模块不写这两列。
import type { PoolClient } from 'pg';
import { AppError } from '../middleware/error.js';
import { csvEscape } from '../services/csvUtil.js';
import { getDefsAcrossAllVersions, getDefsForVersions, unionStates } from '../engine/workflowDef.js';
import { RICH_WORK_ORDER_DEF, doneStates } from '../engine/stateMachine.js';

/**
 * 兜底口径锚（= RICH 内置模板的 doneStates）：仅在租户 def 派生出空清单时使用。
 *
 * F10：此前结算可入账状态就写死成这份 ['completed','closed','evaluated']，与
 *   def.config.doneStates 是**两份事实源**——租户在流程配置里把完成态改成别的名字
 *   （如 'settled'/'已验收'），结算侧不认：干完的单被判 bad_status，**钱结不出去**，
 *   且报错只说"状态不符"，没人看得出根因是流程改名。
 */
export const SETTLEMENT_ELIGIBLE_STATUSES = ['completed', 'closed', 'evaluated'] as const;

/**
 * 结算可入账状态口径 = 租户工单流程的**完成态**（doneStates）——钱跟着客户的流程走。
 * 零回归要点：租户无自定义 def 时回退 **RICH 模板**（其 doneStates 与上面旧常量逐字相同），
 *   而非 DEFAULT 4 态图（那会把 closed/evaluated 排除掉，反向收紧结算范围）。
 */
export async function settlementEligibleStatuses(client: PoolClient, tenantId: string): Promise<string[]> {
  try {
    // T1-B 多版本并存兜底：可入账是「包含」判定（`eligible.includes(row.status)`），
    //   取各版本**并集**——老单锁着旧版本，其状态在旧流程里是完成态、在新流程里可能不再是，
    //   只读 live 会让这批老单**结不了账**（报 bad_status）。钱的路径，宁可多放一单。
    //   （defs 已含 live 那份，不必再单独读一次。）
    const defs = await getDefsAcrossAllVersions(client, tenantId, 'work_order', 'work_orders', RICH_WORK_ORDER_DEF);
    const ds = unionStates(defs.map(doneStates));
    if (ds.length > 0) return ds;
  } catch (e) {
    // 降级纪律（E3 不静默失败）：结算是钱的路径，不能因为读流程配置抖动就整体 500。
    //   读不到 → 退回内置模板口径（= 历史常量）+ 留日志，管理员能在日志里看到降级发生过。
    console.warn('[settlement] 读取租户工单流程失败，可入账口径降级为内置模板默认值', {
      tenantId, err: (e as Error)?.message,
    });
  }
  return [...(SETTLEMENT_ELIGIBLE_STATUSES as readonly string[])];
}

export interface ConflictItem {
  work_order_id: string;
  order_no: string | null;
  reason: 'not_found' | 'bad_status' | 'already_settled' | 'definition_missing';
  status?: string;
}

export interface SettlementDraftResult {
  ok: boolean;
  settlement?: SettlementRow;
  conflicts?: ConflictItem[];
}

export interface SettlementRow {
  id: string;
  tenant_id: string;
  settlement_no: string;
  // V3-D2（结算纵切 P0-3）：voided 第三态——作废后明细已快照删除，表头金额/确认人原样冻结
  status: 'draft' | 'confirmed' | 'voided';
  total: string | number;
  item_count: number;
  /** 列表附带：明细中 price 为空/0 的条数；用于草稿“待补价”展示。 */
  unpriced_count?: number;
  note: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  paid_at: string | null;      // 支付字段预留（只展示不操作）
  payment_ref: string | null;  // 支付字段预留（只展示不操作）
  // V3-D2 作废留痕四列（088）：快照 = 作废前全部明细
  voided_by: string | null;
  voided_at: string | null;
  voided_reason: string | null;
  voided_snapshot: unknown;
  created_at: string;
  updated_at: string;
}

/** 结算单号构造（纯函数，可单测）：ST + yyyymmdd + 当日序号 4 位。 */
export function buildSettlementNo(ymd: string, seq: number): string {
  return `ST${ymd}${String(seq).padStart(4, '0')}`;
}

/** 当日 yyyymmdd（本地时区，与 genOrderNo 口径一致）。 */
export function todayYmd(d: Date = new Date()): string {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 建结算草稿：逐单校验 → 明细预填（product_catalog 命中快照，未命中 price=0 + note 提示）
 * → 表头汇总 → settlement_no 生成（当日 count+1，唯一冲突重试 ≤3 次后 409）。
 * 取舍3：只做填空题不做判断题——预填不校验合理性，价格数量留给人工改。
 */
export async function createSettlementDraft(
  client: PoolClient,
  tenantId: string,
  workOrderIds: string[],
  operator?: string,
): Promise<SettlementDraftResult> {
  // ⓪ 入参去重（QA🟡3）：同一单传两次会自己撞自己的 UNIQUE(work_order_id) → 明确 400 而非 500/谜之冲突
  const dupIds = Array.from(
    new Set(workOrderIds.filter((x, i) => workOrderIds.indexOf(x) !== i)),
  );
  if (dupIds.length > 0) {
    throw new AppError('BAD_REQUEST', `work_order_ids 存在重复：${dupIds.join('、')}`, 400);
  }
  // ① 逐单校验：租户内存在 + 状态可入账 + 未被任何结算单占用（UNIQUE(work_order_id) 语义）
  // work_order_id 为 text 业务号（001 主键），cast 用 text[] 而非 uuid[]（live 修复：uuid cast 对业务号 22P02）
  // QA🟡3：加 FOR UPDATE 行锁——先 SELECT 判占用再 INSERT 存在 TOCTOU 窗口（并发建单双双通过校验），
  // 锁住工单行让同单的并发建结算串行化（锁在调用方事务内，COMMIT/ROLLBACK 即释放）。
  const found = await client.query(
    `SELECT id, order_no, status, catalog AS category, def_version FROM work_orders
     -- live 修复（#927）：work_orders 的分类列实名是 catalog（001_init.sql:28），别名 category 供预填复用
     WHERE tenant_id = $1 AND id = ANY($2::text[])
     ORDER BY id
     FOR UPDATE`,
    [tenantId, workOrderIds],
  );
  const foundMap = new Map<string, { order_no: string; status: string; category: string | null; def_version: number | null }>(
    found.rows.map((r: any) => [r.id, r]),
  );
  const settled = await client.query(
    `SELECT si.work_order_id, wo.order_no FROM settlement_item si
     JOIN work_orders wo ON wo.id = si.work_order_id
     WHERE wo.tenant_id = $1 AND si.work_order_id = ANY($2::text[])`,
    [tenantId, workOrderIds],
  );
  const settledSet = new Set(settled.rows.map((r: any) => r.work_order_id));
  // F10 / P1-1：资金闸门必须按“每张工单锁定的 def_version”判定完成态，
  // 不能对全部版本取并集，否则旧版完成态会在当前版本仍为在途时被误入账。
  const defs = await getDefsForVersions(
    client, tenantId, 'work_order', found.rows as Array<{ def_version?: number | null }>, RICH_WORK_ORDER_DEF, true,
  );
  const conflicts: ConflictItem[] = [];
  for (const id of workOrderIds) {
    const row = foundMap.get(id);
    if (!row) {
      conflicts.push({ work_order_id: id, order_no: null, reason: 'not_found' });
      continue;
    }
    const def = defs.get(Number(row.def_version) || 0);
    if (!def) {
      conflicts.push({ work_order_id: id, order_no: row.order_no, reason: 'definition_missing', status: row.status });
    } else if (!doneStates(def).includes(row.status)) {
      conflicts.push({ work_order_id: id, order_no: row.order_no, reason: 'bad_status', status: row.status });
    } else if (settledSet.has(id)) {
      conflicts.push({ work_order_id: id, order_no: row.order_no, reason: 'already_settled' });
    }
  }
  if (conflicts.length > 0) return { ok: false, conflicts };

  // ② 生成单号（当日序号，唯一冲突重试 ≤3 次）
  const ymd = todayYmd();
  const cnt = await client.query(
    `SELECT COUNT(*)::int AS c FROM settlement WHERE tenant_id = $1 AND created_at::date = CURRENT_DATE`,
    [tenantId],
  );
  let seq = (cnt.rows[0]?.c ?? 0) + 1;
  let settlementNo = buildSettlementNo(ymd, seq);
  let headerId: string | null = null;
  // QA 修复③：单号唯一冲突重试必须走 SAVEPOINT——同事务内 INSERT 撞 23505 后 PG 事务进入
  // aborted 状态（25P02），不 ROLLBACK TO SAVEPOINT 直接重试必然 500 冒泡。
  for (let attempt = 0; attempt < 3; attempt++) {
    await client.query('SAVEPOINT st_no_retry');
    try {
      const ins = await client.query(
        // created_by：创建人留痕（072 增列；此前 operator 参数被 void 丢弃，QA 已指出）
        `INSERT INTO settlement (tenant_id, settlement_no, status, total, item_count, created_by)
         VALUES ($1, $2, 'draft', 0, 0, $3) RETURNING id`,
        [tenantId, settlementNo, operator ?? null],
      );
      await client.query('RELEASE SAVEPOINT st_no_retry');
      headerId = ins.rows[0].id;
      break;
    } catch (e: any) {
      await client.query('ROLLBACK TO SAVEPOINT st_no_retry');
      if (e?.code === '23505') {
        seq += 1;
        settlementNo = buildSettlementNo(ymd, seq);
        continue;
      }
      throw e;
    }
  }
  if (!headerId) {
    throw new AppError('CONFLICT', `结算单号生成冲突（当日重试 3 次失败）：${settlementNo}`, 409);
  }

  // ③ 明细预填（架构🔴3 批量化）：
  //    改前为「循环内逐单 SELECT product_catalog + 逐单 INSERT」，200 单 = 400 次往返且全程持事务；
  //    现改为 ①一次查回本批全部价目建 Map ②一条 unnest 多行 INSERT。
  //    语义与改前逐条等价：命中快照（code 优先、其次 name）；未命中 price=0 + note='价目未匹配，请手填'；qty 默认 1；amount=price*qty。
  const catValues = Array.from(
    new Set(
      workOrderIds
        .map((id) => foundMap.get(id)?.category)
        .filter((c): c is string => typeof c === 'string' && c.length > 0),
    ),
  );
  const byCode = new Map<string, { code: string; name: string; price: number }>();
  const byName = new Map<string, { code: string; name: string; price: number }>();
  if (catValues.length > 0) {
    const catRows = await client.query(
      `SELECT code, name, price FROM product_catalog
       WHERE tenant_id = $1 AND enabled = true
         AND (code = ANY($2::text[]) OR name = ANY($2::text[]))`,
      [tenantId, catValues],
    );
    for (const r of catRows.rows) {
      const row = { code: String(r.code), name: String(r.name), price: Number(r.price) || 0 };
      if (catValues.includes(row.code) && !byCode.has(row.code)) byCode.set(row.code, row);
      if (catValues.includes(row.name) && !byName.has(row.name)) byName.set(row.name, row);
    }
  }

  const woIds: string[] = [];
  const catCodes: Array<string | null> = [];
  const catNames: Array<string | null> = [];
  const prices: number[] = [];
  const qtys: number[] = [];
  const amounts: number[] = [];
  const notes: Array<string | null> = [];
  let total = 0;
  let itemCount = 0;
  for (const id of workOrderIds) {
    const wo = foundMap.get(id)!;
    const hit = wo.category ? (byCode.get(wo.category) ?? byName.get(wo.category) ?? null) : null;
    const price = hit ? hit.price : 0;
    const itemNote = hit ? null : '价目未匹配，请手填';
    const qty = 1;
    const amount = Math.round(price * qty * 100) / 100;
    woIds.push(id);
    catCodes.push(hit?.code ?? null);
    catNames.push(hit?.name ?? null);
    prices.push(price);
    qtys.push(qty);
    amounts.push(amount);
    notes.push(itemNote);
    total = Math.round((total + amount) * 100) / 100;
    itemCount += 1;
  }

  if (woIds.length > 0) {
    try {
      await client.query(
        `INSERT INTO settlement_item
           (tenant_id, settlement_id, work_order_id, category_code, category_name, price, qty, amount, note)
         SELECT $1, $2, t.wo_id, t.cat_code, t.cat_name, t.price, t.qty, t.amount, t.note
         FROM unnest($3::text[], $4::text[], $5::text[], $6::numeric[], $7::numeric[], $8::numeric[], $9::text[])
              AS t(wo_id, cat_code, cat_name, price, qty, amount, note)`,
        [tenantId, headerId, woIds, catCodes, catNames, prices, qtys, amounts, notes],
      );
    } catch (e: any) {
      // QA🟡3：并发兜底——已有行锁但仍撞 UNIQUE(work_order_id) 时，转成与 conflicts 同口径的 409
      if (e?.code === '23505') {
        throw new AppError('CONFLICT', '工单已被其他结算单占用（并发冲突），请刷新后重试', 409);
      }
      throw e;
    }
  }

  // ④ 表头汇总
  await client.query(
    `UPDATE settlement SET total = $1, item_count = $2, updated_at = now() WHERE id = $3 AND tenant_id = $4`,
    [total, itemCount, headerId, tenantId],
  );
  // ⑤ E-9 耗材费联动（§2.3 · §13 裁决1 改为 syncMaterialCostRows 全量重投影 UPSERT）：
  //    自动结算（autoCreateSettlementForOrder）与人工建单（POST /settlements）**共用本函数**，口径唯一。
  //    新建单头下不可能有残留耗材行 → 不开 pruneStale；无耗材消耗时本调用只多一条聚合 SELECT 即返回
  //   （存量路径行为不变）。
  await syncMaterialCostRows(client, tenantId, headerId, workOrderIds);
  const header = await client.query(
    'SELECT * FROM settlement WHERE id = $1 AND tenant_id = $2',
    [headerId, tenantId],
  );
  return { ok: true, settlement: header.rows[0] as SettlementRow };
}

/** 自动结算留痕用 operator（E-9）：写入 settlement.created_by，供 FE 显示「自动生成」标记。 */
export const AUTO_SETTLEMENT_OPERATOR = 'auto:evaluated';

export interface AutoSettleResult {
  /** 本次是否真的新建了结算草稿 */
  created: boolean;
  /** 是否因「该工单已有结算明细」而幂等跳过（非错误） */
  skipped: boolean;
  /** 新建成功时的结算单 id */
  settlementId: string | null;
}

/**
 * 耗材费联动（E-9 §2.3 · §13 裁决1 重写为全量重投影）：把工单的耗材消耗同步为结算明细行（source='material'）。
 *
 * 数据来源（唯一事实源）：inventory_log WHERE work_order_id = ANY($) AND type='out' 按 (工单, 耗材) 聚合，
 *   join material 取 code/name/price 快照；qty = 该工单该耗材累计消耗量，amount = price × qty。
 *
 * §13 裁决1（替换旧 appendMaterialCostItems 的「整单跳过」防双计）：
 *   - 旧实现「工单已有任一 material 行 → 整单跳过」在 draft 后补消耗场景漏计（E4b），
 *     且配合 084 三列唯一约束，≥2 种耗材直接 23505→误报 409（见 085 迁移头注）；
 *   - 新实现按 (work_order_id, material_id) 对 085 的 uq_sti_material **UPSERT**：
 *     已有行更新 qty/amount（追加了新消耗），没有则插入——重复调用恒收敛到事实源，天然幂等；
 *   - opts.pruneStale（默认 false）：全量重投影时把「事实源已无消耗」的残留耗材行删掉。
 *     createSettlementDraft（新建单，头下不可能有残留行）不开启——保持「无耗材 = 零多余 SQL」的存量路径零回归；
 *     consume 的 A2 同步段（改既有 draft）开启。
 *
 * 诚实边界：耗材单价取**当前** material.price（快照落行，物料改价随重投影刷新，与「事实源重算」语义一致）；
 *   type='adjust'（盘盈亏）不计入消耗。
 */
export async function syncMaterialCostRows(
  client: PoolClient,
  tenantId: string,
  settlementId: string,
  workOrderIds: string[],
  opts?: { pruneStale?: boolean },
): Promise<{ upserted: number; removed: number; workOrderIds: string[] }> {
  if (workOrderIds.length === 0) return { upserted: 0, removed: 0, workOrderIds: [] };

  const agg = await client.query(
    // work_order_id 列类型 084 起为 text（对齐 work_orders.id）——cast 明确写 ::text[]，防 uuid 误用回归
    `SELECT il.work_order_id, il.material_id, SUM(il.qty)::numeric(12,2) AS qty,
            m.code AS material_code, m.name AS material_name, m.price AS material_price
     FROM inventory_log il
     JOIN material m ON m.id = il.material_id AND m.tenant_id = il.tenant_id
     WHERE il.tenant_id = $1 AND il.work_order_id = ANY($2::text[])
       AND il.type = 'out' AND il.material_id IS NOT NULL
     GROUP BY il.work_order_id, il.material_id, m.code, m.name, m.price
     ORDER BY il.work_order_id, m.name`,
    [tenantId, workOrderIds],
  );
  if (agg.rows.length === 0 && !opts?.pruneStale) return { upserted: 0, removed: 0, workOrderIds: [] };

  const woCol: string[] = [];
  const matIdCol: Array<string | null> = [];
  const matCodeCol: Array<string | null> = [];
  const matNameCol: Array<string | null> = [];
  const priceCol: number[] = [];
  const qtyCol: number[] = [];
  const amountCol: number[] = [];
  const noteCol: string[] = [];
  for (const r of agg.rows as Array<Record<string, unknown>>) {
    const qty = Number(r.qty) || 0;
    const price = Number(r.material_price) || 0;
    if (qty <= 0) continue; // 聚合出 0/负数（理论上 out 行 qty 恒正）→ 不落空行
    woCol.push(String(r.work_order_id));
    matIdCol.push(r.material_id ? String(r.material_id) : null);
    matCodeCol.push(r.material_code ? String(r.material_code) : null);
    matNameCol.push(r.material_name ? String(r.material_name) : null);
    priceCol.push(price);
    qtyCol.push(qty);
    amountCol.push(Math.round(price * qty * 100) / 100);
    noteCol.push('工单耗材');
  }

  let upserted = 0;
  if (woCol.length > 0) {
    try {
      // §13 裁决1：按 (工单,耗材) UPSERT——冲突目标 = 085 的部分唯一索引 uq_sti_material。
      // 无「整单跳过」：draft 期间追加的消耗同样会被重投影进结算单（E4b 反向转正），≥2 种耗材各占一行。
      const r = await client.query(
        `INSERT INTO settlement_item
           (tenant_id, settlement_id, work_order_id, category_code, category_name, price, qty, amount, note, source, material_id)
         SELECT $1, $2, t.wo_id, t.mat_code, t.mat_name, t.price, t.qty, t.amount, t.note, 'material', t.mat_id
         FROM unnest($3::text[], $4::uuid[], $5::text[], $6::text[], $7::numeric[], $8::numeric[], $9::numeric[], $10::text[])
              AS t(wo_id, mat_id, mat_code, mat_name, price, qty, amount, note)
         ON CONFLICT (tenant_id, work_order_id, material_id) WHERE source = 'material'
         DO UPDATE SET settlement_id = EXCLUDED.settlement_id,
                       category_code = EXCLUDED.category_code,
                       category_name = EXCLUDED.category_name,
                       price = EXCLUDED.price, qty = EXCLUDED.qty, amount = EXCLUDED.amount, note = EXCLUDED.note
         -- V3-D1（结算纵切 P0-1 人工改价保护，088 加列）：被 manual_edited 行占位时
         --   不覆盖、不报错、行原地保留——PG 语义：DO UPDATE ... WHERE 条件为假时该行
         --   跳过更新且 UPSERT 整体仍成功（rowCount 计数随之减少），与全量重投影语义完全兼容。
         WHERE NOT settlement_item.manual_edited`,
        [tenantId, settlementId, woCol, matIdCol, matCodeCol, matNameCol, priceCol, qtyCol, amountCol, noteCol],
      );
      upserted = r.rowCount ?? 0;
    } catch (e: any) {
      // 理论上 UPSERT 已消化常规冲突；仍保留 23505→409 兜底（如极端并发下撞 uq_sti_service 形态）
      if (e?.code === '23505') {
        throw new AppError('CONFLICT', '工单耗材明细并发冲突，请刷新后重试', 409);
      }
      throw e;
    }
  }

  // 全量重投影的清理半边：事实源已无消耗、但结算单头下仍有残留耗材行 → 删除（仅 A2 路径开启）
  let removed = 0;
  if (opts?.pruneStale) {
    const del = await client.query(
      `DELETE FROM settlement_item si
       WHERE si.tenant_id = $1 AND si.source = 'material' AND si.settlement_id = $2
         AND si.work_order_id = ANY($3::text[])
         -- V3-D1：人工行永不自动删（事实源清零也不删——管理员改价是有意为之的口径）
         AND NOT si.manual_edited
         AND NOT EXISTS (
           SELECT 1 FROM unnest($4::text[], $5::uuid[]) AS t(wo_id, mat_id)
           WHERE t.wo_id = si.work_order_id AND t.mat_id = si.material_id
         )`,
      [tenantId, settlementId, workOrderIds, woCol, matIdCol],
    );
    removed = del.rowCount ?? 0;
  }

  // 表头重算：有 upsert 或清理时才动表头；两者皆无（空转）→ 一条多余 SQL 都不写（幂等空转零成本）
  if (upserted > 0 || removed > 0 || agg.rows.length > 0) {
    await recalcHeader(client, tenantId, settlementId);
  }
  return { upserted, removed, workOrderIds: Array.from(new Set(woCol)) };
}

/**
 * 自动结算（E-9 §2.1 · BUG-004）：工单流转到 evaluated 时自动生成结算草稿。
 *
 * 幂等：入口预检该工单是否已有任何结算明细（**不看 source**）→ 有则跳过（skipped，非错误）。
 * 复用：完全走 createSettlementDraft（存在性/状态/占用校验、FOR UPDATE、单号生成、价目预填、耗材联动全免费），
 *       语义与人工 POST /settlements 逐字一致——差别仅 created_by 留痕 'auto:evaluated'。
 * 初始态：draft（复用既有两态机，**不新增状态**）——「自动创建 ≠ 自动生效」，仍需 admin confirm。
 * 事务语义：本函数**自身不开 SAVEPOINT**（由调用方 runAutoSettleStep 包裹）；抛错即冒泡给调用方，
 *          由调用方 ROLLBACK TO SAVEPOINT 隔离，保证「结算故障不拖垮评价流转」。
 */
export async function autoCreateSettlementForOrder(
  client: PoolClient,
  tenantId: string,
  workOrderId: string,
  operator: string = AUTO_SETTLEMENT_OPERATOR,
): Promise<AutoSettleResult> {
  const dup = await client.query(
    `SELECT 1 FROM settlement_item WHERE tenant_id = $1 AND work_order_id = $2 LIMIT 1`,
    [tenantId, workOrderId],
  );
  if ((dup.rowCount ?? 0) > 0) return { created: false, skipped: true, settlementId: null };

  const r = await createSettlementDraft(client, tenantId, [workOrderId], operator);
  if (!r.ok) {
    const conflicts = r.conflicts ?? [];
    // already_settled：并发下可能刚被别的路径占用 → 与入口预检同口径，按幂等跳过
    if (conflicts.length > 0 && conflicts.every((c) => c.reason === 'already_settled')) {
      return { created: false, skipped: true, settlementId: null };
    }
    const first = conflicts[0];
    const why =
      first?.reason === 'not_found'
        ? '工单不存在'
        : first?.reason === 'bad_status'
          ? `工单状态不可入账（${first.status ?? '-'}）`
          : `冲突（${first?.reason ?? 'unknown'}）`;
    throw new AppError('CONFLICT', `自动结算失败：${first?.order_no ?? workOrderId} ${why}`, 409);
  }
  return { created: true, skipped: false, settlementId: r.settlement?.id ?? null };
}

/** 改明细（价格/数量/备注）：仅 draft；重算 item.amount 与表头 total/item_count。
 *  V3-D1（结算纵切 P0-1 人工改价保护）：
 *   - patch 含 price 或 qty → manual_edited=true（重投影永不覆盖，见 syncMaterialCostRows 的 UPSERT WHERE）；
 *   - 只改 note 不置位（修错别字不应冻结数量口径，manual_edited 保持原值）；
 *   - 显式传 manual_edited=false（itemPatchSchema 仅允许字面 false）= 管理员主动放弃人工值、交还重投影。
 *   边际语义：price/qty 与 manual_edited=false 同传属矛盾入参，按冻结处理（安全侧）。 */
export async function updateSettlementItem(
  client: PoolClient,
  tenantId: string,
  settlementId: string,
  itemId: string,
  patch: { price?: number; qty?: number; note?: string; manual_edited?: boolean },
): Promise<SettlementRow> {
  const header = await client.query(
    'SELECT * FROM settlement WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
    [settlementId, tenantId],
  );
  if (header.rows.length === 0) throw new AppError('NOT_FOUND', 'settlement not found', 404);
  if (header.rows[0].status !== 'draft') {
    throw new AppError('CONFLICT', '结算单已确认，不可修改', 409);
  }
  const cur = await client.query(
    'SELECT * FROM settlement_item WHERE id = $1 AND settlement_id = $2 AND tenant_id = $3',
    [itemId, settlementId, tenantId],
  );
  if (cur.rows.length === 0) throw new AppError('NOT_FOUND', 'settlement item not found', 404);
  const item = cur.rows[0];
  const price = patch.price !== undefined ? patch.price : Number(item.price);
  const qty = patch.qty !== undefined ? patch.qty : Number(item.qty);
  const note = patch.note !== undefined ? patch.note : item.note;
  if (!Number.isFinite(price) || price < 0) throw new AppError('BAD_REQUEST', 'price 必须为非负数字', 400);
  if (!Number.isFinite(qty) || qty <= 0) throw new AppError('BAD_REQUEST', 'qty 必须为正数字', 400);
  const amount = Math.round(price * qty * 100) / 100;
  const touchesValue = patch.price !== undefined || patch.qty !== undefined;
  const manualEdited = touchesValue ? true : patch.manual_edited === false ? false : item.manual_edited === true;
  await client.query(
    `UPDATE settlement_item SET price = $1, qty = $2, amount = $3, note = $4, manual_edited = $5
     WHERE id = $6 AND settlement_id = $7 AND tenant_id = $8`,
    [price, qty, amount, note, manualEdited, itemId, settlementId, tenantId],
  );
  return recalcHeader(client, tenantId, settlementId);
}

/** 删除草稿结算单：仅 draft（CASCADE 级联清明细，工单回归"未结算"可再入新单）。 */
export async function deleteSettlement(
  client: PoolClient,
  tenantId: string,
  settlementId: string,
): Promise<void> {
  const header = await client.query(
    'SELECT * FROM settlement WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
    [settlementId, tenantId],
  );
  if (header.rows.length === 0) throw new AppError('NOT_FOUND', 'settlement not found', 404);
  if (header.rows[0].status !== 'draft') {
    throw new AppError('CONFLICT', '结算单已确认，不可删除', 409);
  }
  await client.query('DELETE FROM settlement WHERE id = $1 AND tenant_id = $2', [settlementId, tenantId]);
}

/** 确认锁定：draft→confirmed（写 confirmed_by/confirmed_at）；0 明细→409；已确认（幂等冲突）→409。 */
export async function confirmSettlement(
  client: PoolClient,
  tenantId: string,
  settlementId: string,
  operator?: string,
): Promise<SettlementRow> {
  const header = await client.query(
    'SELECT * FROM settlement WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
    [settlementId, tenantId],
  );
  if (header.rows.length === 0) throw new AppError('NOT_FOUND', 'settlement not found', 404);
  if (header.rows[0].status !== 'draft') {
    throw new AppError('CONFLICT', '结算单已确认，不可重复确认', 409);
  }
  const cnt = await client.query(
    'SELECT COUNT(*)::int AS c FROM settlement_item WHERE settlement_id = $1 AND tenant_id = $2',
    [settlementId, tenantId],
  );
  if ((cnt.rows[0]?.c ?? 0) === 0) {
    throw new AppError('CONFLICT', '结算单无明细，不可确认', 409);
  }
  await client.query(
    `UPDATE settlement SET status = 'confirmed', confirmed_by = $1, confirmed_at = now(), updated_at = now()
     WHERE id = $2 AND tenant_id = $3`,
    [operator ?? 'system', settlementId, tenantId],
  );
  const after = await client.query(
    'SELECT * FROM settlement WHERE id = $1 AND tenant_id = $2',
    [settlementId, tenantId],
  );
  return after.rows[0] as SettlementRow;
}

/**
 * 作废结算单（V3-D2 · 结算纵切 P0-3）：confirmed → voided，误确认的唯一合法出口。
 * 事务语义（调用方 withTenantClient 单事务）：
 *   FOR UPDATE 锁表头（复用 confirmSettlement 同款锁法）→ 全部明细快照进 voided_snapshot
 *   → DELETE 明细行（释放 085 uq_sti_service/uq_sti_material 键位——部分唯一索引谓词只看
 *   settlement_item 行，删行即释放，同工单立即可重建新结算单，零索引手术）→ UPDATE 表头。
 * total/item_count/confirmed_by/confirmed_at 原样冻结（作废前确认过什么，永久可查）。
 * 不可逆：无 un-void，重做 = 建新单（与新单语义一致）。
 * 权限：settlement.edit（与 confirm 同权限，不新增权限点——086 已证新增权限点会被
 *   role_permission 覆盖行语义坑存量租户）。
 */
export async function voidSettlement(
  client: PoolClient,
  tenantId: string,
  settlementId: string,
  opts: { operator: string; reason: string },
): Promise<SettlementRow> {
  const header = await client.query(
    'SELECT * FROM settlement WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
    [settlementId, tenantId],
  );
  if (header.rows.length === 0) throw new AppError('NOT_FOUND', 'settlement not found', 404);
  const st = header.rows[0].status as string;
  if (st === 'draft') {
    throw new AppError('CONFLICT', '草稿单请直接删除（DELETE /settlements/:id），不可作废', 409);
  }
  if (st === 'voided') {
    throw new AppError('CONFLICT', '结算单已作废，不可重复作废', 409);
  }
  // st === 'confirmed'：先快照全部明细，再删行（删行即释放部分唯一索引键位），最后改表头
  const items = await client.query(
    'SELECT * FROM settlement_item WHERE settlement_id = $1 AND tenant_id = $2',
    [settlementId, tenantId],
  );
  await client.query(
    'DELETE FROM settlement_item WHERE settlement_id = $1 AND tenant_id = $2',
    [settlementId, tenantId],
  );
  const upd = await client.query(
    `UPDATE settlement
     SET status = 'voided', voided_by = $1, voided_at = now(), voided_reason = $2,
         voided_snapshot = $3::jsonb, updated_at = now()
     WHERE id = $4 AND tenant_id = $5 RETURNING *`,
    [opts.operator, opts.reason, JSON.stringify(items.rows), settlementId, tenantId],
  );
  return upd.rows[0] as SettlementRow;
}

/** 汇总重算表头 total/item_count（改/删明细后调用），返回最新表头。 */
export async function recalcHeader(client: PoolClient, tenantId: string, settlementId: string): Promise<SettlementRow> {
  const agg = await client.query(
    `SELECT COALESCE(SUM(amount), 0)::numeric(12,2) AS total, COUNT(*)::int AS c
     FROM settlement_item WHERE settlement_id = $1 AND tenant_id = $2`,
    [settlementId, tenantId],
  );
  await client.query(
    `UPDATE settlement SET total = $1, item_count = $2, updated_at = now()
     WHERE id = $3 AND tenant_id = $4`,
    [agg.rows[0].total, agg.rows[0].c, settlementId, tenantId],
  );
  const header = await client.query(
    'SELECT * FROM settlement WHERE id = $1 AND tenant_id = $2',
    [settlementId, tenantId],
  );
  return header.rows[0] as SettlementRow;
}

/** 结算单列表（含明细数/总额，来自表头列；status 可选过滤）。 */
export async function listSettlements(
  client: PoolClient,
  tenantId: string,
  filter: { status?: string; limit?: number; offset?: number },
): Promise<{ items: SettlementRow[]; total: number }> {
  const conds = ['tenant_id = $1'];
  const params: unknown[] = [tenantId];
  if (filter.status) {
    params.push(filter.status);
    conds.push(`status = $${params.length}`);
  }
  const where = conds.join(' AND ');
  const totalR = await client.query(
    `SELECT COUNT(*)::int AS c FROM settlement WHERE ${where}`,
    params,
  );
  const limit = Math.min(Math.max(1, Math.floor(Number(filter.limit) || 20)), 200);
  const offset = Math.max(0, Math.min(Math.floor(Number(filter.offset) || 0), 10000));
  const rows = await client.query(
    `SELECT * FROM settlement WHERE ${where} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  const items = rows.rows as SettlementRow[];
  if (items.length > 0) {
    const counts = await client.query(
      `SELECT settlement_id, COUNT(*)::int AS c
         FROM settlement_item
        WHERE tenant_id = $1
          AND settlement_id = ANY($2::uuid[])
          AND (price IS NULL OR price = 0)
        GROUP BY settlement_id`,
      [tenantId, items.map((x) => x.id)],
    );
    const byId = new Map<string, number>(
      counts.rows.map((x: { settlement_id: string; c: number }) => [x.settlement_id, Number(x.c)]),
    );
    for (const item of items) item.unpriced_count = byId.get(item.id) ?? 0;
  }
  return { items, total: totalR.rows[0].c };
}

/** 结算单详情（含 items，items 关联 work_orders 带出 order_no/category）。 */
export async function getSettlementDetail(
  client: PoolClient,
  tenantId: string,
  settlementId: string,
): Promise<{ settlement: SettlementRow; items: any[] } | null> {
  const header = await client.query(
    'SELECT * FROM settlement WHERE id = $1 AND tenant_id = $2',
    [settlementId, tenantId],
  );
  if (header.rows.length === 0) return null;
  const items = await client.query(
    `SELECT si.*, wo.order_no, wo.catalog AS work_order_category, wo.title AS work_order_title
     FROM settlement_item si
     LEFT JOIN work_orders wo ON wo.id = si.work_order_id
     WHERE si.settlement_id = $1 AND si.tenant_id = $2
     ORDER BY si.created_at ASC`,
    [settlementId, tenantId],
  );
  return { settlement: header.rows[0] as SettlementRow, items: items.rows };
}

// CSV 导出（asset.ts 范式）：BOM + UTF-8；confirmed 与 draft 均可导。
const SETTLEMENT_CSV_HEADERS = ['单号', '分类', '价目', '数量', '金额', '备注', '工单号'] as const;

export interface SettlementCsvRow {
  settlement_no: string;
  category_name?: string | null;
  category_code?: string | null;
  price: string | number;
  qty: string | number;
  amount: string | number;
  note?: string | null;
  order_no?: string | null;
}

/** CSV 构造（纯函数，可单测）：首列单号、末列工单号，BOM 头。 */
export function buildSettlementCsv(rows: SettlementCsvRow[]): string {
  const lines = [SETTLEMENT_CSV_HEADERS.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.settlement_no,
        r.category_name ?? r.category_code ?? '',
        r.price,
        r.qty,
        r.amount,
        r.note ?? '',
        r.order_no ?? '',
      ]
        .map((v) => csvEscape(v == null ? '' : String(v)))
        .join(','),
    );
  }
  return '﻿' + lines.join('\r\n');
}
