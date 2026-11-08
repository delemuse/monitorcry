/**
 * 持仓成本录入/导入：给某一个持仓设总买入成本（美元），供 P&L 与跌破成本报警用。
 *
 * 成本是**该持仓当前余额的总成本**，不是单价 —— 与 GMGN
 * GET /v1/user/wallet_holdings 的 accu_cost 同口径，未来可直接对接填充。
 * TODO(GMGN): 接通 GMGN API（需用户提供 API key + Ed25519 签名）后，
 * 用 accu_cost 自动回填这里；在此之前只接受手动录入/导入。
 *
 * 只能改自己的钱包：walletId 必须属于当前登录用户，否则 403。
 * 单条与批量共用一个接口：批量一次最多 500 条，逐条校验、逐条记结果。
 */
import { NextResponse } from 'next/server';
import { currentUser } from '../../../../../lib/accountAuth.ts';
import {
  listWallets, setHoldingCost, MAX_HOLDING_COST_USD,
} from '../../../../../db/walletRepo.ts';
import { BELOW_COST_DROP_THRESHOLD } from '../../../../../worker/pumpState.ts';

export const dynamic = 'force-dynamic';

/** 跌破成本报警的阈值与成本上限，前端展示规则用。 */
export async function GET(req: Request) {
  const u = currentUser(req);
  if (!u) return NextResponse.json({ error: '需要登录个人账号' }, { status: 401 });
  return NextResponse.json({
    belowCostDropThreshold: BELOW_COST_DROP_THRESHOLD,
    maxCostUsd: MAX_HOLDING_COST_USD,
  });
}

interface CostItem {
  walletId?: unknown;
  tokenId?: unknown;
  costUsd?: unknown;
}

function setOne(
  ownWalletIds: ReadonlySet<string>, item: CostItem,
): { ok: true; walletId: string; tokenId: string; costUsd: number | null }
  | { ok: false; walletId: string | null; tokenId: string | null; error: string } {
  const walletId = typeof item.walletId === 'string' ? item.walletId : null;
  const tokenId = typeof item.tokenId === 'string' ? item.tokenId : null;
  if (!walletId || !tokenId) {
    return { ok: false, walletId, tokenId, error: 'walletId 与 tokenId 必填' };
  }
  if (!ownWalletIds.has(walletId)) {
    return { ok: false, walletId, tokenId, error: '这个钱包不属于当前账号' };
  }
  const raw = item.costUsd;
  // null 表示清除成本；undefined 是漏传了字段，不是同一回事
  if (raw !== null && typeof raw !== 'number') {
    return { ok: false, walletId, tokenId, error: '成本要是数字，清除请传 null' };
  }
  if (!setHoldingCost(walletId, tokenId, raw)) {
    return {
      ok: false, walletId, tokenId,
      error: `成本要在 $0 到 $${MAX_HOLDING_COST_USD.toLocaleString('en-US')} 之间，且持仓必须存在`,
    };
  }
  return { ok: true, walletId, tokenId, costUsd: raw };
}

export async function POST(req: Request) {
  const u = currentUser(req);
  if (!u) return NextResponse.json({ error: '需要登录个人账号' }, { status: 401 });

  let body: CostItem & { items?: unknown };
  try { body = await req.json() as CostItem & { items?: unknown }; }
  catch { return NextResponse.json({ error: '请求不是合法 JSON' }, { status: 400 }); }

  const ownWalletIds = new Set(listWallets(u.id).map((w) => w.id));

  if (Array.isArray(body.items)) {
    if (body.items.length > 500) {
      return NextResponse.json({ error: '批量一次最多 500 条' }, { status: 400 });
    }
    const failed: Array<{ walletId: string | null; tokenId: string | null; error: string }> = [];
    let updated = 0;
    for (const item of body.items) {
      if (item === null || typeof item !== 'object') {
        failed.push({ walletId: null, tokenId: null, error: '条目格式错误' });
        continue;
      }
      const r = setOne(ownWalletIds, item as CostItem);
      if (r.ok) updated++;
      else failed.push({ walletId: r.walletId, tokenId: r.tokenId, error: r.error });
    }
    return NextResponse.json({ ok: true, updated, failed });
  }

  const r = setOne(ownWalletIds, body);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 });
  return NextResponse.json({
    ok: true, walletId: r.walletId, tokenId: r.tokenId, costUsd: r.costUsd,
  });
}
