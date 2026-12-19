/**
 * Crypto 币价观察表数据。
 * 价格/市值/流动性/成交由页面打开时从 DexScreener 实时拉取；
 * 这里只存分类、合约、判断与触发位，由每日 12:00 CST 总结更新。
 * 只认完整合约，不认 ticker。
 */

export type Verdict = 'buy' | 'wait' | 'chase-no' | 'avoid';

export interface WatchCoin {
  symbol: string;
  name: string;
  chain: string;
  contract: string;
  note: string;
  verdict: Verdict;
  trigger: string;
  reason: string;
  /** 用户持仓数量（有才填），页面按实时价算仓位市值 */
  holding?: number;
}

export interface WatchCategory {
  id: string;
  title: string;
  desc: string;
  coins: WatchCoin[];
}

export const VERDICT_LABEL: Record<Verdict, string> = {
  buy: '可小仓',
  wait: '等回调',
  'chase-no': '不追',
  avoid: '回避',
};

export const WATCHLIST_UPDATED = '2026-12-19 12:00 CST';

export const MARKET_OVERVIEW = {
  btc: 'BTC 12-18 UTC 收 $45,744，仍低于 $46,185 触发线约 1%（盘中冲过不算，要日线收盘站上）',
  ena: 'ENA 收 $0.1205 守住 $0.10；触发 = BTC 日线收盘 > $46,185 且 ENA 守 $0.10，未达成',
  headline: '今天表内没有位置舒服到能直接下手，最值得等的是 BUN 回调到 $200-220 万市值。',
};

export const WATCHLIST: WatchCategory[] = [
  {
    id: 'A',
    title: 'A · AI 名人梗 / 股票配对 meme',
    desc: 'Robinhood Chain，配 ANT/NVDA 股票代币，双重押注 meme 热度 + 股票池',
    coins: [
      {
        symbol: 'CALYPSO', name: 'Calypso（Dario 的马）', chain: 'Robinhood',
        contract: '0xb1d3ea3466d3b0598d2f7a308840965a3b771e18',
        note: '配 ANT · 前十占 53.3% · 可暂停转账 · 买税约 2.56%',
        verdict: 'chase-no', trigger: '市值 $40 万附近',
        reason: '24h +214% 新闻梗高点，SNL 已引用，热度见顶区',
      },
      {
        symbol: 'CLAWDE', name: 'Claude 恶搞猫', chain: 'Robinhood',
        contract: '0x9fae5c14252275bea63cb5bcaac9793cd87c1e18',
        note: '配 ANT · 12-09 上线',
        verdict: 'chase-no', trigger: '市值 $300 万以下',
        reason: '24h +77% 仍在拉升段，等情绪退潮',
      },
      {
        symbol: 'AI', name: 'Artificial Inu', chain: 'Robinhood',
        contract: '0x2e8c31162b855a2ffa90f6f8634643ad6f111e18',
        note: '配 NVDA 股票代币 · 类别龙头',
        verdict: 'chase-no', trigger: '市值 $2,500 万附近',
        reason: '市值 $3,700 万+ 已大，24h +46%，赔率不划算',
      },
    ],
  },
  {
    id: 'B',
    title: 'B · 发射台龙头 / AI 做市',
    desc: '平台叙事龙头，合约干净、老币底部反弹',
    coins: [
      {
        symbol: 'BUN', name: 'Bundle Cat（Mosh 旗舰）', chain: 'Robinhood',
        contract: '0x07EBB29a38Fbcb41563817e5E19f2ceC619C90D2',
        note: '107 天老币 · 持有人约 4,880 · 无 owner/无增发/无暂停/卖税 0 · 流通仅 20%（FDV 5 倍市值）',
        verdict: 'wait', trigger: '市值 $200-220 万第一笔',
        reason: '距 ATH -89%，表内最优先；6h 涨幅已降温，等回调不追阳线',
      },
    ],
  },
  {
    id: 'C',
    title: 'C · DePIN / 隐私通讯',
    desc: '真产品、弱价值捕获，埋伏叙事轮动',
    coins: [
      {
        symbol: 'RATSPEAK', name: 'Ratspeak（Reticulum mesh）', chain: 'Base',
        contract: '0xf1e9baa65d418a9025e1851dd2d37f1ad208bba3',
        note: '开源加密 mesh 通讯 · 前十占 7.5% · 可增发/可暂停/LP 未锁',
        verdict: 'wait', trigger: '市值 $80-90 万',
        reason: '成交低、卖压未消（买卖 35/137），小额埋伏型不冲',
      },
    ],
  },
  {
    id: 'D',
    title: 'D · 分红节点 / Yield',
    desc: '10% 交易税分红，往返税 19%，只适合长线节点',
    coins: [
      {
        symbol: 'SEAS', name: 'Seasons', chain: 'Solana',
        contract: '7GdpaeSzvkx1a78rRkU11KstM1x8naMmMmmpWQnQSEAS',
        note: 'Builder 1,000 枚 / Director 10,000 枚 · 网络 APY 约 11% · 12 月签到活动至 12-31',
        verdict: 'avoid', trigger: '只签到白嫖，买入等流动性/市值比修复',
        reason: '市值 $1.12 亿但流动性不到 1%，短炒被税和滑点吃掉',
      },
    ],
  },
  {
    id: 'E',
    title: 'E · AI 推理市场',
    desc: '用户已存 V1 迁 V2，等领取开放',
    coins: [
      {
        symbol: 'SURPLUS', name: 'Surplus Intelligence V1→V2', chain: 'Base',
        contract: '0xc52aedec3374422d7510e294cfaa90799595cba3',
        note: '已存 2,232,500 枚迁 V2（1:1）· 存款截止 12-19 21:00 UTC · V2 合约待公布',
        verdict: 'avoid', trigger: 'V1 别新买，等 V2 开盘看价再定',
        reason: '截止后金库卖 V1 换 WETH 建 V2 池，V1 池将被砸',
        holding: 2232500,
      },
    ],
  },
  {
    id: 'F',
    title: 'F · 代币化股票',
    desc: '非股权、无投票分红，价格靠发行方锚定',
    coins: [
      {
        symbol: 'ANT', name: 'Anthropic 股票代币', chain: 'Robinhood',
        contract: '0xbbb6c29bcc3a1028a2b54310df73f4f7a3bcb373',
        note: '成交活跃，CALYPSO/CLAWDE 的配对资产',
        verdict: 'wait', trigger: '$135-140',
        reason: '现价 $154 附近 24h +11.9%，不追',
      },
      {
        symbol: 'ANDURIL', name: 'Anduril PreStocks', chain: 'Solana',
        contract: 'PresTj4Yc2bAR197Er7wz4UUKSfqt6FryBEdAriBoQB',
        note: '未上市军工 · 非股权 · 3% 转账费 · 流动性薄',
        verdict: 'wait', trigger: '$110 附近，彩票小仓',
        reason: '无公开股价可锚，纯投机仓位',
      },
    ],
  },
];

export interface Discovery {
  symbol: string;
  name: string;
  chain: string;
  contract: string;
  verdict: Verdict;
  detail: string;
}

export const DISCOVERIES: Discovery[] = [
  {
    symbol: 'OPENAI', name: 'OpenAI PreStocks', chain: 'Solana',
    contract: 'PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF',
    verdict: 'wait',
    detail: '$1,740 · 市值 $199.6 万 · 流动性 $39.3 万 · 24h 成交 $41 万 · +0.7% 没拉盘。代币化股票类盘面最健康，但单价高、非股权，只作观察。',
  },
  {
    symbol: 'AGI', name: 'Artificial Golden Intelligence', chain: 'Robinhood',
    contract: '0xB273604AF236A979AE5D2b9899aE5ef6A81a1E18',
    verdict: 'chase-no',
    detail: '配 ANT · 市值 $36.6 万但 24h +1664%，明确不追。',
  },
];
