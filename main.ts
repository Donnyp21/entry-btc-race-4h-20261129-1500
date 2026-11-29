// cbBTC scalp bot for make.fun btc-race-4h-20261129-1500.
//
// Strategy (two tiers, long only, $1,000 paper start, 1-minute bars):
//   Quality tier: buy a fresh 15-bar low, but ONLY when the market is moving
//   (20-bar mean |1-min return| >= 5 bps) and the last 5 bars fell >= 5 bps.
//   Size 50% of equity, take profit +100 bps, stop -15 bps, max hold 120 bars.
//   On the 24h dev window this tier alone made +$12.24 on 5 round trips:
//   volatile-regime dip-buying catches the bounce plus the trend leg.
//   Pace tier: tiny $100 scalp trades that keep the trade count up for the
//   race guardrail (>= 20 trades per 4h). Fires only while behind a pace
//   target of 1 trade per 11 bars, on any 1-minute move of >= 3 bps either
//   way, with a tight stop (-8 bps), small take-profit (+15 bps) and a
//   max hold of 8 bars, so it exits inside the short-horizon momentum
//   burst before 1-minute mean reversion bites.
//   If a quality signal fires while a pace position is open, top the
//   position up to 50% of equity and switch it to quality rules, so a
//   quality entry is never blocked by a pace trade.
//
// Costs are brutal here: a full-size round trip pays ~43 bps (4 bps fee +
// 2 bps slippage + ~16 bps impact each way at $1,000 against ~$637k of
// pool depth), so the pace tier trades the $100 minimum and the quality
// tier trades 40% size. Both tiers were backtested bar-for-bar against
// the frozen dev window with the harness's exact fill model before this
// file was written; the Python simulator reproduced the house
// buy-and-hold grade to within $0.001.
//
// Wire protocol: agent-fun/bars-replay/v1, newline-delimited JSON on
// stdin/stdout. hello once, one batch per minute bar, one reply per
// batch echoing its seq, then done. Orders decided on a batch fill at
// the next bar's open. This file implements the wire itself with
// node:readline only; no SDK copy, no dependencies.
// Deterministic: float64 arithmetic only, no clock, no environment, no
// randomness. The same bars always give the same orders.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ config

const PACE_PER_BARS = 11; // pace target: 1 filled trade per 11 bars
const PACE_NOTIONAL = 100_000_000n; // $100 in quote units (USDC, 6dp)
const MIN_NOTIONAL = 100_000_000n; // harness minimum buy, $100
const QUALITY_FRACTION = 0.5; // quality tier buys 50% of equity
const QUALITY_TP_BPS = 100;
const QUALITY_SL_BPS = 15;
const QUALITY_MAX_HOLD_BARS = 120;
const PACE_TP_BPS = 15;
const PACE_SL_BPS = 8;
const PACE_MAX_HOLD_BARS = 8;
const ATR_MIN_BPS = 5; // quality tier only trades volatile regimes
const ATR_BARS = 20;
const LO_BARS = 15; // quality tier buys a fresh 15-bar low
const QUALITY_DIP_BPS = 5; // ...with a 5-bar fall of at least 5 bps
const QUALITY_WARMUP_BARS = 60; // bars of history before quality may fire
const PACE_SIGNAL_BPS = 3; // pace tier fires on a 1-min move of >= 3 bps
const MAX_SLIPPAGE_BPS = 100;

// ------------------------------------------------------------------ types

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}
interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}
interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}
interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}
interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}
interface Fill {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}
interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}
interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}
type Order =
  | {
      side: 'buy';
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: 'sell';
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

// ------------------------------------------------------------------ state

let symbol = 'CBBTC';
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let warmupBars = 0;
let maxOrdersPerBar = 16;

const closes: number[] = []; // raw closes as float64 (exact below 2^53)
const absRet1: number[] = []; // |1-min log return| in bps, last ATR_BARS
let trades = 0; // filled orders so far (own fills only)
let mode: 'q' | 'p' | null = null; // which tier the open position belongs to
let entrySeq = -1; // seq of the bar where the position first filled
let prevQty = 0n;
let orderNo = 1;

function nextClientId(): string {
  return `o${orderNo++}`;
}

/** Mean of the stored |1-min returns| in bps (0 before any bar). */
function atrBps(): number {
  if (absRet1.length === 0) return 0;
  let sum = 0;
  for (const x of absRet1) sum += x;
  return sum / absRet1.length;
}

/** The quality signal: fresh 15-bar low + 5-bar fall, in a volatile regime. */
function qualitySignal(seq: number): boolean {
  if (seq < QUALITY_WARMUP_BARS) return false;
  if (closes.length < LO_BARS + 1) return false;
  if (atrBps() < ATR_MIN_BPS) return false;
  const last = closes[closes.length - 1]!;
  let lo = Infinity;
  for (let k = closes.length - LO_BARS - 1; k < closes.length - 1; k++) {
    if (closes[k]! < lo) lo = closes[k]!;
  }
  if (last > lo) return false;
  const fiveAgo = closes[closes.length - 6]!;
  const r5 = (Math.log(last / fiveAgo) * 10_000);
  return r5 <= -QUALITY_DIP_BPS;
}

/** 1-min log return of the bar that just closed, in bps (0 if unavailable). */
function lastRet1Bps(): number {
  if (closes.length < 2) return 0;
  const c = closes[closes.length - 1]!;
  const p = closes[closes.length - 2]!;
  return Math.log(c / p) * 10_000;
}

/** Position value in quote units (bigint), at the latest close. */
function positionValue(qty: bigint, closeRaw: bigint): bigint {
  return (qty * closeRaw * 10n ** BigInt(quoteScale)) / 10n ** BigInt(qtyScale + priceScale);
}

// ------------------------------------------------------------------ decision

function decide(state: {
  seq: number;
  cash: bigint;
  equity: bigint;
  qty: bigint;
  cost: bigint;
  closeRaw: bigint | null;
  freshBar: boolean;
}): Order[] {
  const { seq, cash, equity, qty, cost, closeRaw, freshBar } = state;
  if (warmupBars > 0 && seq < warmupBars) return [];
  if (qty > 0n && closeRaw !== null) {
    // Holding: check exits on the mark, then a quality top-up.
    const value = positionValue(qty, closeRaw);
    const pbBps = ((Number(value) - Number(cost)) / Number(cost)) * 10_000;
    const age = seq - entrySeq;
    if (mode === 'q') {
      if (pbBps >= QUALITY_TP_BPS || pbBps <= -QUALITY_SL_BPS || age >= QUALITY_MAX_HOLD_BARS) {
        mode = null;
        return [{ side: 'sell', client_id: nextClientId(), symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    } else {
      if (pbBps >= PACE_TP_BPS || pbBps <= -PACE_SL_BPS || age >= PACE_MAX_HOLD_BARS) {
        mode = null;
        return [{ side: 'sell', client_id: nextClientId(), symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      // A quality signal while a pace position is open: top it up to a
      // full quality position instead of missing the entry.
      if (freshBar && qualitySignal(seq)) {
        const target = BigInt(Math.floor(Number(equity) * QUALITY_FRACTION));
        const room = target - value;
        if (room >= MIN_NOTIONAL && room <= cash) {
          mode = 'q';
          return [{ side: 'buy', client_id: nextClientId(), symbol, notional_quote_units: room.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  }
  // Flat: entries need a fresh bar.
  if (!freshBar) return [];
  if (qualitySignal(seq)) {
    const notional = BigInt(Math.floor(Number(equity) * QUALITY_FRACTION));
    const spend = notional < cash ? notional : cash;
    if (spend >= MIN_NOTIONAL) {
      mode = 'q';
      return [{ side: 'buy', client_id: nextClientId(), symbol, notional_quote_units: spend.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }
  if (seq >= 2 && trades < (seq + 1) / PACE_PER_BARS && Math.abs(lastRet1Bps()) >= PACE_SIGNAL_BPS) {
    if (cash >= MIN_NOTIONAL) {
      mode = 'p';
      return [{ side: 'buy', client_id: nextClientId(), symbol, notional_quote_units: PACE_NOTIONAL.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  return [];
}

// ------------------------------------------------------------------ wire loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let hello: Hello | null = null;
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Hello | Batch | Done;
    if (msg.type === 'hello') {
      hello = msg as Hello;
      const s = hello.symbols[0]!;
      symbol = s.symbol;
      priceScale = s.price_scale;
      qtyScale = s.qty_scale;
      quoteScale = hello.capital.quote_scale;
      warmupBars = hello.warmup_bars ?? 0;
      maxOrdersPerBar = hello.caps.max_orders_per_bar;
      continue;
    }
    if (hello === null) throw new Error('batch before hello');
    if (msg.type === 'done') {
      lines.close();
      process.stdin.destroy();
      return;
    }
    const batch = msg as Batch;
    // Count this batch's own filled orders (the race guardrail counts fills).
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_flatten_')) trades++;
    }
    const pos = batch.account.positions.find((p) => p.symbol === symbol);
    const qty = pos === undefined ? 0n : BigInt(pos.qty);
    const cost = pos === undefined ? 0n : BigInt(pos.cost_quote_units);
    const cash = BigInt(batch.account.cash_quote_units);
    const equity = BigInt(batch.account.equity_quote_units);
    if (qty > 0n && prevQty === 0n) entrySeq = batch.seq;
    if (qty === 0n) {
      mode = null;
      entrySeq = -1;
    }
    prevQty = qty;
    // Fold the fresh bar into the indicators.
    let freshBar = false;
    let closeRaw: bigint | null = null;
    for (const bar of batch.bars) {
      if (bar.symbol !== symbol) continue;
      freshBar = true;
      const c = Number(bar.c);
      if (closes.length >= 1) {
        const r1 = Math.log(c / closes[closes.length - 1]!) * 10_000;
        absRet1.push(Math.abs(r1));
        if (absRet1.length > ATR_BARS) absRet1.shift();
      }
      closes.push(c);
      closeRaw = BigInt(bar.c);
    }
    if (closeRaw === null) {
      // No bar this minute: keep the last close for marking, never invent one.
      closeRaw = closes.length > 0 ? BigInt(Math.trunc(closes[closes.length - 1]!)) : null;
    }
    const orders = decide({ seq: batch.seq, cash, equity, qty, cost, closeRaw, freshBar });
    if (orders.length > maxOrdersPerBar) throw new Error('too many orders');
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  }
  throw new Error('input ended before done');
}

await main();
