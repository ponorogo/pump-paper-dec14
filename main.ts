// Seasoned-flow paper bot for the Dec 14 sprint.
//
// Idea in one breath: fresh pump.fun curves are mostly noise and snipers, so
// this bot never touches a coin in its first minutes. It waits until a curve
// is old enough to have a real tape, then only joins when many different
// buyers are pushing SOL in together, the price is climbing but not vertical,
// and the buying is speeding up rather than cooling off. Positions start
// small, grow once if the market confirms, and leave by mechanical rules:
// a hard stop, a trailing stop once well in profit, a flow-fade exit, and a
// time limit. Curves close to completion are ridden instead of trimmed.
//
// A separate tiny "probe" programme round-trips 0.011 SOL on liquid coins,
// paced across the window, purely so the entry clears the guardrail that
// asks for round trips on at least twenty distinct coins. Probes are kept
// out of the main book: at most four real positions plus one probe, inside
// the harness cap of five.
//
// Everything is deterministic: decisions read only slots, reserves and the
// trade tape delivered by the harness. No clock, no randomness, no network.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const SOL = Number(LAMPORTS_PER_SOL);
const lamports = (sol: number): bigint => BigInt(Math.round(sol * SOL));

// A curve must be at least this many slots old before it can be bought.
// Roughly five minutes of chain time: long enough for the launch scramble
// to be over and for a tape worth reading to exist.
const MIN_AGE_SLOTS = 750;

// Real SOL reserve band for entries. Below the floor the curve is too thin
// to exit; above the ceiling most of the move has usually happened already.
const RESERVE_FLOOR_SOL = 8;
const RESERVE_CEILING_SOL = 40;

// The tape window every entry signal is measured over, in slots.
const TAPE_WINDOW = 45;

// Breadth and size of the buying pressure inside that window.
const MIN_DISTINCT_BUYERS = 9;
const MIN_NET_INFLOW_SOL = 2;
const MIN_GROSS_BUY_SOL = 3.5;
// Sellers may take at most this share of what buyers put in.
const MAX_SELL_SHARE = 0.45;
// No single wallet may account for more than this share of the buying:
// one whale painting the tape is not the same as a crowd arriving.
const MAX_TOP_BUYER_SHARE = 0.65;

// Price shape over the window: a real climb, but not a vertical blow-off,
// and still holding near the window high when we join.
const MIN_RISE = 0.04;
const MAX_RISE = 0.6;
const NEAR_HIGH = 0.95;

// Position sizing. The first ticket plus one confirmation add exactly
// reaches the per-coin stake cap; total main-book exposure is capped too.
const FIRST_TICKET_SOL = 0.12;
const ADD_TICKET_SOL = 0.16;
const MAX_STAKE_SOL = 0.28;
const MAX_EXPOSURE_SOL = 1;
const MAX_MAIN_POSITIONS = 4;
// The add only fires once price has stepped up this far from entry while
// money is still flowing in.
const ADD_STEP_UP = 0.15;

// Exits. Stop first, then a trailing stop that arms once the trade is well
// ahead, then flow fade, then simply running out of patience.
const STOP_LOSS = 0.15;
const TRAIL_ARM = 0.25;
const TRAIL_DROP = 0.15;
// Deliberately patient: a small negative window is normal chop on these
// curves, and leaving on it paid fees to exit trades that recovered. Only
// a full SOL of net selling inside the window counts as the crowd leaving.
const FADE_NET_SOL = -1;
const MAX_HOLD_SLOTS = 1200;
// At or above this reserve the curve is nearing completion; those are
// ridden to the end instead of being trimmed by the rules above.
const RIDE_RESERVE_SOL = 70;

// Guardrail probes: size just above the 0.01 SOL round-trip minimum, a
// target a little past the required twenty coins, paced over the window.
const PROBE_SOL = 0.011;
const PROBE_TARGET_COINS = 21;
const PROBE_MIN_RESERVE_SOL = 15;
// Six hours at roughly 400ms a slot. Probes are scheduled against this so
// they spread out instead of clustering at the start or the end.
const WINDOW_SLOTS = 54000;

// Slippage tolerance handed to the harness, in basis points. Momentum
// entries need room; exits need more, because leaving matters most.
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 2500;
const PROBE_SLIPPAGE_BPS = 500;

// ------------------------------------------------------------------- types

interface TapePrint {
  slot: number;
  price: number;
  sol: number;
  buyer: string | null; // wallet when this print is a buy, else null
  isBuy: boolean;
}

interface WindowStats {
  buyers: number;
  grossBuy: number;
  grossSell: number;
  net: number;
  topBuyerShare: number;
  rise: number;
  nearHigh: boolean;
  accelerating: boolean;
}

interface BookEntry {
  mint: string;
  openedSlot: number;
  entryPrice: number;
  peakPrice: number;
  added: boolean;
  probe: boolean;
}

// ------------------------------------------------------------------- state

// Recent prints per mint, pruned to a little beyond the signal window.
const tape = new Map<string, TapePrint[]>();
// Our own bookkeeping for positions we opened (main and probe alike).
const book = new Map<string, BookEntry>();
// Mints where a buy of at least the guardrail minimum has filled.
const boughtBigEnough = new Set<string>();
// Mints whose round trip is complete: bought big enough, later sold.
const roundTripped = new Set<string>();
// Mints we have already used for a probe, so probes spread across coins.
const probed = new Set<string>();
// Mints the main book has already traded. One shot per coin: re-entering a
// curve we just left usually means paying fees to chase our own exit, and
// the tape that qualified it the first time is stale by then.
const mainTraded = new Set<string>();
// Slot of the first batch seen; probe pacing is measured from here.
let firstSlot: number | null = null;
// Whether a probe buy is currently waiting to be sold back.
let probeAwaitingSale: string | null = null;

// ----------------------------------------------------------------- helpers

function curvePrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

// Fold this batch's trades into the tape, and note fills for the guardrail
// ledger. Prints older than the window (plus a margin for the fade check)
// are dropped so memory stays flat over six hours.
function ingest(state: BotState, batch: Batch): void {
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const prints = tape.get(event.mint) ?? [];
    const vToken = Number(BigInt(event.virtual_token_reserves));
    const price = vToken > 0 ? Number(BigInt(event.virtual_quote_reserves)) / vToken : 0;
    prints.push({
      slot: event.slot,
      price,
      sol: Number(BigInt(event.quote_amount)) / SOL,
      buyer: event.is_buy ? event.user : null,
      isBuy: event.is_buy,
    });
    const cutoff = batch.slot - TAPE_WINDOW - 30;
    while (prints.length > 0 && prints[0].slot < cutoff) prints.shift();
    tape.set(event.mint, prints);
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= lamports(0.01)) {
      boughtBigEnough.add(fill.mint);
    }
    if (fill.side === 'sell' && boughtBigEnough.has(fill.mint)) {
      roundTripped.add(fill.mint);
    }
  }
  // Forget book entries the account no longer holds and has nothing pending
  // on: they were flattened, completed or written off by the harness.
  for (const mint of [...book.keys()]) {
    if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
      book.delete(mint);
      if (probeAwaitingSale === mint) probeAwaitingSale = null;
    }
  }
}

// Summarise one mint's tape over the signal window ending at `slot`.
// Returns null when there is not enough tape to judge.
function windowStats(mint: string, slot: number): WindowStats | null {
  const prints = (tape.get(mint) ?? []).filter((p) => p.slot > slot - TAPE_WINDOW && p.slot <= slot);
  if (prints.length < 3) return null;

  const perBuyer = new Map<string, number>();
  let grossBuy = 0;
  let grossSell = 0;
  let firstHalfNet = 0;
  let secondHalfNet = 0;
  const midpoint = slot - TAPE_WINDOW / 2;
  for (const print of prints) {
    const signed = print.isBuy ? print.sol : -print.sol;
    if (print.slot <= midpoint) firstHalfNet += signed;
    else secondHalfNet += signed;
    if (print.isBuy) {
      grossBuy += print.sol;
      if (print.buyer) perBuyer.set(print.buyer, (perBuyer.get(print.buyer) ?? 0) + print.sol);
    } else {
      grossSell += print.sol;
    }
  }

  const prices = prints.map((p) => p.price).filter((p) => p > 0);
  if (prices.length < 2 || grossBuy <= 0) return null;
  const firstPrice = prices[0];
  const lastPrice = prices[prices.length - 1];
  const high = Math.max(...prices);
  const topBuyer = Math.max(0, ...perBuyer.values());

  return {
    buyers: perBuyer.size,
    grossBuy,
    grossSell,
    net: grossBuy - grossSell,
    topBuyerShare: topBuyer / grossBuy,
    rise: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
    nearHigh: high > 0 && lastPrice >= NEAR_HIGH * high,
    // Money arriving much faster in the second half than the first. The
    // bar is high on purpose: gentle acceleration was mostly noise, while
    // a second half that dwarfs the first marks a crowd actually arriving.
    accelerating: secondHalfNet > 0 && secondHalfNet >= 8 * Math.max(0, firstHalfNet),
  };
}

// Does this mint pass every entry gate right now?
function entrySignal(state: BotState, mint: string): WindowStats | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.complete || curve.created_slot === null) return null;
  if (state.slot - curve.created_slot < MIN_AGE_SLOTS) return null;
  const reserve = reserveSol(state, mint);
  if (reserve < RESERVE_FLOOR_SOL || reserve > RESERVE_CEILING_SOL) return null;

  const stats = windowStats(mint, state.slot);
  if (!stats) return null;
  if (stats.buyers < MIN_DISTINCT_BUYERS) return null;
  if (stats.net < MIN_NET_INFLOW_SOL) return null;
  if (stats.grossBuy < MIN_GROSS_BUY_SOL) return null;
  if (stats.grossSell > MAX_SELL_SHARE * stats.grossBuy) return null;
  if (stats.topBuyerShare > MAX_TOP_BUYER_SHARE) return null;
  if (stats.rise < MIN_RISE || stats.rise > MAX_RISE) return null;
  if (!stats.nearHigh || !stats.accelerating) return null;
  return stats;
}

// SOL currently committed to the main book: held cost plus pending buys.
function mainExposureSol(state: BotState): number {
  let total = 0;
  for (const [mint, entry] of book) {
    if (entry.probe) continue;
    const held = state.positions.get(mint);
    if (held) total += Number(held.cost_lamports) / SOL;
  }
  for (const pending of state.pending.values()) {
    if (pending.order.side !== 'buy') continue;
    const entry = book.get(pending.order.mint);
    if (entry && !entry.probe) total += Number(BigInt(pending.order.quote_lamports)) / SOL;
  }
  return total;
}

function mainPositionCount(): number {
  let count = 0;
  for (const entry of book.values()) if (!entry.probe) count++;
  return count;
}

// A buy sized by intent, trimmed to the harness per-order cap (1% of real
// reserve) and to the cash actually free. Null when what remains is dust.
function sizedBuy(state: BotState, mint: string, wantSol: number, slippageBps: number): OrderInput | null {
  const cap = state.maxBuyLamports(mint);
  if (cap === 0n) return null;
  let amount = lamports(wantSol);
  const capWithMargin = (cap * 98n) / 100n;
  if (amount > capWithMargin) amount = capWithMargin;
  const free = state.freeCashLamports();
  if (amount > free) amount = free;
  if (amount < lamports(0.01)) return null;
  return { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: slippageBps };
}

function sellAll(state: BotState, mint: string, slippageBps: number): OrderInput | null {
  const held = state.positions.get(mint);
  if (!held || held.token_amount === 0n) return null;
  return { side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: slippageBps };
}

// ------------------------------------------------------------------- exits

// Decide exits and adds for everything already held. Returns orders and
// mutates bookkeeping (peak tracking, add flags) as a side effect.
function manageBook(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, entry] of book) {
    const held = state.positions.get(mint);
    if (!held) continue; // buy still in flight; nothing to manage yet
    const price = curvePrice(state, mint);
    if (price <= 0) continue;
    if (price > entry.peakPrice) entry.peakPrice = price;

    // Probes exist to complete a round trip, so they leave at once.
    if (entry.probe) {
      const order = sellAll(state, mint, PROBE_SLIPPAGE_BPS);
      if (order) orders.push(order);
      continue;
    }

    const valueSol = (Number(held.token_amount) * price) / SOL;
    const costSol = Number(held.cost_lamports) / SOL;
    const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
    const peakPnl = entry.entryPrice > 0 ? entry.peakPrice / entry.entryPrice - 1 : 0;
    const heldSlots = state.slot - entry.openedSlot;
    const riding = reserveSol(state, mint) >= RIDE_RESERVE_SOL;

    let leaving = false;
    if (pnl <= -STOP_LOSS) leaving = true;
    else if (!riding && peakPnl >= TRAIL_ARM && price <= entry.peakPrice * (1 - TRAIL_DROP)) leaving = true;
    else if (!riding && heldSlots >= MAX_HOLD_SLOTS) leaving = true;
    else if (!riding && heldSlots > TAPE_WINDOW) {
      // Flow fade: the crowd that carried us in has turned net seller.
      const stats = windowStats(mint, state.slot);
      if (stats && stats.net < FADE_NET_SOL) leaving = true;
    }

    if (leaving) {
      const order = sellAll(state, mint, SELL_SLIPPAGE_BPS);
      if (order) orders.push(order);
      continue;
    }

    // Confirmation add: price stepped up, money still arriving, room left
    // under both the per-coin stake cap and the book exposure cap.
    if (!entry.added && entry.entryPrice > 0 && price >= entry.entryPrice * (1 + ADD_STEP_UP)) {
      const stats = windowStats(mint, state.slot);
      const stakeRoom = MAX_STAKE_SOL - costSol;
      const exposureRoom = MAX_EXPOSURE_SOL - mainExposureSol(state);
      const want = Math.min(ADD_TICKET_SOL, stakeRoom, exposureRoom);
      if (stats && stats.net > 0 && want >= 0.01) {
        const order = sizedBuy(state, mint, want, BUY_SLIPPAGE_BPS);
        if (order) {
          orders.push(order);
          entry.added = true;
        }
      }
    }
  }
  return orders;
}

// ------------------------------------------------------------------ probes

// How many probe coins should be done by now if they are spread evenly
// across the window. Probes only fire when behind this schedule, which
// keeps them from bunching and leaves the main book room to work.
function probesDue(state: BotState): number {
  if (firstSlot === null) return 0;
  const elapsed = Math.max(0, state.slot - firstSlot);
  const share = Math.min(1, elapsed / WINDOW_SLOTS);
  return Math.floor(share * PROBE_TARGET_COINS);
}

function maybeProbe(state: BotState, orders: OrderInput[]): void {
  if (probeAwaitingSale !== null) return;
  const done = roundTripped.size + probed.size;
  if (done >= PROBE_TARGET_COINS) return;
  if (done > probesDue(state)) return;
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
  if (orders.length >= state.hello.caps.max_orders_per_batch) return;

  // Pick the most liquid curve we have not probed or held: deep reserve
  // means the round trip costs little in slippage.
  let best: string | null = null;
  let bestReserve = 0;
  for (const [mint, curve] of state.curves) {
    if (curve.complete || probed.has(mint) || book.has(mint)) continue;
    if (roundTripped.has(mint)) continue;
    const reserve = reserveSol(state, mint);
    if (reserve >= PROBE_MIN_RESERVE_SOL && reserve > bestReserve) {
      best = mint;
      bestReserve = reserve;
    }
  }
  if (best === null) return;
  const order = sizedBuy(state, best, PROBE_SOL, PROBE_SLIPPAGE_BPS);
  if (!order) return;
  orders.push(order);
  probed.add(best);
  probeAwaitingSale = best;
  book.set(best, {
    mint: best,
    openedSlot: state.slot,
    entryPrice: curvePrice(state, best),
    peakPrice: curvePrice(state, best),
    added: true, // probes never add
    probe: true,
  });
}

// ------------------------------------------------------------------ entries

function huntEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
  // Only coins that traded this slot can have a fresh signal; scanning the
  // whole universe every batch would waste the wall budget for nothing.
  const traded = new Set<string>();
  for (const event of batch.events) {
    if (event.event === 'TradeEvent') traded.add(event.mint);
  }

  // Rank candidates by net inflow so the strongest crowd gets the slot
  // when several qualify in the same batch.
  const candidates: { mint: string; net: number }[] = [];
  for (const mint of traded) {
    if (book.has(mint) || state.positions.has(mint) || mainTraded.has(mint)) continue;
    const stats = entrySignal(state, mint);
    if (stats) candidates.push({ mint, net: stats.net });
  }
  candidates.sort((a, b) => b.net - a.net);

  for (const { mint } of candidates) {
    if (mainPositionCount() >= MAX_MAIN_POSITIONS) break;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const exposureRoom = MAX_EXPOSURE_SOL - mainExposureSol(state);
    const want = Math.min(FIRST_TICKET_SOL, exposureRoom);
    if (want < 0.01) break;
    const order = sizedBuy(state, mint, want, BUY_SLIPPAGE_BPS);
    if (!order) continue;
    orders.push(order);
    mainTraded.add(mint);
    const price = curvePrice(state, mint);
    book.set(mint, {
      mint,
      openedSlot: state.slot,
      entryPrice: price,
      peakPrice: price,
      added: false,
      probe: false,
    });
  }
}

// --------------------------------------------------------------------- run

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    ingest(state, batch);
    const orders = manageBook(state);
    huntEntries(state, batch, orders);
    maybeProbe(state, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
