/**
 * 暴涨分档状态机。与 stateMachine.ts（回撤）是镜像关系但方向相反，
 * 且没有 confirm_ticks —— 暴涨要的是快，慢两拍就没意义了。
 *
 * 状态是**全局的**，键为 (token_id, timeframe, basis, level)，不按用户分。
 * 价格变动是全局事实，只有"通知谁"是每人不同的。
 * 这顺带解决了一个边界情况：B 用户新加的钱包持有一个已经是 FIRED 的币，
 * 状态机不会重复触发，B 自然收不到追溯报警。
 */
import { Decimal } from '../lib/decimal.ts';
import { WINDOW_SECONDS, type PumpTimeframe, type PumpBasis } from './pumpWindows.ts';

export const LEVELS = [2, 3, 5, 10] as const;

/**
 * 没有升档、但比上次报警价又涨了这个比例，也补一条。
 *
 * 加它是因为档位间距是**乘性**的：2→3 要 +50%，3→5 要 +67%，5→10 要 +100%。
 * 固定档位在高倍区反而更迟钝，而那恰恰是涨得最猛的一段。2026-09-05 的
 * 哈夫币就卡在这里：03:21 报 2 倍，随后一路到 4.41 倍 —— 比报警时的价格
 * 又高了 110% —— 中间一条提示都没有，直到 03:36 穿 5 倍才响第二条。
 *
 * 这条规则让灵敏度在哪一段都一样：只要比"上次告诉你的价"再涨一半就说一声。
 */
export const ADVANCE_RATIO = 1.5;

/**
 * 回落到档位的这个比例以下才重新武装。
 * 没有滞回的话，一个在 2.0 附近震荡的币每次穿越都会报一次。
 */
export const REARM_RATIO = 0.8;

/** 同一个币在这个时长内，**同档或更低**的只发一条报警。更高的档位不受限，见 suppressedByRecent */
export const DEDUP_WINDOW_SECONDS = 1800;

export interface PumpSnapshot {
  state: 'ARMED' | 'FIRED';
  lastFiredAt: number | null;
}

export function initialPumpState(): PumpSnapshot {
  return { state: 'ARMED', lastFiredAt: null };
}

/**
 * 冷启动：一个币首次进入监控时调用。
 * 此刻已经达标的档位直接置 FIRED —— 不为"它进来之前就涨过"这件事补报。
 *
 * lastFiredAt 保持 null：它从没真的发出过报警，历史记录不该声称发过。
 */
export function seedPumpState(multiple: Decimal, level: number): PumpSnapshot {
  if (multiple.gte(level)) return { state: 'FIRED', lastFiredAt: null };
  return initialPumpState();
}

export interface PumpEvalParams {
  multiple: Decimal;
  level: number;
  now: number;
}

export function evaluatePump(
  prev: PumpSnapshot, { multiple, level, now }: PumpEvalParams,
): { fire: boolean; next: PumpSnapshot } {
  if (prev.state === 'FIRED') {
    // 严格小于才重新武装：正好等于 80% 仍算在滞回区内
    if (multiple.lt(new Decimal(level).mul(REARM_RATIO))) {
      return { fire: false, next: { state: 'ARMED', lastFiredAt: prev.lastFiredAt } };
    }
    return { fire: false, next: prev };
  }
  if (multiple.gte(level)) {
    return { fire: true, next: { state: 'FIRED', lastFiredAt: now } };
  }
  return { fire: false, next: prev };
}

export interface PendingFire {
  tokenId: string;
  timeframe: PumpTimeframe;
  basis: PumpBasis;
  level: number;
  multiple: Decimal;
  at: number;
}

/**
 * 同一个币的一波行情会让多个窗口、多个档位同时达标。只发一条，排序是：
 *   1. 倍数最高
 *   2. 倍数相同时**档位最高**
 *   3. 再相同时窗口最短（5 分钟涨 2 倍比 24 小时涨 2 倍更值得说）
 *
 * 第 2 条是补上的：同一个窗口的 2/5/10 三档算出来的 multiple 完全一样
 * （倍数是窗口的属性，不是档位的），所以原先只比倍数时三档并列，
 * 由第 3 条随便挑一个 —— 一个直接冲到 11 倍的币会被标成「2x 档」。
 * 标签本身误导，而且去重是按档位判的，记成 2 档会让随后真正的 5 档
 * 又响一次，等于为同一波行情吵两遍。
 *
 * 注意：没被选中的那些，状态机照样要置 FIRED，只是不产生通知。
 * 不置的话，去重窗口一过就会全部重放。
 */
export function pickWinner(fires: PendingFire[]): PendingFire | null {
  if (fires.length === 0) return null;
  return fires.reduce((best, f) => {
    const c = f.multiple.comparedTo(best.multiple);
    if (c !== 0) return c > 0 ? f : best;
    if (f.level !== best.level) return f.level > best.level ? f : best;
    return WINDOW_SECONDS[f.timeframe] < WINDOW_SECONDS[best.timeframe] ? f : best;
  });
}

export interface RecentAlert {
  /** 窗口内最后一条报警的时刻 */
  at: number;
  /** 窗口内报过的**最高档位**。判压制看的是它，不是时间 */
  level: number;
  /**
   * 窗口内报过的**最高价格**。补报是跟它比的 ——
   * 用最后一条的价格会让行情回落时反复触发（跌下去再涨回来又算"又涨 50%"），
   * 用最高价才是"比我告诉过你的最好情况还要好"。
   */
  maxPrice: Decimal;
}

/**
 * 该不该压制这一条。
 *
 * **档位必须参与判断。** 早先的版本只问"最近 30 分钟报过没"，结果 2026-09-04
 * 的 PICKLES 是这样丢的：04:34 报了 2 倍档，之后 04:48 穿 5 倍、05:03 穿 10 倍，
 * 两条都落在压制窗口里，一条都没发。更糟的是状态机不管有没有发出去都把档位
 * 置成 FIRED（不置的话窗口一过会全部重放），于是这两档被**永久消耗** ——
 * 不是延迟，是再也不会报了。
 *
 * 去重窗口的本意是"别拿同一件事反复烦我"，而 2 倍 → 5 倍 → 10 倍是三件不同的
 * 事，一件比一件重要。所以：**比窗口内报过的最高档更高，就立刻放行**；
 * 同档或更低的才压制（那才是重复）。
 */
export function suppressedByRecent(
  recent: RecentAlert | null, now: number, level: number,
): boolean {
  if (recent === null) return false;
  if (now - recent.at >= DEDUP_WINDOW_SECONDS) return false;
  return level <= recent.level;
}

/**
 * 没升档时，够不够格补一条。
 *
 * **必须是独立判断，不能只做成"放松压制"。** 压制那道门开在"有档位穿越"
 * 之后：所有档都已 FIRED 时根本产生不出 pendingFire，走都走不到那里。
 * 哈夫币那波能靠别的窗口各自穿档蹭出机会纯属侥幸 —— 窗口基准不同，
 * 碰巧错开了。不能指望这个。
 */
export function shouldFireOnAdvance(
  recent: RecentAlert | null, now: number, price: Decimal,
): boolean {
  if (recent === null) return false;
  if (now - recent.at >= DEDUP_WINDOW_SECONDS) return false;
  if (recent.maxPrice.lte(0)) return false;
  return price.gte(recent.maxPrice.mul(ADVANCE_RATIO));
}

/* ---------------- 暴跌（crash）：暴涨状态机的镜像 ---------------- */

/**
 * 暴跌档位：窗口内相对基准价的跌幅（0.2 = 跌 20%）。
 *
 * 与 LEVELS 并列的配置点 —— 改档位只改这里，不动引擎。
 * 5 分钟跌 50% 必须报警：-50% 是 CRASH_DROPS 的最高档，任一窗口触及即报。
 * 窗口与暴涨共用 TIMEFRAMES（5m/1h/6h/24h）与两个基准（low/open），
 * 见 pumpWindows.computeDrops。
 */
export const CRASH_DROPS: readonly number[] = [0.2, 0.3, 0.5];

/** 暴跌去重窗口与暴涨相同：同一个币 30 分钟内同档或更浅只发一条。 */
export const CRASH_DEDUP_WINDOW_SECONDS = DEDUP_WINDOW_SECONDS;

/**
 * 跌破成本报警阈值：持仓现值低于成本价这个比例就报。默认 -20%。
 * 成本（holdings.cost_usd）是手动录入/导入的总买入成本，见 walletRepo.setHoldingCost。
 */
export const BELOW_COST_DROP_THRESHOLD = 0.2;

/**
 * 暴跌补报系数，与暴涨的 ADVANCE_RATIO 镜像：相对窗口内已报过的最低价，
 * 再跌到它的 1/1.5（≈ 再跌 33%）才补一条。
 */
export const CRASH_ADVANCE_RATIO = ADVANCE_RATIO;

/** 冷启动与暴涨同规则：进来之前已经跌过的部分不补报，档位置 FIRED。 */
export function seedCrashState(dropNow: Decimal, drop: number): PumpSnapshot {
  if (dropNow.gte(drop)) return { state: 'FIRED', lastFiredAt: null };
  return initialPumpState();
}

export interface CrashEvalParams {
  drop: Decimal;
  /** 档位就是跌幅本身，如 0.2 / 0.3 / 0.5 */
  level: number;
  now: number;
}

export function evaluateCrash(
  prev: PumpSnapshot, { drop, level, now }: CrashEvalParams,
): { fire: boolean; next: PumpSnapshot } {
  if (prev.state === 'FIRED') {
    // 跌幅收窄到档位的 80% 以下才重新武装（与暴涨的 REARM_RATIO 镜像）：
    // -50% 档要在价格回到 -40% 以上才重新武装。严格小于，正好等于仍算滞回区内。
    if (drop.lt(new Decimal(level).mul(REARM_RATIO))) {
      return { fire: false, next: { state: 'ARMED', lastFiredAt: prev.lastFiredAt } };
    }
    return { fire: false, next: prev };
  }
  if (drop.gte(level)) {
    return { fire: true, next: { state: 'FIRED', lastFiredAt: now } };
  }
  return { fire: false, next: prev };
}

/**
 * 暴跌择优，与 pickWinner 镜像，只是排序方向反过来：
 *   1. 跌幅最深（PendingFire.multiple 是现价/基准价，越小跌得越深）
 *   2. 跌幅相同时**档位最高**（-50% 档比 -20% 档更值得说）
 *   3. 再相同时窗口最短（5 分钟跌 30% 比 24 小时跌 30% 更值得说）
 */
export function pickCrashWinner(fires: PendingFire[]): PendingFire | null {
  if (fires.length === 0) return null;
  return fires.reduce((best, f) => {
    const c = f.multiple.comparedTo(best.multiple);
    if (c !== 0) return c < 0 ? f : best;
    if (f.level !== best.level) return f.level > best.level ? f : best;
    return WINDOW_SECONDS[f.timeframe] < WINDOW_SECONDS[best.timeframe] ? f : best;
  });
}

export interface RecentCrashAlert {
  /** 窗口内最后一条暴跌报警的时刻 */
  at: number;
  /** 窗口内报过的**最深档位**（跌幅）。判压制看的是它，不是时间 */
  level: number;
  /**
   * 窗口内报过的**最低价格**。补报是跟它比的 ——
   * 用最后一条的价格会让行情反弹时反复触发（涨回去再跌回来又算"又跌 33%"），
   * 用最低价才是"比我告诉过你的最坏情况还要坏"。
   */
  minPrice: Decimal;
}

/** 与 suppressedByRecent 镜像：比窗口内报过的最深档更深，才放行。 */
export function suppressedByRecentCrash(
  recent: RecentCrashAlert | null, now: number, level: number,
): boolean {
  if (recent === null) return false;
  if (now - recent.at >= CRASH_DEDUP_WINDOW_SECONDS) return false;
  return level <= recent.level;
}

/** 与 shouldFireOnAdvance 镜像：相对已报过的最低价又跌 1/1.5 才补一条。 */
export function shouldFireOnCrashAdvance(
  recent: RecentCrashAlert | null, now: number, price: Decimal,
): boolean {
  if (recent === null) return false;
  if (now - recent.at >= CRASH_DEDUP_WINDOW_SECONDS) return false;
  if (recent.minPrice.lte(0)) return false;
  return price.lte(recent.minPrice.div(CRASH_ADVANCE_RATIO));
}

/**
 * 沉睡的币醒来时按哪个暴跌档位报，与 wakeUp.wakeUpLevel 镜像：
 * 报已达到的最深档，低于它的档位一并视为已触发，不再补报。
 */
export function wakeUpCrashDrop(dropNow: Decimal, drops: readonly number[]): number | null {
  let best: number | null = null;
  for (const d of drops) if (dropNow.gte(d)) best = d;
  return best;
}
