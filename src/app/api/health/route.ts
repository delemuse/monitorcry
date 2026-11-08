import { NextResponse } from 'next/server';
import { requireActor, isDenied } from '../../../lib/accountAuthServer.ts';
import { getConfig } from '../../../lib/config.ts';
import { nowSec } from '../../../lib/time.ts';
import * as repo from '../../../db/repo.ts';
import { getRawDb } from '../../../db/index.ts';
import { pumpHealthRows } from '../../../db/pumpHealthRepo.ts';
import { pumpHealthSnapshot } from '../../../lib/pumpHealthStatus.ts';

export const dynamic = 'force-dynamic';

export function GET(req: Request) {
  const actor = requireActor(req);
  if (isDenied(actor)) return actor;

  const cfg = getConfig();
  const tokens = repo.listAllTokens();
  const cutoff = nowSec() - cfg.polling.staleMinutes * 60;
  const stale = tokens.filter(
    (t) => t.enabled === 1 && t.frozen === 0 && (t.lastQuoteAt === null || t.lastQuoteAt < cutoff),
  );
  const lastRun = repo.getLastPollRun();

  // 投递失败的报警（§8.3：UI 顶部横幅）
  const failedDeliveries = repo.listAlerts(50).filter((a) => {
    if (!a.delivered) return a.firedAt > nowSec() - 7200;
    try {
      return (JSON.parse(a.delivered) as Array<{ ok: boolean }>).some((d) => !d.ok);
    } catch { return true; }
  }).length;

  /**
   * 15 秒快轮次的价格覆盖：当前无价的监控币数。
   *
   * wallet_xxyy_token_health 只为"曾经有过价"的币建行：
   * last_missing_at 非空 = 上次有价之后、XXYY 与 DexScreener 兜底
   * 都拿不到价（兜底补到的币会把这格清掉，见 xxyyAlertEngine.fetchDsFallback）。
   * 从未有过价的币不在表里，所以这是下限 —— 但"曾经有价、现在没价"
   * 恰恰是最值得盯的掉线信号。
   */
  const db = getRawDb();
  const monitoredTokens = (db.prepare(
    `SELECT COUNT(DISTINCT h.token_id) AS n FROM holdings h
       INNER JOIN wallets w ON w.id = h.wallet_id
      WHERE h.monitored = 1 AND w.enabled = 1`,
  ).get() as { n: number }).n;
  const pricelessTokens = (db.prepare(
    `SELECT COUNT(*) AS n FROM wallet_xxyy_token_health WHERE last_missing_at IS NOT NULL`,
  ).get() as { n: number }).n;

  return NextResponse.json({
    tokens: tokens.length,
    enabled: tokens.filter((t) => t.enabled === 1).length,
    staleTokens: stale.map((t) => ({ id: t.id, lastQuoteAt: t.lastQuoteAt, failCount: t.failCount })),
    failedDeliveries,
    priceHealth: { monitoredTokens, pricelessTokens },
    lastPoll: lastRun
      ? { startedAt: lastRun.startedAt, finishedAt: lastRun.finishedAt,
          requested: lastRun.tokensRequested, covered: lastRun.tokensCovered,
          errors: lastRun.errors ? JSON.parse(lastRun.errors) : [] }
      : null,
    sources: repo.listSourceHealth(),
    pumpHealth: pumpHealthSnapshot(pumpHealthRows(), nowSec()),
  });
}
