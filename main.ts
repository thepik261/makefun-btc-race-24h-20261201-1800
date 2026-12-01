// BTC race bot: a $700 EMA(120) core holding cbBTC to the end of the window,
// plus four $125 dip-ladder tranches that buy pullbacks and sell the bounce,
// guarded by a 2.5% deep stop that flattens the whole position.
//
// Node 22, pure standard library. Deterministic: integer math only, no clock,
// no randomness, no network, no files. Orders are decided on each 1-minute
// bar's close and fill at the next bar's open, per agent-fun/bars-replay/v1.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CORE_NOTIONAL = 700_000_000n; // $700 in quote units (1 USDC = 1_000_000 units)
const TRANCHE_NOTIONAL = 125_000_000n; // $125 per dip tranche
const MAX_SLIPPAGE_BPS = 100;
const EMA_DENOM = 121n; // EMA(120): alpha = 2 / (120 + 1)
const PEAK_BARS = 120; // rolling window for the dip ladder's peak
const DIP_BPS = [30, 55, 80, 105]; // tranche entry: bps below the rolling peak
const TAKE_PROFIT_BPS = 100; // tranche exit: bps above its own fill price
const MAX_HOLD_BARS = 240; // tranche exit: bars held, whichever comes first
const STOP_BPS = 250; // deep stop: bps under the position's average cost
const REARM_BPS = 10; // a sold tranche re-arms once price is within this of the peak

interface Tranche {
  qty: bigint;
  fillPrice: bigint;
  fillSeq: number;
  exiting: boolean;
  armed: boolean;
}

// One slot per dip level. A slot holds at most one tranche at a time.
const tranches: Tranche[] = DIP_BPS.map(() => ({
  qty: 0n,
  fillPrice: 0n,
  fillSeq: 0,
  exiting: false,
  armed: true,
}));

let ema: bigint | null = null;
const recentCloses: bigint[] = [];
let coreHeld = false;
let orderNo = 0;

function nextId(prefix: string): string {
  orderNo += 1;
  return `${prefix}${orderNo}`;
}

// Fold the previous batch's fills into the bot's own books: a filled dip buy
// opens its slot, a filled tranche sell frees it, a filled stop clears all.
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const id = fill.client_id;
    if (fill.status === 'filled') {
      if (id.startsWith('core')) {
        coreHeld = true;
      } else if (id.startsWith('dip')) {
        const slot = Number(id.slice(3, 4));
        const t = tranches[slot];
        if (t !== undefined) {
          t.qty = BigInt(fill.qty);
          t.fillPrice = BigInt(fill.price);
          t.fillSeq = fill.fill_bar;
          t.exiting = false;
          t.armed = false;
        }
      } else if (id.startsWith('sell')) {
        const slot = Number(id.slice(4, 5));
        const t = tranches[slot];
        if (t !== undefined) {
          t.qty = 0n;
          t.fillPrice = 0n;
          t.fillSeq = 0;
          t.exiting = false;
          t.armed = false;
        }
      } else if (id.startsWith('stop')) {
        coreHeld = false;
        for (const t of tranches) {
          t.qty = 0n;
          t.fillPrice = 0n;
          t.fillSeq = 0;
          t.exiting = false;
          t.armed = false;
        }
      }
    } else if (fill.status === 'rejected' && id.startsWith('sell')) {
      // A rejected tranche exit leaves the tranche in place to try again.
      const slot = Number(id.slice(4, 5));
      const t = tranches[slot];
      if (t !== undefined) t.exiting = false;
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  applyFills(batch);
  const close = state.close(SYMBOL);
  if (close === null) return [];

  // Trend filter: EMA(120), seeded from the first close seen, updated on
  // every bar including warm-up bars so it is settled before trading opens.
  if (ema === null) {
    ema = close;
  } else {
    ema += ((close - ema) * 2n) / EMA_DENOM;
  }

  // Rolling 120-bar peak for the dip ladder.
  recentCloses.push(close);
  if (recentCloses.length > PEAK_BARS) recentCloses.shift();
  let peak = 0n;
  for (const c of recentCloses) if (c > peak) peak = c;

  if (state.warmingUp) return [];

  const orders: OrderInput[] = [];
  let spend = 0n;

  // Deep stop: flatten everything when the position is 2.5% under its
  // average cost. A sell's proceeds never fund a buy of the same reply,
  // so the stop goes out alone.
  const pos = state.positions.get(SYMBOL);
  if (pos !== undefined && pos.qty > 0n) {
    const value = state.value(SYMBOL, pos.qty, close);
    if (value * 10_000n < pos.cost * (10_000n - BigInt(STOP_BPS))) {
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: pos.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: nextId('stop-'),
      });
      return orders;
    }
  }

  const aboveTrend = close > ema;

  // Tranche exits: +100 bps over the fill price, or 240 bars held.
  for (let slot = 0; slot < tranches.length; slot += 1) {
    const t = tranches[slot];
    if (t.qty > 0n && !t.exiting) {
      const atTarget = close * 10_000n >= t.fillPrice * (10_000n + BigInt(TAKE_PROFIT_BPS));
      const stale = state.seq - t.fillSeq >= MAX_HOLD_BARS;
      if (atTarget || stale) {
        t.exiting = true;
        orders.push({
          side: 'sell',
          symbol: SYMBOL,
          qty: t.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextId(`sell${slot}-`),
        });
      }
    }
  }

  // Sold tranches re-arm once price recovers to within 10 bps of the peak,
  // so a slot cannot re-buy into the same dip it just sold out of.
  for (const t of tranches) {
    if (t.qty === 0n && !t.armed && close * 10_000n >= peak * (10_000n - BigInt(REARM_BPS))) {
      t.armed = true;
    }
  }

  // Core: $700 once, while the close sits above EMA(120), held to the end
  // of the window. Never sold except by the deep stop above.
  if (!coreHeld && aboveTrend && state.cash - spend >= CORE_NOTIONAL) {
    spend += CORE_NOTIONAL;
    orders.push({
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: CORE_NOTIONAL,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: nextId('core-'),
    });
  }

  // Dip ladder: one $125 tranche per level, only above the trend filter.
  // Deeper levels trigger on deeper pullbacks from the rolling peak.
  if (aboveTrend) {
    for (let slot = 0; slot < tranches.length; slot += 1) {
      const t = tranches[slot];
      if (t.qty === 0n && !t.exiting && t.armed) {
        const trigger = (peak * (10_000n - BigInt(DIP_BPS[slot]))) / 10_000n;
        if (close <= trigger && state.cash - spend >= TRANCHE_NOTIONAL) {
          spend += TRANCHE_NOTIONAL;
          t.armed = false;
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: TRANCHE_NOTIONAL,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: nextId(`dip${slot}-`),
          });
        }
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
