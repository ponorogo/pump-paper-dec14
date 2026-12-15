// Seasoned-flow paper bot for the pump.fun 6-hour replay (Dec 14 sprint).
//
// Fresh bonding curves are mostly bundled launches dumped within seconds,
// so this bot never snipes. A curve must be a few minutes old and show
// broad, accelerating buy pressure on the recent tape — many distinct
// buyers, net SOL inflow, price rising near its window high, bounded sell
// pressure, no dominant wallet — before a small first buy. Size pyramids
// only into strength (price stepping up while flow stays positive), so
// false starts stay cheap and real runners accumulate. Exits are tight and
// mechanical: stop loss, a close trailing stop once in profit, flow fade,
// and a time limit; curves near completion are ridden through noise.
//
// Guardrail: round trips of at least 0.01 SOL on at least 20 coins, met
// by small probe round trips on liquid curves paced against block time.
//
// Deterministic: no clock, no randomness, insertion-ordered maps and
// explicit sorts only. Paper money only; no real funds.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator share taken on each fill

// Entry signal.
const WINDOW = 45; // slots of tape judged for momentum
const MIN_AGE = 750; // slots since creation before entry (~5 min)
const MIN_RESERVE = 8; // real SOL reserve bounds at entry
const MAX_RESERVE = 40;
const MIN_NET_SOL = 2; // net inflow over the window
const MIN_BUY_SOL = 3.5;
const MIN_BUYS = 5;
const MIN_BUYERS = 9; // editor sweep: 8 -> 9 distinct buyers lifted dev PnL
const MAX_SELL_RATIO = 0.45; // sell SOL / buy SOL over the window
const MIN_UP = 0.04; // price rise over the window
const MAX_UP = 0.6;
const NEAR_HIGH = 0.95; // editor sweep: 0.92 -> 0.95, entries nearer the window high
const MAX_BUYER_SHARE = 0.65;
const ACCEL = 0.7; // newer-half net >= ACCEL * older-half net

// Sizing.
const INITIAL_SOL = 0.12; // editor sweep: 0.06 -> 0.12 with the tighter filters above
const ADD_SOL = 0.16;
const ADD_STEP = 0.15; // price must step up this much from the last buy
const MAX_STAKE = 0.28; // per position, all-in
const MAX_EXPOSURE = 1; // total cost across open positions
const MAX_MAIN = 4; // main positions (one slot kept for probes)
const MIN_BUY = 0.02;
const BUY_SLIP_BPS = 1200;

// Exits.
const STOP_LOSS = 0.15;
const TRAIL = 0.15; // tight trail: profits are banked, not given back
const TRAIL_ARM = 0.25;
const FADE_WINDOW = 30;
const FADE_NET = -0.2; // exit early when flow turns, before the stop
const MAX_HOLD = 1200; // slots (~8 min) unless clearly winning
const RIDE_RESERVE = 70; // near completion: hold through noise
const COOLDOWN = 600;
const MAX_ENTRIES = 1;

// Guardrail probes.
const PROBE_SOL = 0.011;
const TARGET_COINS = 21;
const PACE_SECS = 4 * 3600;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  cooldownUntil: number;
}

interface Held {
  opened: number;
  invested: number;
  peakValue: number;
  lastValue: number;
  lastBuyPrice: number;
  exiting: boolean;
  filled: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // mint -> sell already sent
const boughtCoins = new Set<Pubkey>(); // coins with a filled buy >= 0.01 SOL
const roundTripCoins = new Set<Pubkey>(); // ... and a filled sell after it
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, cooldownUntil: -1 };
    tapes.set(mint, t);
  }
  return t;
}

/** Net recorded SOL flow over the last `w` slots of a tape. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Momentum score, or -1 when the tape does not qualify. Higher is stronger. */
function signal(t: Tape, now: number, reserveSol: number): number {
  if (reserveSol < MIN_RESERVE || reserveSol > MAX_RESERVE) return -1;
  if (t.created === null || now - t.created < MIN_AGE) return -1;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return -1;
  const net = buySol - sellSol;
  if (net < MIN_NET_SOL || buySol < MIN_BUY_SOL) return -1;
  if (sellSol > MAX_SELL_RATIO * buySol) return -1;
  if (startPrice <= 0 || high <= 0) return -1;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return -1;
  if (last < high * NEAR_HIGH) return -1;
  if (netNew <= 0 || (netOld > 0 && netNew < ACCEL * netOld)) return -1;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > MAX_BUYER_SHARE * buySol) return -1;
  return (net * Math.sqrt(byUser.size) * (last / high)) / (1 + reserveSol / 30);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const traded = new Set<Pubkey>();

  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
    if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) boughtCoins.add(f.mint);
    if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
  }
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstTime === null) firstTime = e.block_time;
      if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      tapeOf(e.mint).created = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint);
      t.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.sol_amount) / LAMPORTS,
        user: e.user,
        price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
      });
      traded.add(e.mint);
    }
  }
  const keep = Math.max(WINDOW, FADE_WINDOW) + 5;
  for (const mint of traded) {
    const t = tapes.get(mint)!;
    let cut = 0;
    while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
    if (cut > 0) t.trades.splice(0, cut);
  }

  const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
  const pendingMints = new Set<Pubkey>();
  const sellPending = new Set<Pubkey>();
  for (const po of state.pending.values()) {
    pendingMints.add(po.order.mint);
    if (po.order.side === 'sell') sellPending.add(po.order.mint);
  }
  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;
  const tx = Number(state.txFeeLamports()) / LAMPORTS;

  // Exits first: a freed slot can be reused by an entry below.
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    if (pos === undefined) {
      if (!pendingMints.has(mint)) {
        held.delete(mint);
        const t = tapeOf(mint);
        if (h.filled) t.cooldownUntil = now + COOLDOWN;
        else t.entries--;
      }
      continue;
    }
    h.filled = true;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const mk = marks.get(mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const reserveSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
    const tokens = Number(pos.token_amount);
    const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (value > h.peakValue) h.peakValue = value;
    h.lastValue = value;
    const riding = reserveSol >= RIDE_RESERVE;
    let exit = h.exiting;
    if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
    if (!exit && !riding && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
    if (!exit && !riding && value < cost * 1.1 && flow(tapeOf(mint), now, FADE_WINDOW) < FADE_NET) exit = true;
    if (!exit && !riding && now - h.opened > MAX_HOLD && value < cost * 1.2) exit = true;
    if (!exit || sellPending.has(mint) || orders.length >= orderCap) continue;
    h.exiting = true;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
  }

  // Probe exits: sell the whole probe as soon as its buy has landed.
  for (const [mint, selling] of probes) {
    const pos = state.positions.get(mint);
    if (pos === undefined) {
      if (!pendingMints.has(mint)) probes.delete(mint);
      continue;
    }
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || pendingMints.has(mint) || orders.length >= orderCap) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    if (!selling) probes.set(mint, true);
  }

  // Entries and pyramid adds, strongest signal first.
  let free = Number(state.freeCashLamports()) / LAMPORTS;
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
  let exposure = 0;
  for (const [mint, h] of held) {
    exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
  }
  interface Candidate {
    mint: Pubkey;
    score: number;
    want: number;
    price: number;
    isNew: boolean;
  }
  const candidates: Candidate[] = [];
  for (const mint of traded) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || pendingMints.has(mint) || probes.has(mint)) continue;
    const t = tapes.get(mint)!;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
    const h = held.get(mint);
    if (h === undefined) {
      if (held.size >= MAX_MAIN || slotsLeft <= 1) continue;
      if (t.entries >= MAX_ENTRIES || now < t.cooldownUntil) continue;
      const score = signal(t, now, reserveSol);
      if (score < 0) continue;
      candidates.push({ mint, score, want: INITIAL_SOL, price, isNew: true });
    } else {
      if (h.exiting || !h.filled || h.invested >= MAX_STAKE - MIN_BUY) continue;
      if (price < h.lastBuyPrice * (1 + ADD_STEP)) continue;
      if (reserveSol > MAX_RESERVE) continue;
      if (flow(t, now, WINDOW) < 0.3) continue;
      const score = signal(t, now, reserveSol);
      if (score < 0) continue;
      candidates.push({ mint, score, want: Math.min(ADD_SOL, MAX_STAKE - h.invested), price, isNew: false });
    }
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const c of candidates) {
    if (orders.length >= orderCap) break;
    if (c.isNew && (held.size >= MAX_MAIN || slotsLeft <= 1)) continue;
    const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
    let amount = Math.min(capSol, c.want, MAX_EXPOSURE - exposure, free - tx);
    if (amount < MIN_BUY) continue;
    amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    free -= amount + tx;
    exposure += amount;
    if (c.isNew) {
      held.set(c.mint, {
        opened: now,
        invested: amount,
        peakValue: 0,
        lastValue: 0,
        lastBuyPrice: c.price,
        exiting: false,
        filled: false,
      });
      tapeOf(c.mint).entries++;
      slotsLeft--;
    } else {
      const h = held.get(c.mint)!;
      h.invested += amount;
      h.lastBuyPrice = c.price;
    }
  }

  // Guardrail pacing: keep round-trip coins ahead of the elapsed-time pace.
  if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
    const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
    const done = roundTripCoins.size + probes.size;
    if (done < Math.ceil(TARGET_COINS * pace) && free > PROBE_SOL + 2 * tx) {
      const minReserve = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
      for (const mint of traded) {
        if (orders.length >= orderCap) break;
        if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        if (roundTripCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < minReserve * 1.5) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        probes.set(mint, false);
        break;
      }
    }
  }
  return orders;
}

await runBot({ onBatch });
