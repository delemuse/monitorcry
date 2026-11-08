/**
 * 通知层 —— 规格 §8。Phase 1：Telegram 单频道。
 *
 * 投递结果必须写回 alerts.delivered（§8.3）。
 * 失败重试 3 次指数退避，仍失败则记录失败原因供 UI 顶部横幅展示 ——
 * 投递失败静默丢弃是最危险的失效模式。
 */
import { httpGet, sleep } from '../lib/http.ts';
import { getSecrets } from '../lib/config.ts';
import { makeLogger } from '../lib/log.ts';
import { safeErrorMessage } from '../lib/mask.ts';
import { formatPrice, Decimal } from '../lib/decimal.ts';
import { humanAgo, fmtUtc } from '../lib/time.ts';
import * as repo from '../db/repo.ts';
import { lookupSymbol } from '../db/alertEnrich.ts';
import type { AlertKind } from '../db/walletRepo.ts';
import type { FiredAlert } from './engine.ts';

const log = makeLogger('notifier');

export interface DeliveryResult {
  channel: string;
  ok: boolean;
  at: number;
  error?: string;
}

function buildMessage(a: FiredAlert): string {
  const q = a.quote;
  const sym = a.token.symbol ?? q.symbol ?? a.token.address.slice(0, 8);
  const lines: string[] = [];

  lines.push(`${sym} 回撤 -${a.drawdownUsd.toFixed(1)}%  (${a.token.chain})`);   // 触发时回撤必然 >= 阈值，为正
  lines.push('');
  lines.push(`价格   $${formatPrice(a.priceUsd, 6)}  ←  ATH $${formatPrice(a.athUsd, 6)}`);
  lines.push(`USD 回撤      -${a.drawdownUsd.toFixed(1)}%`);
  if (a.drawdownNative) {
    // 另一计价下现价可能高于其 ATH 基准，此时回撤为负，应显示 +X%
    const n = a.drawdownNative.toNumber();
    lines.push(`原生币计价回撤 ${n >= 0 ? '-' : '+'}${Math.abs(n).toFixed(1)}%`);
  }
  if (a.athTs) lines.push(`高点时间   ${humanAgo(a.athTs)} (${fmtUtc(a.athTs)})  [${a.athMode}]`);
  lines.push('');

  const liqNow = Math.round(q.liquidityTotal).toLocaleString();
  if (a.athLiquidity && a.athLiquidity > 0) {
    const pct = ((q.liquidityTotal / a.athLiquidity) * 100).toFixed(0);
    lines.push(`流动性   $${liqNow}  (高点时 $${Math.round(a.athLiquidity).toLocaleString()}, 保留 ${pct}%)`);
  } else {
    lines.push(`流动性   $${liqNow}`);
  }
  lines.push(`1h 成交   ${q.txns.h1.buys + q.txns.h1.sells} 笔 (买 ${q.txns.h1.buys} / 卖 ${q.txns.h1.sells})`);
  lines.push(`24h 量   $${Math.round(q.volume.h24).toLocaleString()}`);
  // 市值优先用流通市值；数据源没给就退回 FDV，并标注清楚是哪个
  const mcNow = q.marketCapUsd;
  if (mcNow) {
    lines.push(`市值     $${Math.round(mcNow).toLocaleString()}`);
  } else if (q.fdvUsd) {
    lines.push(`FDV      $${Math.round(q.fdvUsd).toLocaleString()}  (无流通市值数据)`);
  }

  /*
   * 市值回撤。
   *
   * 供应量不变时，市值回撤在数学上等于价格回撤（市值 = 价格 × 供应量），
   * 单列出来没有信息量。它的价值恰恰在供应量变过的时候 —— 增发、销毁、解锁。
   *
   * 因此：ATH 时刻的市值已知才算；未知时**不拿价格反推**。
   * 反推等于假设供应量不变，那算出来的就是价格回撤换个标签，是在糊弄。
   */
  if (mcNow && a.athMarketCap && a.athMarketCap > 0) {
    const mcDd = (1 - mcNow / a.athMarketCap) * 100;
    lines.push(`市值回撤   ${mcDd >= 0 ? '-' : '+'}${Math.abs(mcDd).toFixed(1)}%  (高点时 $${Math.round(a.athMarketCap).toLocaleString()})`);

    // 两者背离说明供应量变过，这本身值得留意
    const gap = Math.abs(mcDd - a.drawdownUsd.toNumber());
    if (gap >= 3) {
      lines.push(`  与价格回撤差 ${gap.toFixed(1)} 个点 —— 供应量有变动(增发/销毁)`);
    }
  } else if (mcNow) {
    lines.push(`市值回撤   未知 (高点来自历史回填，当时市值无记录)`);
  }

  const ratio = q.liquidityTotal > 0 ? q.liquidityPrimary / q.liquidityTotal : 1;
  if (ratio < 0.5) {
    lines.push(`主池仅占总流动性 ${(ratio * 100).toFixed(0)}%，价格代表性下降`);
  }
  if (!q.crossValidated) {
    lines.push(`该代币池数 < 3，价格无交叉验证`);
  }
  const outliers = q.allPools.filter((p) => p.isOutlier).length;
  if (outliers > 0) {
    lines.push(`已剔除 ${outliers} 个价格离群池`);
  }

  if (a.token.note) {
    lines.push('');
    lines.push(`备注: ${a.token.note}`);
  }
  if (a.token.createdBy) {
    lines.push(`由 ${a.token.createdBy} 标记`);
  }
  // 合约地址单独一行，方便直接复制去别处查
  lines.push('');
  lines.push(`合约  ${a.token.address}`);
  return lines.join('\n');
}

async function sendTelegram(text: string): Promise<void> {
  const { telegramBotToken, telegramChatId } = getSecrets();
  if (!telegramBotToken || !telegramChatId) {
    throw new Error('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID 未配置');
  }
  const url =
    `https://api.telegram.org/bot${telegramBotToken}/sendMessage` +
    `?chat_id=${encodeURIComponent(telegramChatId)}` +
    `&disable_web_page_preview=true` +
    `&text=${encodeURIComponent(text)}`;

  const res = await httpGet(url, 20_000);
  if (res.status !== 200) {
    // res.body 可能含 token，scrubSecrets 在 log/safeErrorMessage 里兜底
    throw new Error(`Telegram HTTP ${res.status}: ${res.body.slice(0, 200)}`);
  }
  const parsed = JSON.parse(res.body) as { ok?: boolean; description?: string };
  if (!parsed.ok) throw new Error(`Telegram 拒绝: ${parsed.description ?? '未知原因'}`);
}

/** 投递一条报警，结果写回 alerts.delivered */
export async function deliver(a: FiredAlert): Promise<DeliveryResult[]> {
  const text = buildMessage(a);
  const results: DeliveryResult[] = [];

  const sent = await sendTelegramWithRetry(text);
  results.push({
    channel: 'telegram',
    ok: sent.ok,
    at: Math.floor(Date.now() / 1000),
    ...(sent.ok ? {} : { error: sent.error }),
  });

  repo.updateAlertDelivery(a.id, JSON.stringify(results));
  if (!sent.ok) {
    log.error(`报警 ${a.id} 全部投递失败，UI 需显示横幅告警`, { error: sent.error });
  } else {
    log.info(`报警 ${a.id} 已投递 Telegram`);
  }
  return results;
}

/** Telegram 投递带 3 次指数退避重试（回撤报警与 pump/ATH/暴跌报警共用）。 */
async function sendTelegramWithRetry(text: string): Promise<{ ok: boolean; error?: string }> {
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await sendTelegram(text);
      return { ok: true };
    } catch (err) {
      lastErr = safeErrorMessage(err);
      log.warn(`Telegram 投递失败 (第 ${attempt}/3 次): ${lastErr}`);
      if (attempt < 3) await sleep(1000 * 2 ** (attempt - 1));
    }
  }
  return { ok: false, error: lastErr };
}

/* ---------------- pump / ATH / 暴跌 / 跌破成本报警的 Telegram ---------------- */

/**
 * 一条 pump/ATH/暴跌/跌破成本报警的 Telegram 载荷。
 *
 * 注意 Telegram 只有一个频道（TELEGRAM_CHAT_ID），所以这里是**按币按事件**
 * 一条，不是按持有者一人一条 —— fanout 写了几行 pump_alerts，
 * 这里也只发一条。去重/冷却由引擎的状态机与 30 分钟窗口保证，
 * 到这里时已经是"决定要响"的事，不再二次去重。
 */
export interface PumpTelegramAlert {
  tokenId: string;
  kind: AlertKind;
  timeframe: string;
  basis: string;
  /** 档位：暴涨 2/3/5/10；暴跌 0.2/0.3/0.5（跌幅）；跌破成本 20（阈值百分比） */
  level: number;
  /**
   * 现价相对基准的倍数（十进制字符串）：
   * 暴涨/暴跌 = 现价/窗口基准价；跌破成本 = 现值/总成本（多持仓时为合计值/合计成本）。
   */
  multiple: string;
  priceUsd: string;
  /** 暴涨/暴跌 = 窗口基准价；跌破成本 = 总成本；ATH = 前高价 */
  basePriceUsd: string | null;
  marketCapUsd: number | null;
  /** 持仓总价值（美元，跨持有者合计），算不出时 null */
  valueUsd: string | null;
  /** 跌破成本：触发的持仓数；其它种类不填 */
  holdersAffected?: number;
  priceRegime: string | null;
}

/** 没有币名时显示链 + 截断地址（钱包地址绝不完整打印，代币合约地址同理只露头尾）。 */
function displayTokenName(tokenId: string): string {
  const symbol = lookupSymbol(tokenId);
  if (symbol) return symbol;
  const [chain, addr] = tokenId.split(':');
  if (!addr) return tokenId;
  return `${chain ?? ''}:${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function usd(n: number | null | undefined): string | null {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  return `$${Math.round(n).toLocaleString()}`;
}

/** 一条 pump/ATH/暴跌/跌破成本报警的 Telegram 文案。纯函数，可单测。 */
export function buildPumpTelegramMessage(a: PumpTelegramAlert): string {
  const name = displayTokenName(a.tokenId);
  const [, address] = a.tokenId.split(':');
  const price = `$${formatPrice(new Decimal(a.priceUsd), 6)}`;
  const value = a.valueUsd ? usd(Number(a.valueUsd)) : null;
  const mc = usd(a.marketCapUsd);
  const lines: string[] = [];

  const multiple = Number(a.multiple);
  if (a.kind === 'crash' || a.kind === 'crash-advance') {
    const dropPct = Number.isFinite(multiple) ? ((1 - multiple) * 100).toFixed(1) : '?';
    lines.push(`🔻 ${name} 暴跌 -${dropPct}%${a.kind === 'crash-advance' ? '（继续下探）' : ''}`);
    lines.push(`档位 -${Math.round(a.level * 100)}% · ${a.timeframe}/${a.basis}`);
    lines.push(`现价 ${price}${a.basePriceUsd ? `（基准 $${formatPrice(new Decimal(a.basePriceUsd), 6)}）` : ''}`);
  } else if (a.kind === 'below-cost') {
    const lossPct = Number.isFinite(multiple) ? ((1 - multiple) * 100).toFixed(1) : '?';
    lines.push(`📉 ${name} 跌破成本 -${lossPct}%`);
    lines.push(`现值 ${value ?? '—'} / 成本 ${a.basePriceUsd ? usd(Number(a.basePriceUsd)) : '—'}`
      + (a.holdersAffected ? `（${a.holdersAffected} 个持仓）` : ''));
    lines.push(`现价 ${price}`);
  } else if (a.kind === 'ath' || a.kind === 'ath-advance' || a.kind === 'pump-ath') {
    lines.push(`🏔️ ${name} 突破新高${a.kind === 'pump-ath' ? `，同时暴涨 ${Number.isFinite(multiple) ? multiple.toFixed(2) : '?'}x` : ''}`);
    lines.push(`现价 ${price}${a.basePriceUsd ? `（前高 $${formatPrice(new Decimal(a.basePriceUsd), 6)}）` : ''}`);
    if (a.kind === 'pump-ath') lines.push(`档位 ${a.level}x · ${a.timeframe}/${a.basis}`);
  } else {
    lines.push(`🚀 ${name} 暴涨 ${Number.isFinite(multiple) ? multiple.toFixed(2) : '?'}x`
      + (a.kind === 'advance' ? '（未升档，继续上行）' : ''));
    lines.push(`档位 ${a.level}x · ${a.timeframe}/${a.basis}`);
    lines.push(`现价 ${price}${a.basePriceUsd ? `（基准 $${formatPrice(new Decimal(a.basePriceUsd), 6)}）` : ''}`);
  }

  if (value && a.kind !== 'below-cost') lines.push(`持仓价值 ${value}`);
  if (mc) lines.push(`市值 ${mc}`);
  if (a.priceRegime && a.priceRegime !== 'xxyy-live-v1') {
    lines.push(`价格来源：DexScreener 兜底（XXYY 异常）`);
  }
  if (address) lines.push(`合约 ${address}`);
  return lines.join('\n');
}

/**
 * 发一条 pump/ATH/暴跌/跌破成本报警到 Telegram。
 *
 * 与回撤报警 deliver() 的区别：pump_alerts 表没有 delivered 列，
 * 所以这里不写回投递结果 —— 投递成功只记日志，失败记 error 日志；
 * 页面上的报警记录（SSE + 报警列表）是另一条已落库的通道，不受影响。
 * 永不抛错：引擎里是 fire-and-forget 调用，抛错会炸掉报警轮次。
 */
export async function deliverPumpAlert(a: PumpTelegramAlert): Promise<boolean> {
  const { telegramBotToken, telegramChatId } = getSecrets();
  if (!telegramBotToken || !telegramChatId) {
    // 未配置时直接跳过 —— 不要为缺配置重试 3 次（每次会白睡 3 秒）。
    log.debug('Telegram 未配置，跳过 pump/ATH/暴跌报警推送');
    return false;
  }
  try {
    const sent = await sendTelegramWithRetry(buildPumpTelegramMessage(a));
    if (sent.ok) {
      log.info(`pump/ATH/暴跌报警已投递 Telegram：${a.tokenId} ${a.kind}`);
    } else {
      log.error(`pump/ATH/暴跌报警 Telegram 全部投递失败：${a.tokenId} ${a.kind}`,
        { error: sent.error });
    }
    return sent.ok;
  } catch (err) {
    log.exception('pump 报警 Telegram 投递异常', err);
    return false;
  }
}

/** 发一条纯文本通知（失联告警等），不关联具体 alert */
export async function notifyPlain(text: string): Promise<boolean> {
  try {
    await sendTelegram(text);
    log.info('已发送通知');
    return true;
  } catch (err) {
    log.exception('通知发送失败', err);
    return false;
  }
}

export { buildMessage };
