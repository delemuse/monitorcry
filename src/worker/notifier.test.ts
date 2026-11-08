/**
 * pump/ATH/暴跌/跌破成本的 Telegram 文案是纯函数，在这里单测。
 * 真正的发送（deliverPumpAlert）不测 —— 它要 Telegram 凭据与外网。
 */
process.env.DATABASE_PATH = ':memory:';

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { runMigrations } from '../db/migrate.ts';
import {
  buildPumpTelegramMessage, type PumpTelegramAlert,
} from './notifier.ts';

before(() => runMigrations());

const base: PumpTelegramAlert = {
  tokenId: 'bsc:0x1234567890abcdef1234567890abcdef12345678',
  kind: 'level', timeframe: '5m', basis: 'low', level: 2, multiple: '2.5',
  priceUsd: '0.0025', basePriceUsd: '0.001', marketCapUsd: 250_000,
  valueUsd: '1250', priceRegime: 'xxyy-live-v1',
};

test('暴涨文案有倍数、档位、现价与合约地址', () => {
  const text = buildPumpTelegramMessage(base);
  assert.match(text, /暴涨 2\.50x/);
  assert.match(text, /2x · 5m\/low/);
  assert.match(text, /0x1234567890abcdef1234567890abcdef12345678/);
  assert.match(text, /持仓价值 \$1,250/);
});

test('暴跌文案按跌幅措辞', () => {
  const text = buildPumpTelegramMessage({
    ...base, kind: 'crash', level: 0.5, multiple: '0.4',
  });
  assert.match(text, /暴跌 -60\.0%/);
  assert.match(text, /-50% · 5m\/low/);
});

test('暴跌补报文案标明继续下探', () => {
  const text = buildPumpTelegramMessage({
    ...base, kind: 'crash-advance', level: 0.2, multiple: '0.5',
  });
  assert.match(text, /继续下探/);
});

test('跌破成本文案有现值、成本与持仓数', () => {
  const text = buildPumpTelegramMessage({
    ...base, kind: 'below-cost', level: 20, multiple: '0.7',
    basePriceUsd: '1000000', valueUsd: '700000', holdersAffected: 2,
  });
  assert.match(text, /跌破成本 -30\.0%/);
  assert.match(text, /现值 \$700,000 \/ 成本 \$1,000,000/);
  assert.match(text, /2 个持仓/);
});

test('ATH 文案有前高，pump-ath 同时写清暴涨档位', () => {
  const ath = buildPumpTelegramMessage({ ...base, kind: 'ath', level: 0, multiple: '1.2' });
  assert.match(ath, /突破新高/);
  assert.match(ath, /前高/);
  const both = buildPumpTelegramMessage({
    ...base, kind: 'pump-ath', level: 2, multiple: '2.5',
  });
  assert.match(both, /突破新高，同时暴涨 2\.50x/);
  assert.match(both, /档位 2x/);
});

test('兜底价文案标注价格来源', () => {
  const text = buildPumpTelegramMessage({
    ...base, priceRegime: 'dexscreener-fallback-v1',
  });
  assert.match(text, /DexScreener 兜底/);
});

test('标题用币名，查不到币名时用截断地址（合约行仍给完整地址方便复制）', () => {
  const text = buildPumpTelegramMessage(base);
  assert.match(text, /bsc:0x1234…5678/);
});
