'use client';

import { useEffect, useState } from 'react';
import {
  WATCHLIST, DISCOVERIES, MARKET_OVERVIEW, WATCHLIST_UPDATED,
  VERDICT_LABEL, type Verdict, type WatchCoin,
} from '../data/watchlist.ts';

interface Quote {
  price: number | null;
  mcap: number | null;
  liquidity: number | null;
  volume24: number | null;
  change24: number | null;
  buys: number | null;
  sells: number | null;
}

const VERDICT_CLASS: Record<Verdict, string> = {
  buy: 'badge-good',
  wait: 'badge-warn',
  'chase-no': 'badge-fired',
  avoid: 'badge-quiet',
};

function fmtUsd(v: number | null): string {
  if (v == null || !isFinite(v)) return '—';
  if (v >= 1e8) return `$${(v / 1e8).toFixed(2)}亿`;
  if (v >= 1e4) return `$${(v / 1e4).toFixed(1)}万`;
  return `$${v.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

function fmtPrice(v: number | null): string {
  if (v == null || !isFinite(v)) return '—';
  if (v >= 100) return `$${v.toFixed(2)}`;
  if (v >= 1) return `$${v.toFixed(3)}`;
  if (v >= 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toPrecision(3)}`;
}

function shortAddr(a: string): string {
  return a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

async function fetchQuote(contract: string): Promise<Quote> {
  const empty: Quote = { price: null, mcap: null, liquidity: null, volume24: null, change24: null, buys: null, sells: null };
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${contract}`);
    if (!r.ok) return empty;
    const d = await r.json();
    const pairs: any[] = (d.pairs ?? []).filter(
      (p: any) => p.baseToken?.address?.toLowerCase() === contract.toLowerCase(),
    );
    if (!pairs.length) return empty;
    pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
    const p = pairs[0];
    return {
      price: p.priceUsd ? Number(p.priceUsd) : null,
      mcap: p.marketCap ?? p.fdv ?? null,
      liquidity: pairs.reduce((s, x) => s + (x.liquidity?.usd ?? 0), 0) || null,
      volume24: pairs.reduce((s, x) => s + (x.volume?.h24 ?? 0), 0) || null,
      change24: p.priceChange?.h24 ?? null,
      buys: p.txns?.h24?.buys ?? null,
      sells: p.txns?.h24?.sells ?? null,
    };
  } catch {
    return empty;
  }
}

function CoinRow({ coin, quote }: { coin: WatchCoin; quote?: Quote }) {
  const [copied, setCopied] = useState(false);
  const chg = quote?.change24;
  return (
    <tr className="border-t border-neutral-800/60 hover:bg-neutral-900/50 align-top">
      <td className="py-3 pr-3 min-w-[150px]">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-neutral-100">{coin.symbol}</span>
          <span className="badge badge-quiet">{coin.chain}</span>
        </div>
        <div className="text-xs text-neutral-500 mt-0.5">{coin.name}</div>
        <button
          className="text-[11px] text-neutral-600 hover:text-neutral-300 font-mono mt-0.5"
          title="点击复制完整合约"
          onClick={() => {
            navigator.clipboard?.writeText(coin.contract);
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
        >
          {copied ? '已复制 ✓' : shortAddr(coin.contract)}
        </button>
      </td>
      <td className="py-3 pr-3 text-right tabular-nums">
        <div className="text-neutral-100">{fmtPrice(quote?.price ?? null)}</div>
        <div className={`text-xs ${chg == null ? 'text-neutral-600' : chg >= 0 ? 'text-[#3fbf7f]' : 'text-[#d03b3b]'}`}>
          {chg == null ? '24h —' : `24h ${chg >= 0 ? '+' : ''}${chg.toFixed(1)}%`}
        </div>
      </td>
      <td className="py-3 pr-3 text-right tabular-nums text-neutral-200">{fmtUsd(quote?.mcap ?? null)}</td>
      <td className="py-3 pr-3 text-right tabular-nums text-neutral-400">{fmtUsd(quote?.liquidity ?? null)}</td>
      <td className="py-3 pr-3 text-right tabular-nums text-neutral-400">
        <div>{fmtUsd(quote?.volume24 ?? null)}</div>
        <div className="text-xs text-neutral-600">
          {quote?.buys != null ? `买 ${quote.buys} / 卖 ${quote.sells}` : ''}
        </div>
      </td>
      <td className="py-3 pr-3 min-w-[130px]">
        <span className={`badge ${VERDICT_CLASS[coin.verdict]}`}>{VERDICT_LABEL[coin.verdict]}</span>
        <div className="text-xs text-neutral-400 mt-1.5">{coin.trigger}</div>
        {coin.holding != null && quote?.price != null && (
          <div className="text-xs text-[#fab219] mt-1">
            持仓 {coin.holding.toLocaleString()} 枚 ≈ {fmtUsd(coin.holding * quote.price)}
          </div>
        )}
      </td>
      <td className="py-3 text-xs text-neutral-500 leading-relaxed min-w-[200px]">
        <div>{coin.reason}</div>
        <div className="text-neutral-600 mt-1">{coin.note}</div>
      </td>
    </tr>
  );
}

export default function WatchlistTable() {
  const [quotes, setQuotes] = useState<Record<string, Quote>>({});
  const [loadedAt, setLoadedAt] = useState<string>('');

  useEffect(() => {
    let alive = true;
    const load = async () => {
      const coins = WATCHLIST.flatMap((c) => c.coins);
      const entries = await Promise.all(
        coins.map(async (c) => [c.contract, await fetchQuote(c.contract)] as const),
      );
      if (!alive) return;
      setQuotes(Object.fromEntries(entries));
      setLoadedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    };
    load();
    const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  return (
    <div>
      <div className="grid gap-3 md:grid-cols-3 mb-6">
        <div className="surface rounded-lg p-4">
          <div className="meta-label mb-1.5">风向标 · BTC</div>
          <p className="text-sm text-neutral-300 leading-relaxed">{MARKET_OVERVIEW.btc}</p>
        </div>
        <div className="surface rounded-lg p-4">
          <div className="meta-label mb-1.5">风向标 · ENA</div>
          <p className="text-sm text-neutral-300 leading-relaxed">{MARKET_OVERVIEW.ena}</p>
        </div>
        <div className="surface rounded-lg p-4 border-[#fab219]/30">
          <div className="meta-label mb-1.5">今日结论</div>
          <p className="text-sm text-neutral-100 leading-relaxed">{MARKET_OVERVIEW.headline}</p>
        </div>
      </div>

      {WATCHLIST.map((cat) => (
        <section key={cat.id} className="mb-7">
          <div className="flex items-baseline gap-3 mb-2 flex-wrap">
            <h2 className="text-base font-semibold text-neutral-100">{cat.title}</h2>
            <span className="text-xs text-neutral-600">{cat.desc}</span>
          </div>
          <div className="surface rounded-lg px-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wider text-neutral-600">
                  <th className="py-2.5 pr-3 font-medium">币 / 合约</th>
                  <th className="py-2.5 pr-3 font-medium text-right">现价</th>
                  <th className="py-2.5 pr-3 font-medium text-right">市值</th>
                  <th className="py-2.5 pr-3 font-medium text-right">流动性</th>
                  <th className="py-2.5 pr-3 font-medium text-right">24h 成交</th>
                  <th className="py-2.5 pr-3 font-medium">判断 / 触发位</th>
                  <th className="py-2.5 font-medium">依据</th>
                </tr>
              </thead>
              <tbody>
                {cat.coins.map((coin) => (
                  <CoinRow key={coin.contract} coin={coin} quote={quotes[coin.contract]} />
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}

      <section className="mb-7">
        <h2 className="text-base font-semibold text-neutral-100 mb-2">同类新发现</h2>
        <div className="grid gap-3 md:grid-cols-2">
          {DISCOVERIES.map((d) => (
            <div key={d.contract} className="surface rounded-lg p-4">
              <div className="flex items-center gap-2 mb-1.5">
                <span className="font-semibold text-neutral-100">{d.symbol}</span>
                <span className="badge badge-quiet">{d.chain}</span>
                <span className={`badge ${VERDICT_CLASS[d.verdict]}`}>{VERDICT_LABEL[d.verdict]}</span>
              </div>
              <div className="text-xs text-neutral-500 mb-1">{d.name} · <span className="font-mono">{shortAddr(d.contract)}</span></div>
              <p className="text-sm text-neutral-400 leading-relaxed">{d.detail}</p>
            </div>
          ))}
        </div>
      </section>

      <p className="text-xs text-neutral-600">
        判断更新 {WATCHLIST_UPDATED} · 价格 DexScreener 实时{loadedAt ? `（${loadedAt} 刷新，每分钟）` : ''} · 只认完整合约，不认 ticker · 只读监控，无交易功能
      </p>
    </div>
  );
}
