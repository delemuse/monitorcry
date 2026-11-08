/**
 * 钱包报警的 XXYY 快链路。
 *
 * 这里只处理已经通过资格筛选（holdings.monitored=1）的币。DexScreener 的
 * 流动性、成交量和链接更新继续由慢轮次负责，但绝不再挡住本模块的当前价。
 */
import { Decimal } from '../lib/decimal.ts';
import { getRawDb } from '../db/index.ts';
import * as wr from '../db/walletRepo.ts';
import {
  bootstrapXxyyCandlesFromShadow, loadXxyy5mCandles, pruneXxyyCandles,
  upsertXxyyCandle, xxyyHistoryStart, xxyyWindowHighsBefore, XXYY_PRICE_REGIME,
  DEXSCREENER_FALLBACK_PRICE_REGIME,
  type XxyyHighPoint,
} from '../db/xxyyCandleRepo.ts';
import { beginXxyyAlertRun, completeXxyyAlertRun } from '../db/pumpHealthRepo.ts';
import {
  fetchXxyyPricesDetailed, normalizeMint, supportsChain,
  type XxyyPricesDetailedResult, type XxyyQuote,
} from '../sources/xxyy.ts';
import { fetchBatchQuotesDetailed } from '../sources/dexscreenerBatch.ts';
import {
  computeDrops, computeMultiples, WINDOW_SECONDS,
  type PumpBasis, type PumpTimeframe,
} from './pumpWindows.ts';
import {
  ADVANCE_RATIO, BELOW_COST_DROP_THRESHOLD, CRASH_DROPS, DEDUP_WINDOW_SECONDS,
  LEVELS, REARM_RATIO, evaluateCrash, evaluatePump, pickCrashWinner, pickWinner,
  seedCrashState, seedPumpState, shouldFireOnAdvance, shouldFireOnCrashAdvance,
  suppressedByRecent, suppressedByRecentCrash,
  type PendingFire, type PumpSnapshot, type RecentAlert, type RecentCrashAlert,
} from './pumpState.ts';
import {
  ATH_WINDOWS, describeWindow, largestBrokenWindow, windowRank,
} from './athWindows.ts';
import { BREAKOUT_MARGIN, REARM_RATIO as ATH_REARM_RATIO, ADVANCE_RATIO as ATH_ADVANCE_RATIO } from './athState.ts';
import { fanout, MIN_ALERT_VALUE_USD } from './pumpEngine.ts';
import { maybeAlertCoverageCliff, recordVerdict } from './sourceWatch.ts';
import { deliverPumpAlert, notifyPlain, type PumpTelegramAlert } from './notifier.ts';
import { toHumanAmount } from '../sources/erc20.ts';
import { makeLogger } from '../lib/log.ts';
import { safeErrorMessage } from '../lib/mask.ts';
import { nowSec } from '../lib/time.ts';
import { randomUUID } from 'node:crypto';

const log = makeLogger('xxyy-alert-engine');

/** XXYY 一批最多 500 个地址，当前全量热币通常 2 秒内完成；15 秒留足余量。 */
export const XXYY_ALERT_INTERVAL_SECONDS = 15;
const ATH_WINDOW_CACHE_SECONDS = 300;

export interface XxyyAlertDeps {
  fetchPricesDetailed: typeof fetchXxyyPricesDetailed;
  /**
   * DexScreener 兜底取价。XXYY 某链整轮异常时，用它补那条链缺失的币；
   * 传 null/省略表示不兜底（单元测试默认不兜底，避免真的请求外部接口）。
   */
  fetchDsQuotesDetailed?: typeof fetchBatchQuotesDetailed | null;
  clock?: () => number;
}

export const realXxyyAlertDeps: XxyyAlertDeps = {
  fetchPricesDetailed: fetchXxyyPricesDetailed,
  fetchDsQuotesDetailed: fetchBatchQuotesDetailed,
  clock: nowSec,
};

export interface XxyyAlertTickResult {
  requested: number;
  covered: number;
  evaluated: number;
  pendingConfirmation: number;
  failures: number;
  evalErrors: number;
  /** 本轮暴跌报警行数（pump_alerts 里 kind='crash'/'crash-advance' 的行数） */
  crashAlerts: number;
  /** 本轮跌破成本报警行数（kind='below-cost'） */
  belowCostAlerts: number;
  /** 本轮 DexScreener 兜底补到的币数 */
  fallbackCovered: number;
  /** 本轮是否动用过 DexScreener 兜底 */
  fallbackUsed: boolean;
  /** 本轮结束时仍无价的监控币数（XXYY 与兜底都拿不到价） */
  priceless: number;
}

interface StateKey { tokenId: string; timeframe: string; basis: string; level: number }

function loadStates(tokenId: string): Map<string, PumpSnapshot> {
  const rows = getRawDb().prepare(
    `SELECT timeframe, basis, level, state, last_fired_at
       FROM wallet_xxyy_pump_states WHERE token_id = ?`,
  ).all(tokenId) as Array<{
    timeframe: string; basis: string; level: number; state: string; last_fired_at: number | null;
  }>;
  const out = new Map<string, PumpSnapshot>();
  for (const row of rows) {
    out.set(`${row.timeframe}|${row.basis}|${row.level}`, {
      state: row.state === 'FIRED' ? 'FIRED' : 'ARMED',
      lastFiredAt: row.last_fired_at,
    });
  }
  return out;
}

function saveState(key: StateKey, state: PumpSnapshot): void {
  getRawDb().prepare(
    `INSERT INTO wallet_xxyy_pump_states
       (token_id, timeframe, basis, level, state, last_fired_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(token_id, timeframe, basis, level) DO UPDATE SET
       state = excluded.state, last_fired_at = excluded.last_fired_at`,
  ).run(key.tokenId, key.timeframe, key.basis, key.level, state.state, state.lastFiredAt);
}

function recentAlert(
  tokenId: string, now: number, regime: string = XXYY_PRICE_REGIME,
): RecentAlert | null {
  const rows = getRawDb().prepare(
    `SELECT fired_at, level, price_usd FROM pump_alerts
      WHERE token_id = ? AND fired_at >= ? AND price_regime = ?
        AND kind IN ('level', 'advance', 'pump-ath')`,
  ).all(tokenId, now - DEDUP_WINDOW_SECONDS, regime) as Array<{
    fired_at: number; level: number; price_usd: string | null;
  }>;
  if (rows.length === 0) return null;
  let at = 0;
  let level = 0;
  let maxPrice = new Decimal(0);
  for (const row of rows) {
    at = Math.max(at, row.fired_at);
    level = Math.max(level, row.level);
    if (!row.price_usd) continue;
    try {
      const value = new Decimal(row.price_usd);
      if (value.gt(maxPrice)) maxPrice = value;
    } catch { /* 历史坏行不参与价格锚点 */ }
  }
  return { at, level, maxPrice };
}

function loadCrashStates(tokenId: string): Map<string, PumpSnapshot> {
  const rows = getRawDb().prepare(
    `SELECT timeframe, basis, level, state, last_fired_at
       FROM wallet_xxyy_crash_states WHERE token_id = ?`,
  ).all(tokenId) as Array<{
    timeframe: string; basis: string; level: number; state: string; last_fired_at: number | null;
  }>;
  const out = new Map<string, PumpSnapshot>();
  for (const row of rows) {
    out.set(`${row.timeframe}|${row.basis}|${row.level}`, {
      state: row.state === 'FIRED' ? 'FIRED' : 'ARMED',
      lastFiredAt: row.last_fired_at,
    });
  }
  return out;
}

function saveCrashState(key: StateKey, state: PumpSnapshot): void {
  getRawDb().prepare(
    `INSERT INTO wallet_xxyy_crash_states
       (token_id, timeframe, basis, level, state, last_fired_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(token_id, timeframe, basis, level) DO UPDATE SET
       state = excluded.state, last_fired_at = excluded.last_fired_at`,
  ).run(key.tokenId, key.timeframe, key.basis, key.level, state.state, state.lastFiredAt);
}

/**
 * 窗口内暴跌报过什么。与 recentAlert 分开查 —— 暴跌行不能参与暴涨的
 * 去重锚点（否则一个币先暴跌、随后暴涨会被当成"同一件事"压制），反之亦然。
 */
function recentCrashAlert(
  tokenId: string, now: number, regime: string = XXYY_PRICE_REGIME,
): RecentCrashAlert | null {
  const rows = getRawDb().prepare(
    `SELECT fired_at, level, price_usd FROM pump_alerts
      WHERE token_id = ? AND fired_at >= ? AND price_regime = ?
        AND kind IN ('crash', 'crash-advance')`,
  ).all(tokenId, now - DEDUP_WINDOW_SECONDS, regime) as Array<{
    fired_at: number; level: number; price_usd: string | null;
  }>;
  if (rows.length === 0) return null;
  let at = 0;
  let level = 0;
  let minPrice: Decimal | null = null;
  for (const row of rows) {
    at = Math.max(at, row.fired_at);
    level = Math.max(level, row.level);
    if (!row.price_usd) continue;
    try {
      const value = new Decimal(row.price_usd);
      if (minPrice === null || value.lt(minPrice)) minPrice = value;
    } catch { /* 历史坏行不参与价格锚点 */ }
  }
  if (minPrice === null) return null;
  return { at, level, minPrice };
}

function pickBestWindow(
  windows: Array<{ timeframe: PumpTimeframe; basis: PumpBasis; multiple: Decimal }>, now: number,
): PendingFire | null {
  let best: typeof windows[number] | null = null;
  for (const window of windows) {
    if (!best) { best = window; continue; }
    const compared = window.multiple.comparedTo(best.multiple);
    if (compared > 0 || (compared === 0
        && WINDOW_SECONDS[window.timeframe] < WINDOW_SECONDS[best.timeframe])) best = window;
  }
  return best ? {
    tokenId: '', timeframe: best.timeframe, basis: best.basis,
    level: 0, multiple: best.multiple, at: now,
  } : null;
}

/** 暴跌补报时用哪个窗口描述这次下跌。规则与 pickBestWindow 镜像：跌幅最深，相同则窗口最短。 */
function pickBestDropWindow(
  drops: Array<{ timeframe: PumpTimeframe; basis: PumpBasis; drop: Decimal }>, now: number,
): PendingFire | null {
  let best: typeof drops[number] | null = null;
  for (const drop of drops) {
    if (!best) { best = drop; continue; }
    const compared = drop.drop.comparedTo(best.drop);
    if (compared > 0 || (compared === 0
        && WINDOW_SECONDS[drop.timeframe] < WINDOW_SECONDS[best.timeframe])) best = drop;
  }
  return best ? {
    tokenId: '', timeframe: best.timeframe, basis: best.basis,
    // multiple 是现价/基准价 = 1 - 跌幅，与 PendingFire 的"实际倍数"口径一致
    level: 0, multiple: new Decimal(1).minus(best.drop), at: now,
  } : null;
}

/* ---------------- 跌破成本 ---------------- */

type BelowCostStateKey = { walletId: string; tokenId: string };

function loadBelowCostState(key: BelowCostStateKey): PumpSnapshot {
  const row = getRawDb().prepare(
    `SELECT state, last_fired_at FROM wallet_xxyy_below_cost_states
      WHERE wallet_id = ? AND token_id = ?`,
  ).get(key.walletId, key.tokenId) as
    { state: string; last_fired_at: number | null } | undefined;
  if (!row) return { state: 'ARMED', lastFiredAt: null };
  return {
    state: row.state === 'FIRED' ? 'FIRED' : 'ARMED',
    lastFiredAt: row.last_fired_at,
  };
}

function saveBelowCostState(key: BelowCostStateKey, state: PumpSnapshot): void {
  getRawDb().prepare(
    `INSERT INTO wallet_xxyy_below_cost_states (wallet_id, token_id, state, last_fired_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(wallet_id, token_id) DO UPDATE SET
       state = excluded.state, last_fired_at = excluded.last_fired_at`,
  ).run(key.walletId, key.tokenId, state.state, state.lastFiredAt);
}

/**
 * 跌破成本判定：对每个录了成本的持仓算现值，低于成本价 (1 - 阈值) 就报。
 *
 * 成本是每钱包每币各不相同的，所以状态按 (wallet_id, token_id) 存、
 * 报警行按持有人各写一行（multiple 是各人自己的现值/成本）。
 * 粉尘持仓（现值低于各人的 minAlertValueUsd）不报 —— 与 fanout 同规则。
 * 现值回到成本价 (1 - 阈值×0.8) 以上才重新武装（滞回，避免在成本线附近反复响）。
 *
 * 返回 null 表示本轮没有跌破成本的持仓。
 */
function evaluateBelowCost(
  tokenId: string,
  holders: ReturnType<typeof wr.usersHoldingToken>,
  price: Decimal,
  now: number,
  marketCapUsd: number | null,
  quoteFetchedAt: number,
  priceSource: string,
  priceRegime: string,
): { notified: number; telegram: PumpTelegramAlert | null } | null {
  let notified = 0;
  let totalValue = new Decimal(0);
  let totalCost = new Decimal(0);
  let holdersAffected = 0;
  const belowLine = new Decimal(1).minus(BELOW_COST_DROP_THRESHOLD);
  const rearmLine = new Decimal(1).minus(
    new Decimal(BELOW_COST_DROP_THRESHOLD).mul(REARM_RATIO),
  );

  for (const h of holders) {
    if (h.monitored !== 1) continue;
    if (h.costUsd === null || h.costUsd <= 0) continue;
    const amount = toHumanAmount(h.balance, h.decimals);
    if (amount === null) continue;
    const value = amount.mul(price);
    // 粉尘不报：与 fanout 的 minAlertValueUsd 规则一致
    const floor = h.minAlertValueUsd ?? MIN_ALERT_VALUE_USD;
    if (value.lt(new Decimal(String(floor)))) continue;

    const cost = new Decimal(String(h.costUsd));
    const key = { walletId: h.walletId, tokenId };
    const state = loadBelowCostState(key);
    if (value.lt(cost.mul(belowLine))) {
      if (state.state === 'FIRED') continue;   // 已报过，等回升重新武装
      wr.insertPumpAlert({
        id: randomUUID(),
        userId: h.userId,
        tokenId,
        firedAt: now,
        timeframe: '24h',
        basis: 'low',
        // level 存阈值百分比（20 = -20% 档），前端与 Telegram 据此措辞
        level: BELOW_COST_DROP_THRESHOLD * 100,
        multiple: value.div(cost).toString(),
        priceUsd: price.toString(),
        basePriceUsd: cost.toString(),
        baseTs: null,
        athWindow: null,
        marketCapUsd,
        quoteFetchedAt,
        evaluatedAt: now,
        priceSource,
        priceRegime,
        balance: h.balance,
        valueUsd: value.toString(),
        ackedAt: null,
        kind: 'below-cost',
      });
      saveBelowCostState(key, { state: 'FIRED', lastFiredAt: now });
      notified++;
      holdersAffected++;
      totalValue = totalValue.plus(value);
      totalCost = totalCost.plus(cost);
    } else if (state.state === 'FIRED' && value.gt(cost.mul(rearmLine))) {
      // 回到成本线上方滞回位置，重新武装；本身不触发
      saveBelowCostState(key, { state: 'ARMED', lastFiredAt: state.lastFiredAt });
    }
  }

  if (notified === 0) return null;
  return {
    notified,
    telegram: {
      tokenId,
      kind: 'below-cost',
      timeframe: '24h',
      basis: 'low',
      level: BELOW_COST_DROP_THRESHOLD * 100,
      multiple: totalValue.div(totalCost).toString(),
      priceUsd: price.toString(),
      basePriceUsd: totalCost.toString(),
      marketCapUsd,
      valueUsd: totalValue.toString(),
      holdersAffected,
      priceRegime,
    },
  };
}

interface XxyyAthRow {
  ath_price: string | null;
  ath_ts: number | null;
  history_start_ts: number | null;
  last_alert_price: string | null;
  last_window: string | null;
  window_highs: string | null;
  window_highs_at: number | null;
}

function parseHighs(raw: string | null): Map<string, XxyyHighPoint> {
  const out = new Map<string, XxyyHighPoint>();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const [key, value] of Object.entries(parsed)) {
      const point = typeof value === 'string'
        ? { price: value, ts: null }
        : value && typeof value === 'object'
          ? value as { price?: unknown; ts?: unknown } : null;
      if (!point || typeof point.price !== 'string') continue;
      const price = new Decimal(point.price);
      const ts = typeof point.ts === 'number' && Number.isInteger(point.ts) ? point.ts : null;
      if (price.isFinite() && price.gt(0)) out.set(key, { price, ts });
    }
  } catch { /* 坏缓存下一轮重建 */ }
  return out;
}

function highest(values: Iterable<XxyyHighPoint>, fallback: XxyyHighPoint): XxyyHighPoint {
  let best = fallback;
  for (const value of values) if (value.price.gt(best.price)) best = value;
  return best;
}

function serializeHighs(highs: Map<string, XxyyHighPoint>): string {
  return JSON.stringify(Object.fromEntries(
    [...highs].map(([key, point]) => [key, { price: point.price.toString(), ts: point.ts }]),
  ));
}

interface AthFire {
  winner: PendingFire;
  kind: 'ath' | 'ath-advance';
  basePrice: Decimal;
  baseTs: number | null;
  windowKey: string;
}

/** 调用时 current 尚未写入历史，因此 highsBefore 不会把突破价吞进参照线。 */
function evaluateAth(
  tokenId: string, price: Decimal, now: number, highsBefore: Map<string, XxyyHighPoint>,
): AthFire | null {
  const db = getRawDb();
  const row = db.prepare(
    `SELECT ath_price, ath_ts, history_start_ts, last_alert_price, last_window,
            window_highs, window_highs_at
       FROM wallet_xxyy_ath WHERE token_id = ?`,
  ).get(tokenId) as XxyyAthRow | undefined;
  const start = xxyyHistoryStart(tokenId);

  // 切源首轮只建立 XXYY 自己的基准，不把影子期已经发生的涨幅补报给所有人。
  if (!row) {
    const initial = highest(highsBefore.values(), { price, ts: now });
    db.prepare(
      `INSERT INTO wallet_xxyy_ath
         (token_id, ath_price, ath_ts, history_start_ts, state,
          window_highs, window_highs_at, updated_at)
       VALUES (?, ?, ?, ?, 'ARMED', ?, ?, ?)`,
    ).run(
      tokenId, initial.price.toString(), initial.ts ?? now, start,
      serializeHighs(highsBefore),
      now, now,
    );
    return null;
  }

  let highs = row.window_highs_at !== null && now - row.window_highs_at < ATH_WINDOW_CACHE_SECONDS
    ? parseHighs(row.window_highs)
    : highsBefore;
  if (highs.size === 0) highs = highsBefore;
  if (row.window_highs_at === null || now - row.window_highs_at >= ATH_WINDOW_CACHE_SECONDS) {
    db.prepare(
      `UPDATE wallet_xxyy_ath SET window_highs = ?, window_highs_at = ?,
          history_start_ts = COALESCE(history_start_ts, ?), updated_at = ?
        WHERE token_id = ?`,
    ).run(
      serializeHighs(highs),
      now, start, now, tokenId,
    );
  }
  if (highs.size === 0) return null;

  const coveredFrom = row.history_start_ts ?? start;
  const highPrices = new Map([...highs].map(([key, point]) => [key, point.price]));
  const broken = largestBrokenWindow(price, highPrices, coveredFrom, now, BREAKOUT_MARGIN);
  const shortest = highs.get(ATH_WINDOWS[0]!.key);
  if (shortest && row.last_window
    && price.lt(shortest.price.mul(new Decimal(String(ATH_REARM_RATIO))))) {
    db.prepare(
      `UPDATE wallet_xxyy_ath SET state = 'ARMED', last_window = NULL,
          last_alert_price = NULL, ref_ath = NULL, updated_at = ? WHERE token_id = ?`,
    ).run(now, tokenId);
    return null;
  }
  if (!broken) {
    const old = row.ath_price ? new Decimal(row.ath_price) : new Decimal(0);
    if (price.gt(old)) {
      db.prepare(
        `UPDATE wallet_xxyy_ath SET ath_price = ?, ath_ts = ?, updated_at = ? WHERE token_id = ?`,
      ).run(price.toString(), now, now, tokenId);
    }
    return null;
  }

  const previousRank = row.last_window ? windowRank(row.last_window) : -1;
  const currentRank = windowRank(broken.key);
  const lastAlert = row.last_alert_price ? new Decimal(row.last_alert_price) : null;
  const isNewWindow = currentRank > previousRank;
  const advanced = !isNewWindow && lastAlert !== null
    && price.gte(lastAlert.mul(new Decimal(String(ATH_ADVANCE_RATIO))));
  if (!isNewWindow && !advanced) return null;

  const ref = highs.get(broken.key)!;
  db.prepare(
    `UPDATE wallet_xxyy_ath SET ath_price = ?, ath_ts = ?, state = 'FIRED',
        last_alert_price = ?, last_alert_at = ?, ref_ath = ?, last_window = ?, updated_at = ?
      WHERE token_id = ?`,
  ).run(
    price.toString(), now, price.toString(), now, ref.price.toString(), broken.key, now, tokenId,
  );
  log.debug(`${tokenId} XXYY ${describeWindow(broken)}`);
  return {
    winner: {
      tokenId, timeframe: '24h', basis: 'low', level: 0,
      multiple: price.div(ref.price), at: now,
    },
    kind: isNewWindow ? 'ath' : 'ath-advance',
    basePrice: ref.price,
    baseTs: ref.ts,
    windowKey: broken.key,
  };
}

interface QuoteEvaluation {
  evaluated: boolean;
  /** 本轮该币写出的暴跌报警行数 */
  crashAlerts: number;
  /** 本轮该币写出的跌破成本报警行数 */
  belowCostAlerts: number;
  /** 本轮产生的 Telegram 载荷；调用方在批次事务提交后才发出。 */
  telegrams: PumpTelegramAlert[];
}

interface QuoteEvalOptions {
  priceSource?: string;
  priceRegime?: string;
  /**
   * 是否把本轮价格写进 XXYY candle。
   * DexScreener 兜底价不写 —— 两个源不是同一种测量，混进 XXYY 历史
   * 会让之后的窗口基准失真；兜底只解决"本轮有没有价"，不污染历史。
   */
  writeCandle?: boolean;
}

function evaluateQuote(
  tokenId: string, quote: XxyyQuote, now: number,
  opts: QuoteEvalOptions = {},
): QuoteEvaluation {
  const none: QuoteEvaluation =
    { evaluated: false, crashAlerts: 0, belowCostAlerts: 0, telegrams: [] };
  const priceSource = opts.priceSource ?? 'xxyy';
  const priceRegime = opts.priceRegime ?? XXYY_PRICE_REGIME;
  const writeCandle = opts.writeCandle ?? true;

  let price: Decimal;
  try { price = new Decimal(quote.priceUsd); }
  catch { return none; }
  if (!price.isFinite() || price.lte(0)) return none;

  const holders = wr.usersHoldingToken(tokenId);
  if (!holders.some((holder) => holder.monitored === 1)) return none;

  // ATH 必须先拿旧高点，再把 current 写进去；顺序反过来会让新高永远追不上自己。
  const highsBefore = xxyyWindowHighsBefore(tokenId, ATH_WINDOWS, now);
  if (writeCandle) {
    const written = upsertXxyyCandle(
      tokenId, quote.priceUsd, quote.marketCapUsd, quote.fetchedAt ?? now,
    );
    if (written.status === 'pending-confirmation') {
      log.warn(`${tokenId} ${written.reason}`);
      return none;
    }
    if (written.status === 'rejected') {
      log.warn(`${tokenId} ${written.reason}`);
      return none;
    }
  }

  const candles = loadXxyy5mCandles(tokenId, now - 86400 - 600);
  const windows = computeMultiples(candles, price, now);
  const drops = computeDrops(candles, price, now);
  const persist = getRawDb().transaction((): {
    notified: number; crashAlerts: number; belowCostAlerts: number;
    telegrams: PumpTelegramAlert[];
  } | null => {
    const states = loadStates(tokenId);
    const fires: PendingFire[] = [];
    for (const window of windows) {
      for (const level of LEVELS) {
        const id = `${window.timeframe}|${window.basis}|${level}`;
        const previous = states.get(id);
        if (!previous) {
          saveState(
            { tokenId, timeframe: window.timeframe, basis: window.basis, level },
            seedPumpState(window.multiple, level),
          );
          continue;
        }
        const result = evaluatePump(previous, { multiple: window.multiple, level, now });
        // 稳定行情时绝大多数状态没有变化。旧逻辑仍会每 15 秒为每个币写
        // 24 行 pump_states，线上约 380 币就是每轮九千多次空覆盖。
        // 穿档、重武装或 lastFiredAt 改变时才需要落库；未被选中的穿档
        // 仍会从 ARMED 变 FIRED，因此不会破坏“所有档位都消费”的不变量。
        if (result.next.state !== previous.state
          || result.next.lastFiredAt !== previous.lastFiredAt) {
          saveState(
            { tokenId, timeframe: window.timeframe, basis: window.basis, level }, result.next,
          );
        }
        if (result.fire) fires.push({
          tokenId, timeframe: window.timeframe, basis: window.basis,
          level, multiple: window.multiple, at: now,
        });
      }
    }

    const recent = recentAlert(tokenId, now, priceRegime);
    const crossed = pickWinner(fires);
    let winner: PendingFire | null = null;
    let kind: 'level' | 'advance' = 'level';
    if (crossed && !suppressedByRecent(recent, now, crossed.level)) {
      winner = crossed;
    } else if (shouldFireOnAdvance(recent, now, price)) {
      const best = pickBestWindow(windows, now);
      if (best) {
        winner = { ...best, level: recent!.level };
        kind = 'advance';
      }
    }

    // ---- 暴跌：同一批窗口、同一套状态机，方向反过来 ----
    //
    // 注意这里遍历的是 windows（全部窗口），不是 drops（只有跌了的窗口）：
    // 跌幅为 0 的窗口也要建状态（ARMED），否则一个币首次被看到时没跌、
    // 下一轮才跌，状态机第一次见到它会当成冷启动 seed 静默吃掉 ——
    // 而那一段恰恰是进入监控之后发生的真行情。暴涨没有这个问题，
    // 因为 multiple 对任何价格都有定义，首轮一定建得出状态。
    const crashStates = loadCrashStates(tokenId);
    const crashFires: PendingFire[] = [];
    for (const w of windows) {
      const drop = new Decimal(1).minus(w.multiple);
      for (const level of CRASH_DROPS) {
        const id = `${w.timeframe}|${w.basis}|${level}`;
        const previous = crashStates.get(id);
        if (!previous) {
          saveCrashState(
            { tokenId, timeframe: w.timeframe, basis: w.basis, level },
            seedCrashState(drop, level),
          );
          continue;
        }
        const result = evaluateCrash(previous, { drop, level, now });
        if (result.next.state !== previous.state
          || result.next.lastFiredAt !== previous.lastFiredAt) {
          saveCrashState(
            { tokenId, timeframe: w.timeframe, basis: w.basis, level }, result.next,
          );
        }
        if (result.fire) crashFires.push({
          tokenId, timeframe: w.timeframe, basis: w.basis,
          // multiple 是现价/基准价（<1），与 PendingFire 的"实际倍数"口径一致
          level, multiple: w.multiple, at: now,
        });
      }
    }

    const recentCrash = recentCrashAlert(tokenId, now, priceRegime);
    const crossedCrash = pickCrashWinner(crashFires);
    let crashWinner: PendingFire | null = null;
    let crashKind: 'crash' | 'crash-advance' = 'crash';
    if (crossedCrash && !suppressedByRecentCrash(recentCrash, now, crossedCrash.level)) {
      crashWinner = crossedCrash;
    } else if (shouldFireOnCrashAdvance(recentCrash, now, price)) {
      const best = pickBestDropWindow(drops, now);
      if (best) {
        crashWinner = { ...best, level: recentCrash!.level };
        crashKind = 'crash-advance';
      }
    }

    const ath = evaluateAth(tokenId, price, now, highsBefore);
    const telegrams: PumpTelegramAlert[] = [];
    let notified = 0;
    let crashAlerts = 0;
    let belowCostAlerts = 0;

    if (winner || ath) {
      let delivered;
      if (!winner && ath) {
        delivered = fanout(
          tokenId, holders, price, ath.winner, ath.kind, ath.basePrice, now,
          ath.baseTs, ath.windowKey, quote.marketCapUsd, quote.fetchedAt ?? now,
          priceSource, priceRegime,
        );
      } else {
        const base = windows.find((window) =>
          window.timeframe === winner!.timeframe && window.basis === winner!.basis)?.base ?? null;
        delivered = fanout(
          tokenId, holders, price, winner!, ath ? 'pump-ath' : kind, base, now,
          ath?.baseTs ?? null, ath?.windowKey ?? null, quote.marketCapUsd,
          quote.fetchedAt ?? now, priceSource, priceRegime,
        );
      }
      notified += delivered.notified;
      if (delivered.telegram) telegrams.push(delivered.telegram);
    }

    if (crashWinner) {
      const base = drops.find((d) =>
        d.timeframe === crashWinner!.timeframe && d.basis === crashWinner!.basis)?.base ?? null;
      const delivered = fanout(
        tokenId, holders, price, crashWinner, crashKind, base, now,
        null, null, quote.marketCapUsd, quote.fetchedAt ?? now, priceSource, priceRegime,
      );
      notified += delivered.notified;
      crashAlerts = delivered.notified;
      if (delivered.telegram) telegrams.push(delivered.telegram);
    }

    const belowCost = evaluateBelowCost(
      tokenId, holders, price, now, quote.marketCapUsd, quote.fetchedAt ?? now,
      priceSource, priceRegime,
    );
    if (belowCost) {
      notified += belowCost.notified;
      belowCostAlerts = belowCost.notified;
      if (belowCost.telegram) telegrams.push(belowCost.telegram);
    }

    if (notified === 0 && telegrams.length === 0) return null;
    return { notified, crashAlerts, belowCostAlerts, telegrams };
  });

  const persisted = persist();
  if (persisted && persisted.notified > 0) {
    log.info(`${tokenId} XXYY 报警已落库，通知 ${persisted.notified} 人`);
  }
  return {
    evaluated: true,
    crashAlerts: persisted?.crashAlerts ?? 0,
    belowCostAlerts: persisted?.belowCostAlerts ?? 0,
    telegrams: persisted?.telegrams ?? [],
  };
}

/**
 * 一次写事务最多处理这么多币。
 *
 * 把整轮约 380 个币包成一个事务虽然省 fsync，却会连续占住 SQLite 唯一写锁
 * 约 10 秒；主 worker、钱包扫描和网页写入只能排队，最终一起报 database is locked。
 * 小批事务仍保留批量收益，同时在批次间释放锁给其它进程。
 */
export const XXYY_EVAL_TRANSACTION_BATCH_SIZE = 25;

function isSqliteBusy(error: unknown): boolean {
  const message = safeErrorMessage(error).toLowerCase();
  return message.includes('database is locked') || message.includes('database is busy');
}

async function yieldToOtherWriters(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function isTechnicalFailure(kind: string): boolean {
  return kind !== 'empty_response' && kind !== 'partial_response';
}

interface CoverageBaseline {
  baseline_requested: number;
  baseline_covered: number;
}

/** 返回本轮从响应中消失、但此前成功报过价的 token 数。 */
function recordTokenCoverage(
  chain: string, addresses: string[], quotes: Map<string, XxyyQuote>, now: number,
): number {
  const db = getRawDb();
  return db.transaction(() => {
    let lost = 0;
    const read = db.prepare(
      `SELECT last_ok_at FROM wallet_xxyy_token_health WHERE token_id = ?`,
    );
    const ok = db.prepare(
      `INSERT INTO wallet_xxyy_token_health (token_id, last_ok_at, last_missing_at)
       VALUES (?, ?, NULL)
       ON CONFLICT(token_id) DO UPDATE SET
         last_ok_at=excluded.last_ok_at, last_missing_at=NULL
       WHERE wallet_xxyy_token_health.last_missing_at IS NOT NULL
          OR excluded.last_ok_at - wallet_xxyy_token_health.last_ok_at >= 300`,
    );
    const missing = db.prepare(
      `UPDATE wallet_xxyy_token_health SET last_missing_at = ?
        WHERE token_id = ? AND last_missing_at IS NULL`,
    );
    for (const address of addresses) {
      const mint = normalizeMint(chain, address);
      const tokenId = `${chain}:${mint}`;
      if (quotes.has(mint)) ok.run(tokenId, now);
      else if (read.get(tokenId)) {
        lost++;
        missing.run(now, tokenId);
      }
    }
    return lost;
  })();
}

/**
 * HTTP 200 不是健康证明：覆盖率跌到历史健康水位的一半以下，也算静默故障。
 * 只在本轮没有技术失败时抬高水位，失败数据永远不能训练成“新正常”。
 */
function coverageDropped(
  chain: string, requested: number, covered: number, now: number, technicalFailures: number,
): boolean {
  const db = getRawDb();
  const baseline = db.prepare(
    `SELECT baseline_requested, baseline_covered
       FROM wallet_xxyy_source_baselines WHERE chain = ?`,
  ).get(chain) as CoverageBaseline | undefined;
  // 首轮也不能把 1/100 训练成“健康基线”；有历史后再与历史高水位比较。
  const droppedFromAbsolute = requested >= 5 && covered * 2 < requested;
  const droppedFromBaseline = !!baseline && baseline.baseline_covered >= 5 && requested > 0
    && covered * baseline.baseline_requested * 2
      < baseline.baseline_covered * requested;
  const dropped = droppedFromAbsolute || droppedFromBaseline;

  const shouldRaise = !dropped && technicalFailures === 0 && covered > 0 && (
    !baseline || covered * baseline.baseline_requested
      > baseline.baseline_covered * requested
  );
  const nextRequested = shouldRaise ? requested : (baseline?.baseline_requested ?? requested);
  const nextCovered = shouldRaise ? covered : (baseline?.baseline_covered ?? covered);
  db.prepare(
    `INSERT INTO wallet_xxyy_source_baselines
       (chain, baseline_requested, baseline_covered, last_requested, last_covered, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(chain) DO UPDATE SET
       baseline_requested = excluded.baseline_requested,
       baseline_covered = excluded.baseline_covered,
       last_requested = excluded.last_requested,
       last_covered = excluded.last_covered,
       updated_at = excluded.updated_at`,
  ).run(chain, nextRequested, nextCovered, requested, covered, now);
  return dropped;
}

/**
 * 一轮只向 XXYY 请求当前已经监控的去重 token；各链并发提交，成功链无需
 * 等失败链。XXYY 缺失时不拿 DS 价补位，避免主源落后问题原样回来。
 */
export async function runXxyyAlertTick(
  now: number, deps: XxyyAlertDeps = realXxyyAlertDeps,
): Promise<XxyyAlertTickResult> {
  const tokenIds = wr.monitoredTokenIds();
  const runId = now;
  beginXxyyAlertRun(runId, now, tokenIds.length);
  const byChain = new Map<string, string[]>();
  for (const tokenId of tokenIds) {
    const split = tokenId.indexOf(':');
    if (split < 1) continue;
    const chain = tokenId.slice(0, split);
    const address = tokenId.slice(split + 1);
    (byChain.get(chain) ?? byChain.set(chain, []).get(chain)!).push(address);
  }

  const result: XxyyAlertTickResult = {
    requested: tokenIds.length, covered: 0, evaluated: 0,
    pendingConfirmation: 0, failures: 0, evalErrors: 0,
    crashAlerts: 0, belowCostAlerts: 0, fallbackCovered: 0, fallbackUsed: false,
    priceless: 0,
  };
  const quotesToEvaluate: Array<{ tokenId: string; quote: XxyyQuote; fallback: boolean }> = [];
  let fatal: unknown = null;
  try {
    /**
     * DexScreener 兜底：XXYY 某链异常（或不支持）时，用 DS 价补齐本轮缺失的币。
     * 只补 XXYY 没给的币 —— XXYY 给了的仍用 XXYY 价，不降级替换。
     * 兜底补到的币也在 wallet_xxyy_token_health 里记为有价，
     * 这样 /api/health 的无价计数才是"两个源都没有价"，而不是"XXYY 没有价"。
     */
    async function fetchDsFallback(
      chain: string, addresses: string[], xxyyCovered: ReadonlySet<string>,
    ): Promise<void> {
      const fetchDs = deps.fetchDsQuotesDetailed;
      if (!fetchDs) return;
      let ds: Awaited<ReturnType<typeof fetchBatchQuotesDetailed>>;
      try {
        ds = await fetchDs(chain, addresses);
      } catch (err) {
        log.warn(`${chain} DexScreener 兜底取价失败: ${safeErrorMessage(err)}`);
        return;
      }
      const db = getRawDb();
      const markPriced = db.prepare(
        `INSERT INTO wallet_xxyy_token_health (token_id, last_ok_at, last_missing_at)
         VALUES (?, ?, NULL)
         ON CONFLICT(token_id) DO UPDATE SET
           last_ok_at = excluded.last_ok_at, last_missing_at = NULL`,
      );
      let filled = 0;
      for (const [address, q] of ds.quotes) {
        const tokenId = `${chain}:${normalizeMint(chain, address)}`;
        if (xxyyCovered.has(tokenId)) continue;
        quotesToEvaluate.push({
          tokenId,
          quote: {
            priceUsd: q.priceUsd, marketCapUsd: q.marketCapUsd,
            pairAddress: null, chain, mint: address, fetchedAt: q.fetchedAt,
          },
          fallback: true,
        });
        markPriced.run(tokenId, deps.clock?.() ?? now);
        filled++;
      }
      if (filled > 0) {
        result.fallbackCovered += filled;
        result.fallbackUsed = true;
        log.info(`${chain} XXYY 异常，DexScreener 兜底补了 ${filled} 个币`);
      }
    }

    await Promise.all([...byChain].map(async ([chain, addresses]) => {
    if (!supportsChain(chain)) {
      result.failures++;
      recordVerdict(
        `xxyy-alerts:${chain}`, { ok: false, reason: 'XXYY 不支持该链' }, now,
        `请求 ${addresses.length}，有效 0`,
      );
      // XXYY 不支持的链也走 DexScreener 兜底，否则这些币在快轮次里永远无价。
      await fetchDsFallback(chain, addresses, new Set());
      return;
    }

    let response: XxyyPricesDetailedResult;
    try {
      response = await deps.fetchPricesDetailed(chain, addresses);
    } catch (error) {
      const reason = safeErrorMessage(error);
      response = {
        quotes: new Map(), failures: [{ addresses, kind: 'network', reason }],
      };
    }
    result.covered += response.quotes.size;
    const lostPreviouslyCovered = recordTokenCoverage(
      chain, addresses, response.quotes, deps.clock?.() ?? now,
    );
    const technical = response.failures.filter((failure) => isTechnicalFailure(failure.kind));
    const dropped = coverageDropped(
      chain, addresses.length, response.quotes.size, deps.clock?.() ?? now, technical.length,
    );
    const sourceFailed = technical.length > 0
      || (addresses.length > 0 && response.quotes.size === 0) || dropped
      || lostPreviouslyCovered > 0;
    if (sourceFailed) result.failures += Math.max(1, technical.length);
    recordVerdict(
      `xxyy-alerts:${chain}`,
      sourceFailed
        ? { ok: false, reason: technical[0]?.reason
          ?? (response.quotes.size === 0
            ? 'HTTP 200 但整链无有效报价'
            : lostPreviouslyCovered > 0
              ? `${lostPreviouslyCovered} 个此前有价的币从响应中消失`
              : 'HTTP 200 但有效报价覆盖率突然掉崖') }
        : { ok: true, reason: null },
      deps.clock?.() ?? now,
      `请求 ${addresses.length}，有效 ${response.quotes.size}，技术失败批次 ${technical.length}，旧覆盖缺失 ${lostPreviouslyCovered}`,
    );

    for (const [mint, quote] of response.quotes) {
      const tokenId = `${chain}:${normalizeMint(chain, mint)}`;
      quotesToEvaluate.push({ tokenId, quote, fallback: false });
    }
    if (sourceFailed) {
      await fetchDsFallback(
        chain, addresses,
        new Set([...response.quotes.keys()]
          .map((mint) => `${chain}:${normalizeMint(chain, mint)}`)),
      );
    }
    }));

    // 所有 HTTP 必须先彻底结束，再开始同步 SQLite。否则等待写锁会堵住 Node
    // 事件循环，让已经发出的下一条链请求在响应到达后仍被本地超时器杀掉。
    //
    // 但也不能把整轮都包进一个事务：线上约 380 个币会连续占住唯一写锁
    // 约 10 秒。分成小批后，每批结束都会提交并释放锁；遇到 SQLITE_BUSY
    // 时整批回滚重试，不能像旧逻辑那样把后面几百个币逐个吞成失败。

    // 无价币占比掉崖：XXYY 与 DexScreener 兜底都没给价的币超过 30% 时，
    // 只发一条 Telegram（6 小时冷却），同时把计数记进本轮结果。
    const priced = new Set(quotesToEvaluate.map((q) => q.tokenId));
    result.priceless = Math.max(0, result.requested - priced.size);
    const cliffText = maybeAlertCoverageCliff(
      result.priceless, result.requested, deps.clock?.() ?? now,
    );
    if (cliffText) void notifyPlain(cliffText);

    for (let offset = 0; offset < quotesToEvaluate.length;
      offset += XXYY_EVAL_TRANSACTION_BATCH_SIZE) {
      const batch = quotesToEvaluate.slice(offset, offset + XXYY_EVAL_TRANSACTION_BATCH_SIZE);
      let retries = 0;
      while (true) {
        let evaluatedInBatch = 0;
        let pendingInBatch = 0;
        let errorsInBatch = 0;
        let crashInBatch = 0;
        let belowCostInBatch = 0;
        let telegramsInBatch: PumpTelegramAlert[] = [];
        const evaluateBatch = getRawDb().transaction(() => {
          for (const { tokenId, quote, fallback } of batch) {
            try {
              const evaluated = evaluateQuote(tokenId, quote, deps.clock?.() ?? now, fallback
                ? {
                  priceSource: 'dexscreener',
                  priceRegime: DEXSCREENER_FALLBACK_PRICE_REGIME,
                  writeCandle: false,
                }
                : undefined);
              if (evaluated.evaluated) {
                evaluatedInBatch++;
                crashInBatch += evaluated.crashAlerts;
                belowCostInBatch += evaluated.belowCostAlerts;
                telegramsInBatch.push(...evaluated.telegrams);
              } else {
                const pending = getRawDb().prepare(
                  `SELECT 1 AS yes FROM wallet_xxyy_pending_quotes WHERE token_id = ?`,
                ).get(tokenId);
                if (pending) pendingInBatch++;
              }
            } catch (error) {
              // 写锁失败时继续循环只会把整批都记成失败；抛出让事务回滚，
              // 等其它 writer 提交后原样重试，保证不会漏过状态穿越。
              if (isSqliteBusy(error)) throw error;
              errorsInBatch++;
              log.warn(`${tokenId} XXYY 判定失败，本轮其他币继续: ${safeErrorMessage(error)}`);
            }
          }
        });
        try {
          evaluateBatch();
          result.evaluated += evaluatedInBatch;
          result.pendingConfirmation += pendingInBatch;
          result.evalErrors += errorsInBatch;
          result.crashAlerts += crashInBatch;
          result.belowCostAlerts += belowCostInBatch;
          // 批次事务已提交，现在才推 Telegram。回滚重试的批次会重算载荷，
          // 本轮的旧载荷直接丢弃 —— 不会在回滚后发出幽灵报警，也不会重复发。
          for (const telegram of telegramsInBatch) void deliverPumpAlert(telegram);
          break;
        } catch (error) {
          if (!isSqliteBusy(error) || retries >= 2) throw error;
          retries++;
          log.warn(`XXYY 判定批次等待 SQLite 写锁，第 ${retries} 次重试`);
          await new Promise((resolve) => setTimeout(resolve, 250 * retries));
        }
      }
      if (offset + batch.length < quotesToEvaluate.length) await yieldToOtherWriters();
    }

    if (now % 3600 < XXYY_ALERT_INTERVAL_SECONDS) {
      try { pruneXxyyCandles(now); }
      catch (error) { log.warn(`清理 XXYY 细粒度历史失败: ${safeErrorMessage(error)}`); }
    }
    log.debug(
      `XXYY 快轮次：请求 ${result.requested}，有效 ${result.covered}，`
      + `判定 ${result.evaluated}，待确认 ${result.pendingConfirmation}，`
      + `源失败 ${result.failures}，判定失败 ${result.evalErrors}`
      + `，暴跌 ${result.crashAlerts}，跌破成本 ${result.belowCostAlerts}`
      + (result.fallbackUsed ? `，DexScreener 兜底 ${result.fallbackCovered}` : '')
      + (result.priceless > 0 ? `，无价 ${result.priceless}` : ''),
    );
    return result;
  } catch (error) {
    fatal = error;
    throw error;
  } finally {
    const completedAt = deps.clock?.() ?? now;
    completeXxyyAlertRun({
      runId, now: completedAt, requested: result.requested, covered: result.covered,
      failedBatches: result.failures, evalErrors: result.evalErrors,
      errorKind: fatal ? 'tick-failure'
        : result.failures > 0 ? 'source-failure'
          : result.evalErrors > 0 ? 'eval-failure' : null,
      errorMessage: fatal ? safeErrorMessage(fatal) : null,
    });
  }
}

/** worker 启动时调用一次，把已经影子观察过的 XXYY 价接成同源起步历史。 */
export function bootstrapXxyyAlertHistory(): { attempted: number; accepted: number } {
  return bootstrapXxyyCandlesFromShadow();
}
