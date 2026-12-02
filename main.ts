// stocks-race-02: a session pullback bot for tokenised US stocks.
//
// The whole idea fits in one paragraph. The tape spends most of a 24-hour
// window drifting sideways with shallow dips, so this bot waits out the
// overnight hours, then buys the sharpest intraday dips inside the New York
// session, banks each winner at a fixed target, and cuts each loser at a
// fixed stop. While it has barely traded it also runs a smaller, faster
// churn next to the main entries, so a quiet morning still ends the day
// with enough round trips. If it somehow reaches the late afternoon without
// a single fill, it buys the strongest name once rather than finishing on
// zero. Every decision comes from the bars themselves: no clock, no
// randomness, no network, no files outside this repository. The same bars
// always produce the same orders.
//
// How the pieces fit together
//   * A trailing peak is the highest close of the last 15 minutes.
//     A dip is the close sitting that far below the peak, in basis points.
//   * A core entry needs the dip to hold for two bars in a row, so a
//     one-minute wick cannot trigger a buy by itself.
//   * The churn entries are looser: a smaller dip, confirmed by a single
//     bar, and up to two of them per minute.
//   * Exits are checked every bar for every open slot, before any new
//     entry is considered, so a position never survives its target or its
//     stop by more than a minute.
//   * Sizing is a fixed share of equity, capped by the cash on hand and by
//     the per-symbol weight room the harness reports.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10000n;

// ---------------------------------------------------------------------------
// One knob per behaviour. Retune the bot by editing this block alone; the
// logic below only reads from here.
// ---------------------------------------------------------------------------
const TUNE = {
  // Core pullback: dip under the trailing 15-bar high close, confirmed twice.
  lookbackBars: 15,
  confirmBars: 2,
  coreDipBps: 60,
  coreTargetBps: 130,
  coreStopBps: 80,
  coreSlots: 3,
  coreWeightBps: 3333,
  sessionFirstBar: 630,
  sessionLastBar: 1020,
  // Catch-up churn: while the book is quiet, trade smaller dips faster.
  sweepFirstBar: 720,
  sweepLastBar: 1300,
  sweepFilledCap: 16,
  sweepDipBps: 20,
  sweepTargetBps: 60,
  sweepHalfBps: 40,
  sweepStopBps: 80,
  sweepSlots: 4,
  sweepWeightBps: 2500,
  sweepBuysPerBar: 2,
  // Rescue: one buy of the strongest name, only if nothing ever filled.
  rescueBar: 1080,
  rescueLookbackBars: 60,
  // Risk: stop opening once this many round trips have closed.
  maxRoundTrips: 40,
  // How far above the latest close a fill may print before we refuse it.
  // Set to the whole scale: these pools never move that far in a minute,
  // and a refused fill would strand a slot reserved at decision time.
  slipBps: 10000,
};

// ---------------------------------------------------------------------------
// Per-symbol tape: the recent closes, plus the live dip readings
// derived from them after every bar.
// ---------------------------------------------------------------------------
interface Tape {
  closes: bigint[];
  coreDip: bigint;
  coreStreak: number;
  sweepDip: bigint;
  sweepStreak: number;
}

type SlotKind = 'core' | 'sweep' | 'rescue';

interface Slot {
  kind: SlotKind;
  entry: bigint;
  qty: bigint;
  halfDone: boolean;
  pending: boolean;
}

const tapes = new Map<string, Tape>();
const slots = new Map<string, Slot>();
let filledBuys = 0;
let roundTrips = 0;
let rescueDone = false;

// ---------------------------------------------------------------------------
// Small integer helpers. Prices live at each symbol's price_scale, so every
// comparison below is done in basis points on bigints, never on floats.
// ---------------------------------------------------------------------------

// How far the close sits below a peak, in bps. Zero when at or above it.
function dropBps(peak: bigint, close: bigint): bigint {
  if (close >= peak) return 0n;
  return ((peak - close) * BPS) / peak;
}

// Signed move from one price to another, in bps.
function moveBps(from: bigint, to: bigint): bigint {
  return ((to - from) * BPS) / from;
}

// Highest close of the last n bars on a tape.
function recentPeak(highs: bigint[], n: number): bigint {
  let peak = 0n;
  const start = Math.max(0, highs.length - n);
  for (let i = start; i < highs.length; i++) {
    const h = highs[i]!;
    if (h > peak) peak = h;
  }
  return peak;
}

// ---------------------------------------------------------------------------
// Bookkeeping: turn the fills of each batch into slots, then reconcile the
// slots against the account the harness reports. A slot that no longer has
// a position behind it has closed, which is one round trip done.
// ---------------------------------------------------------------------------

function foldFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status === 'rejected' && fill.side === 'buy') {
      const slot = slots.get(fill.symbol);
      if (slot !== undefined && slot.pending) slots.delete(fill.symbol);
      continue;
    }
    if (fill.status !== 'filled') continue;
    filledBuys += 1;
    if (fill.side !== 'buy') continue;
    const slot = slots.get(fill.symbol);
    if (slot !== undefined) {
      slot.pending = false;
      slot.qty = BigInt(fill.qty);
    } else {
      const kind: SlotKind = fill.client_id.startsWith('swp-')
        ? 'sweep'
        : fill.client_id.startsWith('rsc-')
          ? 'rescue'
          : 'core';
      slots.set(fill.symbol, {
        kind,
        entry: BigInt(fill.price),
        qty: BigInt(fill.qty),
        halfDone: false,
        pending: false,
      });
    }
  }
}

function syncSlots(state: BarsState): void {
  for (const [symbol, slot] of [...slots]) {
    if (slot.pending) continue;
    const held = state.positions.get(symbol);
    if (held === undefined) {
      slots.delete(symbol);
      roundTrips += 1;
    } else {
      slot.qty = held.qty;
    }
  }
}

// ---------------------------------------------------------------------------
// Tape update: append the bar, refresh the peak and both dip readings, and
// keep the running count of consecutive bars each dip has held.
// ---------------------------------------------------------------------------

function noteBar(symbol: string, close: bigint): void {
  let tape = tapes.get(symbol);
  if (tape === undefined) {
    tape = { closes: [], coreDip: 0n, coreStreak: 0, sweepDip: 0n, sweepStreak: 0 };
    tapes.set(symbol, tape);
  }
  tape.closes.push(close);
  const peak = recentPeak(tape.closes, TUNE.lookbackBars);
  tape.coreDip = dropBps(peak, close);
  tape.coreStreak = tape.coreDip >= BigInt(TUNE.coreDipBps) ? tape.coreStreak + 1 : 0;
  tape.sweepDip = dropBps(peak, close);
  tape.sweepStreak = tape.sweepDip >= BigInt(TUNE.sweepDipBps) ? tape.sweepStreak + 1 : 0;
}

// ---------------------------------------------------------------------------
// Exits: target first, then stop, then the churn half-take. A half-take
// sells half of what is held and marks the slot so it happens only once;
// the rest of the slot keeps the full target and stop.
// ---------------------------------------------------------------------------

function exitOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const [symbol, slot] of [...slots]) {
    if (slot.pending) continue;
    const close = state.close(symbol);
    const held = state.positions.get(symbol);
    if (close === null || held === undefined || held.qty === 0n) continue;
    const target = slot.kind === 'sweep' ? TUNE.sweepTargetBps : TUNE.coreTargetBps;
    const stop = slot.kind === 'sweep' ? TUNE.sweepStopBps : TUNE.coreStopBps;
    const move = moveBps(slot.entry, close);
    if (move >= BigInt(target)) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: TUNE.slipBps });
    } else if (move <= -BigInt(stop)) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: TUNE.slipBps });
    } else if (slot.kind === 'sweep' && !slot.halfDone && move >= BigInt(TUNE.sweepHalfBps)) {
      const half = held.qty / 2n;
      if (half > 0n && state.value(symbol, half, close) >= minNotional) {
        slot.halfDone = true;
        orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: TUNE.slipBps });
      }
    }
  }
  return orders;
}

// Reserve the slot the moment a buy is decided, priced at this bar's
// close: the exit levels are measured from the price the decision was
// taken at, not from the open the order later fills at.
function openSlot(state: BarsState, symbol: string, kind: SlotKind): void {
  const close = state.close(symbol);
  if (close === null) return;
  slots.set(symbol, { kind, entry: close, qty: 0n, halfDone: false, pending: true });
}

// ---------------------------------------------------------------------------
// Entries: one buy, sized as a share of equity and capped by the cash left
// for this reply and by the harness weight room. The client id is left to
// the shim, which hands out fresh ids; the slot itself is reserved by
// openSlot at decision time, so a fill only has to confirm it.
// ---------------------------------------------------------------------------

function buyFor(
  state: BarsState,
  symbol: string,
  weightBps: number,
  cashLeft: bigint,
): OrderInput | null {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let spend = (state.equity * BigInt(weightBps)) / BPS;
  const room = state.weightRoom(symbol);
  if (spend > room) spend = room;
  if (spend > cashLeft) spend = cashLeft;
  if (spend < minNotional) return null;
  return {
    side: 'buy',
    symbol,
    notional_quote_units: spend,
    max_slippage_bps: TUNE.slipBps,
  };
}

// Symbols with no open slot, no buy already decided this bar, and a dip
// that has held long enough — deepest dip first, ticker as the tiebreak.
function dipCandidates(state: BarsState, which: SlotKind, taken: Set<string>): { symbol: string; dip: bigint }[] {
  const out: { symbol: string; dip: bigint }[] = [];
  for (const symbol of state.symbols.keys()) {
    if (slots.has(symbol) || taken.has(symbol)) continue;
    const tape = tapes.get(symbol);
    const close = state.close(symbol);
    if (tape === undefined || close === null) continue;
    const dip = which === 'sweep' ? tape.sweepDip : tape.coreDip;
    const streak = which === 'sweep' ? tape.sweepStreak : tape.coreStreak;
    const need = TUNE.confirmBars;
    if (streak < need || dip < BigInt(which === 'sweep' ? TUNE.sweepDipBps : TUNE.coreDipBps)) continue;
    out.push({ symbol, dip });
  }
  out.sort((a, b) => {
    if (a.dip !== b.dip) return a.dip > b.dip ? -1 : 1;
    return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
  });
  return out;
}

function countHeld(kind: SlotKind): number {
  let n = 0;
  for (const slot of slots.values()) {
    if (kind === 'sweep' ? slot.kind === 'sweep' : slot.kind !== 'sweep') n += 1;
  }
  return n;
}

// ---------------------------------------------------------------------------
// One bar: fold the fills, refresh the tapes, manage exits, then consider
// entries in order — core, churn, rescue — while cash and slots allow.
// ---------------------------------------------------------------------------

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  foldFills(batch);
  syncSlots(state);
  for (const bar of batch.bars) noteBar(bar.symbol, BigInt(bar.c));

  const orders: OrderInput[] = [];
  if (state.warmingUp) return orders;

  orders.push(...exitOrders(state));
  if (roundTrips >= TUNE.maxRoundTrips) return orders;

  let cashLeft = state.cash;
  const taken = new Set<string>();

  // Core entries: inside the session, one buy per bar, deepest dip first.
  if (state.seq >= TUNE.sessionFirstBar && state.seq <= TUNE.sessionLastBar) {
    if (countHeld('core') < TUNE.coreSlots) {
      const pick = dipCandidates(state, 'core', taken)[0];
      if (pick !== undefined) {
        const order = buyFor(state, pick.symbol, TUNE.coreWeightBps, cashLeft);
        if (order !== null) {
          orders.push(order);
          openSlot(state, pick.symbol, 'core');
          taken.add(pick.symbol);
          cashLeft -= BigInt(order.notional_quote_units);
        }
      }
    }
  }

  // Churn entries: from mid-morning while the book is still quiet, up to
  // two buys a bar, each a quarter of equity.
  if (state.seq >= TUNE.sweepFirstBar && state.seq <= TUNE.sweepLastBar && filledBuys < TUNE.sweepFilledCap) {
    const room = TUNE.sweepSlots - countHeld('sweep');
    if (room > 0) {
      const picks = dipCandidates(state, 'sweep', taken);
      const n = Math.min(room, TUNE.sweepBuysPerBar, picks.length);
      for (let i = 0; i < n; i++) {
        const pick = picks[i]!;
        const order = buyFor(state, pick.symbol, TUNE.sweepWeightBps, cashLeft);
        if (order === null) continue;
        orders.push(order);
        openSlot(state, pick.symbol, 'sweep');
        taken.add(pick.symbol);
        cashLeft -= BigInt(order.notional_quote_units);
      }
    }
  }

  // Rescue: late afternoon, nothing ever filled — buy the strongest name
  // over the last hour once, at core size, rather than finish on zero.
  if (!rescueDone && state.seq === TUNE.rescueBar && filledBuys === 0) {
    rescueDone = true;
    let best: string | null = null;
    let bestMove: bigint | null = null;
    for (const symbol of state.symbols.keys()) {
      if (slots.has(symbol) || taken.has(symbol)) continue;
      const tape = tapes.get(symbol);
      const close = state.close(symbol);
      if (tape === undefined || close === null) continue;
      const count = tape.closes.length;
      if (count <= TUNE.rescueLookbackBars) continue;
      const old = tape.closes[count - 1 - TUNE.rescueLookbackBars]!;
      const move = moveBps(old, close);
      if (bestMove === null || move > bestMove) {
        best = symbol;
        bestMove = move;
      }
    }
    if (best !== null) {
      const order = buyFor(state, best, TUNE.coreWeightBps, cashLeft);
      if (order !== null) {
        orders.push(order);
        openSlot(state, best, 'rescue');
        taken.add(best);
        cashLeft -= BigInt(order.notional_quote_units);
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
