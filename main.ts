// Trend-core + peak-dip ladder bot for cbBTC (CBBTC/USDC, 1-minute bars).
//
// The dev window trends up (+287 bps over 24 h) but moves in small steps:
// mean |1-minute move| is 4.6 bps while a full-size round trip costs about
// 26 bps, so scalping every wiggle bleeds out and holding cash fails the
// gate. This bot therefore splits the book in two. A $700 core buys once the
// close sits above a slow EMA(120) — the trend filter that keeps it out of a
// falling market — and rides the drift to the end of the window. Around it, a
// ladder of up to four $125 tranches buys only dips: the close must be at
// least DIP_BPS below the rolling 120-bar peak (and still above the EMA, so
// the dip is a pullback inside an uptrend, not the start of a slide), with
// each further tranche STEP_BPS below the previous tranche's fill price, so
// the ladder buys lower into a pullback. Each tranche is sold when the close
// recovers TAKE_BPS above its own fill price, or after HOLD_BARS (a time exit
// that frees a tranche stuck under a drifting market). A deep stop flattens
// everything if the whole position falls 2.5% under its cost. All decisions
// use only the bars the harness has sent: no clock, no randomness, no
// network, so two runs on the same bars answer byte for byte alike.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Slow trend filter: the close must sit above this EMA to hold anything. */
const TREND_SPAN = 120;
/** Bars to watch before the first core buy, so the EMA has some history. */
const WARMUP_BARS = 30;
/** Rolling peak window, in bars. */
const PEAK_BARS = 120;
/** Core long position, in quote units ($700). */
const CORE_NOTIONAL = 700_000_000n;
/** One ladder tranche, in quote units ($125). */
const TRANCHE_NOTIONAL = 125_000_000n;
/** At most this many ladder tranches open at once. */
const MAX_TRANCHES = 4;
/** Buy a tranche when the close falls this far below the rolling peak. */
const DIP_BPS = 30n;
/** Buy the next tranche this far below the previous tranche's buy price. */
const STEP_BPS = 25n;
/** Sell a tranche when the close rises this far above its fill price. */
const TAKE_BPS = 100n;
/** Sell a tranche held at least this many bars, whatever the price. */
const HOLD_BARS = 240;
/** Sell everything when the position is worth at most this share of its cost. */
const DEEP_STOP_NUM = 9750n;
const DEEP_STOP_DEN = 10000n;
/** Cap how far a fill may move past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;
/** Do not open new tranches in the last bars: the harness flattens at the end. */
const NO_BUY_AFTER_SEQ = 1410;
const BPS = 10000n;

/** One EMA, seeded at the first close it sees (so it is defined from bar zero). */
interface Ema {
  span: number;
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value === null) {
    e.value = close;
    return;
  }
  e.value += (2 / (e.span + 1)) * (close - e.value);
}

interface Tranche {
  qty: bigint;
  buyPrice: bigint;
  buyBar: number;
  selling: boolean;
  sellId: string;
}

const trend: Ema = { span: TREND_SPAN, value: null };
const tranches: Tranche[] = [];
const pendingBuys = new Set<string>();
const closes: bigint[] = [];
let coreIn = false;
let corePending = false;
let flattenPending = false;
let orderNo = 1;

function nextId(prefix: string): string {
  return `${prefix}${orderNo++}`;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Fold in the fills of the orders decided on the previous batch first: a
    // tranche only exists once its buy fill is seen; a sell only removes its
    // tranche once its fill is seen.
    for (const fill of batch.fills) {
      const id = fill.client_id;
      if (id.startsWith('lbuy-')) {
        pendingBuys.delete(id);
        if (fill.status === 'filled') {
          tranches.push({
            qty: BigInt(fill.qty),
            buyPrice: BigInt(fill.price),
            buyBar: fill.fill_bar,
            selling: false,
            sellId: '',
          });
        }
      } else if (id.startsWith('lsell-')) {
        const idx = tranches.findIndex((t) => t.sellId === id);
        if (idx >= 0) {
          if (fill.status === 'filled') tranches.splice(idx, 1);
          else {
            tranches[idx].selling = false;
            tranches[idx].sellId = '';
          }
        }
      } else if (id.startsWith('core-')) {
        corePending = false;
        if (fill.status === 'filled') coreIn = true;
      } else if (id.startsWith('flat-')) {
        flattenPending = false;
        if (fill.status === 'filled') {
          coreIn = false;
          tranches.length = 0;
          pendingBuys.clear();
        }
      }
    }

    const orders: (BuyInput | SellInput)[] = [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return orders;
    const close = BigInt(bar.c);
    emaStep(trend, Number(close));
    closes.push(close);
    if (closes.length > PEAK_BARS) closes.shift();
    if (state.warmingUp) return orders;

    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const heldValue = heldQty > 0n ? state.value(SYMBOL, heldQty) : 0n;
    const heldCost = held?.cost ?? 0n;
    const aboveTrend = trend.value !== null && close > BigInt(Math.floor(trend.value));

    // Deep stop: the whole position is too far under its cost. Sell it all and
    // start over; the core re-enters when the trend filter turns bullish again.
    // State is only cleared when the flatten fill is seen, so a refused flatten
    // leaves the books intact. It never fires while a ladder sell is in flight,
    // so no quantity is ever sold twice.
    const anySelling = tranches.some((t) => t.selling);
    if (!flattenPending && !anySelling && heldQty > 0n && heldCost > 0n && heldValue * DEEP_STOP_DEN <= heldCost * DEEP_STOP_NUM) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('flat-') });
      flattenPending = true;
      return orders;
    }

    // Core entry: one $500 buy once the close sits above the slow EMA.
    if (!coreIn && !corePending && state.seq >= WARMUP_BARS && aboveTrend) {
      const size = CORE_NOTIONAL < state.cash ? CORE_NOTIONAL : state.cash;
      if (size >= TRANCHE_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('core-') });
        corePending = true;
      }
      return orders;
    }
    if (!coreIn || heldQty === 0n) return orders;

    // Ladder sells: the oldest tranche that has earned its take, or has been
    // held too long, goes out — one sell a bar, so the fill tracking stays
    // exact. A tranche bought for $125 is worth about $125 at its take, well
    // above the $100 minimum notional; a stale sell below the floor is refused
    // and retried on the next bar while the condition still holds.
    const open = tranches.find((t) => !t.selling);
    if (open !== undefined) {
      const take = (open.buyPrice * (BPS + TAKE_BPS)) / BPS;
      const stale = state.seq - open.buyBar >= HOLD_BARS;
      if (close >= take || stale) {
        if (open.qty <= heldQty && state.value(SYMBOL, open.qty) >= 100_000_000n) {
          const sellId = nextId('lsell-');
          open.selling = true;
          open.sellId = sellId;
          orders.push({ side: 'sell', symbol: SYMBOL, qty: open.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: sellId });
          return orders;
        }
      }
    }

    // Ladder buys: only on a dip below the rolling peak while the trend filter
    // is still bullish, only with cash, only while a slot is free, and only
    // STEP_BPS below the last tranche bought (or below the peak when the
    // ladder is empty). The buy fills at the next bar's open; its fill price
    // becomes the tranche's reference for the take.
    const openCount = tranches.length + pendingBuys.size;
    if (openCount < MAX_TRANCHES && state.cash >= TRANCHE_NOTIONAL && state.seq <= NO_BUY_AFTER_SEQ && closes.length >= PEAK_BARS && aboveTrend) {
      const peak = closes.reduce((a, c) => (c > a ? c : a), 0n);
      const dipLine = (peak * (BPS - DIP_BPS)) / BPS;
      let reference = dipLine;
      if (tranches.length > 0) {
        const lastBuy = tranches[tranches.length - 1].buyPrice;
        const stepLine = (lastBuy * (BPS - STEP_BPS)) / BPS;
        reference = stepLine < dipLine ? stepLine : dipLine;
      }
      if (close <= reference) {
        const buyId = nextId('lbuy-');
        pendingBuys.add(buyId);
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: buyId });
      }
    }
    return orders;
  },
});
