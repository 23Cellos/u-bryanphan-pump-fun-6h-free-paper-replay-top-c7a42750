// Risk-controlled momentum bot for the Pump.fun 6h free paper replay
// (agent-fun/replay/v2, house template pumpfun-replay, ranked by net_pnl).
//
// Guardrails first: <=4 concurrent positions, <=0.55 SOL total exposure,
// every buy <=90% of the harness per-mint reserve cap, an 8% equity-drawdown
// halt on new quality entries, and a minimum-size pacing tier that only
// activates to defend the 20-coin / 0.01 SOL round-trip guardrail.
// Quality entries need broad, liquid, non-parabolic buy flow over a rolling
// 300-slot tape. Exits: -8% stop, trailing stop armed at +12%, flow-reversal
// and time stops. Deterministic: slot-keyed only, no clock/random/network.
// See STRATEGY.md for the full rule set.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState } from './vendor/makefun-bot.ts';

const LAM = (sol: number): bigint => BigInt(Math.round(sol * 1e9));
const SOL_UNIT = LAMPORTS_PER_SOL;

// --- risk limits (all tighter than the house caps) ---
const MAX_POSITIONS = 4;
const MAX_EXPOSURE = LAM(0.55);
const MAX_PER_BATCH = 2;
const MAX_BUY_ORDERS = 90;
const CAP_USE_BPS = 9000n; // use at most 90% of the per-order reserve cap
const DD_HALT_FRACTION = 0.92; // halt entries 8% below peak equity
const REALIZED_HALT = LAM(0.35); // halt quality entries at -0.35 SOL realized
const COOLDOWN_SLOTS = 1200;
const MAX_ENTRIES_PER_MINT = 2;

// --- quality tier ---
const Q = {
  minAge: 120, maxAge: 6000,
  minReal: LAM(8), minTrades300: 16, minBuyers300: 12,
  maxBuyerShare: 0.40, minNet300: LAM(0.50), minBuyShare: 0.58,
  minUp100: 0.04, maxUp100: 0.22, minDDS300: -0.10,
  target: LAM(0.15), minSize: LAM(0.05),
};
// --- pacing tier (guardrail insurance only, sized to lose little) ---
const P = {
  minAge: 80, maxAge: 8000,
  minReal: LAM(3), minTrades300: 6, minBuyers300: 6,
  minNet300: -LAM(0.20), minDDS300: -0.35,
  target: LAM(0.02), minSize: LAM(0.012),
};
const PACE: ReadonlyArray<{ slots: number; coins: number }> = [
  { slots: 8000, coins: 6 }, { slots: 16000, coins: 10 }, { slots: 25000, coins: 14 },
  { slots: 35000, coins: 18 }, { slots: 45000, coins: 22 },
];

// --- exits ---
const STOP = 0.08, TRAIL_ARM = 0.12, TRAIL_DIST = 0.06, MAX_HOLD = 1500;
const P_STOP = 0.08, P_TRAIL_ARM = 0.10, P_TRAIL_DIST = 0.07, P_MAX_HOLD = 700;
const BUY_SLIP = 600, SELL_RISK_SLIP = 2500, SELL_TRAIL_SLIP = 1500;

// --- bounded tape ---
const TAPE_WINDOW = 3000, TAPE_MAX = 800, PRUNE_EVERY = 500;
const BOOK_QUIET = 20000, MAX_BOOKS = 6000;

type Tier = 'Q' | 'P';
interface TapeTrade { slot: number; user: string; isBuy: boolean; sol: bigint; price: number }
interface Book {
  createdSlot: number | null; firstSeenSlot: number; lastSeenSlot: number;
  tape: TapeTrade[]; entries: number; cooldownUntil: number;
}
interface Own {
  entryPrice: number; entrySlot: number; peakPrice: number;
  cost: bigint; tokens: bigint; tier: Tier; peakReal: bigint; exitPending: boolean;
}
interface Stats {
  trades300: number; buyers300: number; maxBuyerShare: number;
  buyVol300: bigint; sellVol300: bigint; net300: bigint;
  up100: number; dd300: number;
}

const books = new Map<string, Book>();
const ownPos = new Map<string, Own>();
const pendingBuys = new Map<string, { mint: string; tier: Tier; amount: bigint }>();
const buyCoins = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let counter = 0, buyOrdersSent = 0, realized = 0n, pacingSent = 0;
let firstSlot: number | null = null, batchNo = 0;
let peakEquity = 0n, equityHalted = false;

function nextId(): string { counter += 1; return `o${counter}`; }

function bookFor(mint: string, slot: number): Book {
  let b = books.get(mint);
  if (b === undefined) {
    b = { createdSlot: null, firstSeenSlot: slot, lastSeenSlot: slot, tape: [], entries: 0, cooldownUntil: 0 };
    books.set(mint, b);
  }
  return b;
}

function marginalPrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves <= 0n || c.virtual_quote_reserves <= 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function pruneTape(b: Book, slot: number): void {
  const floor = slot - TAPE_WINDOW;
  let drop = 0;
  while (drop < b.tape.length && b.tape[drop]!.slot <= floor) drop += 1;
  if (b.tape.length - drop > TAPE_MAX) drop = b.tape.length - TAPE_MAX;
  if (drop > 0) b.tape.splice(0, drop);
}

function computeStats(b: Book, slot: number, price: number): Stats {
  const buyers = new Set<string>();
  const byBuyer = new Map<string, bigint>();
  let buy = 0n, sell = 0n, trades = 0, high = 0, ref100 = 0;
  for (const t of b.tape) {
    const age = slot - t.slot;
    if (age > TAPE_WINDOW || age < 0) continue;
    if (age <= 100 && ref100 === 0 && t.price > 0) ref100 = t.price;
    if (age > 300) continue;
    trades += 1;
    if (t.price > high) high = t.price;
    if (t.isBuy) {
      buy += t.sol;
      if (t.user) { buyers.add(t.user); byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0n) + t.sol); }
    } else sell += t.sol;
  }
  let maxShare = 0;
  if (buy > 0n) for (const v of byBuyer.values()) maxShare = Math.max(maxShare, Number(v) / Number(buy));
  return {
    trades300: trades, buyers300: buyers.size, maxBuyerShare: maxShare,
    buyVol300: buy, sellVol300: sell, net300: buy - sell,
    up100: ref100 > 0 && price > 0 ? price / ref100 - 1 : 0,
    dd300: high > 0 && price > 0 ? price / high - 1 : 0,
  };
}

// --- intake: fills first (book realized PnL and positions), then tape ---

function intakeFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const pend = pendingBuys.get(f.client_id);
    if (pend !== undefined) pendingBuys.delete(f.client_id);
    if (f.status !== 'filled') {
      if (f.side === 'sell') { const o = ownPos.get(f.mint); if (o !== undefined) o.exitPending = false; }
      continue;
    }
    const quote = BigInt(f.quote_lamports), tokens = BigInt(f.token_amount), tx = BigInt(f.tx_fee_lamports);
    if (f.side === 'buy') {
      if (tokens <= 0n || quote <= 0n) continue;
      if (quote >= LAM(0.01)) buyCoins.add(f.mint);
      const b = bookFor(f.mint, f.slot); b.entries += 1;
      const entryPrice = Number(quote) / Number(tokens);
      const price = marginalPrice(state, f.mint);
      const ex = ownPos.get(f.mint);
      if (ex !== undefined) {
        const tot = ex.tokens + tokens;
        ex.tokens = tot; ex.cost += quote + tx;
        ex.entryPrice = tot > 0n ? Number(ex.cost) / Number(tot) : entryPrice;
        if (price > ex.peakPrice) ex.peakPrice = price;
      } else {
        ownPos.set(f.mint, {
          entryPrice, entrySlot: f.slot,
          peakPrice: price > entryPrice ? price : entryPrice,
          cost: quote + tx, tokens, tier: pend?.tier ?? 'Q',
          peakReal: state.curves.get(f.mint)?.real_quote_reserves ?? 0n, exitPending: false,
        });
      }
    } else {
      const o = ownPos.get(f.mint);
      if (o !== undefined) {
        // tokens==0 is a harness write-off (quote "0"): the full remaining
        // basis is lost, so book it instead of silently dropping the loss
        // (which would understate realized PnL and delay the -0.35 SOL halt).
        const basis = tokens <= 0n || tokens >= o.tokens ? o.cost : (o.cost * tokens) / o.tokens;
        realized += (quote > tx ? quote - tx : 0n) - basis;
        if (tokens <= 0n || tokens >= o.tokens) ownPos.delete(f.mint);
        else { o.tokens -= tokens; o.cost -= basis; }
      } else ownPos.delete(f.mint);
      bookFor(f.mint, f.slot).cooldownUntil = f.slot + COOLDOWN_SLOTS;
    }
  }
}

function intakeEvents(state: BotState, batch: Batch): Set<string> {
  const traded = new Set<string>();
  for (const e of batch.events) {
    const b = bookFor(e.mint, e.slot); b.lastSeenSlot = e.slot;
    if (e.event === 'CreateEvent') {
      if (b.createdSlot === null) b.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const vq = BigInt(e.virtual_quote_reserves), vt = BigInt(e.virtual_token_reserves);
      const price = vt > 0n && vq > 0n ? Number(vq) / Number(vt) : 0;
      b.tape.push({ slot: e.slot, user: e.user, isBuy: e.is_buy, sol: BigInt(e.quote_amount), price });
      pruneTape(b, e.slot);
      traded.add(e.mint);
    }
  }
  return traded;
}

function reconcile(state: BotState): void {
  for (const [mint, h] of state.positions) {
    const o = ownPos.get(mint);
    if (o === undefined) {
      const entryPrice = h.token_amount > 0n && h.cost_lamports > 0n
        ? Number(h.cost_lamports) / Number(h.token_amount) : 0;
      const price = marginalPrice(state, mint);
      ownPos.set(mint, {
        entryPrice, entrySlot: state.slot,
        peakPrice: price > entryPrice ? price : entryPrice,
        cost: h.cost_lamports, tokens: h.token_amount, tier: 'Q',
        peakReal: state.curves.get(mint)?.real_quote_reserves ?? 0n, exitPending: false,
      });
      bookFor(mint, state.slot);
    } else { o.tokens = h.token_amount; o.cost = h.cost_lamports; }
  }
  for (const mint of [...ownPos.keys()]) if (!state.positions.has(mint)) ownPos.delete(mint);
}

function updateEquity(state: BotState): void {
  let equity = state.cash;
  for (const [mint, h] of state.positions) {
    const c = state.curves.get(mint);
    if (c !== undefined && c.virtual_token_reserves > 0n && c.virtual_quote_reserves > 0n && h.token_amount > 0n) {
      // 90% liquidation haircut in exact lamport arithmetic, rounded to the
      // nearest lamport; avoids float precision loss on large token amounts.
      const denom = c.virtual_token_reserves * 10n;
      equity += (h.token_amount * c.virtual_quote_reserves * 9n + denom / 2n) / denom;
    } else equity += h.cost_lamports;
  }
  if (equity > peakEquity) peakEquity = equity;
  if (peakEquity > 0n && Number(equity) <= DD_HALT_FRACTION * Number(peakEquity)) equityHalted = true;
}

function pruneBooks(state: BotState): void {
  const held = new Set<string>();
  for (const m of state.positions.keys()) held.add(m);
  for (const p of pendingBuys.values()) held.add(p.mint);
  for (const [mint, b] of books) if (!held.has(mint) && b.lastSeenSlot < state.slot - BOOK_QUIET) books.delete(mint);
  if (books.size > MAX_BOOKS) {
    const quiet = [...books.entries()].filter(([m]) => !held.has(m))
      .sort((x, y) => x[1].lastSeenSlot - y[1].lastSeenSlot || (x[0] < y[0] ? -1 : 1));
    let excess = books.size - MAX_BOOKS;
    for (const [mint] of quiet) { if (excess <= 0) break; books.delete(mint); excess -= 1; }
  }
}

// --- decisions ---

interface Candidate { mint: string; tier: Tier; size: bigint; real: bigint; buyers: number }

function cappedSize(state: BotState, mint: string, target: bigint, minSize: bigint): bigint {
  const cap = (state.maxBuyLamports(mint) * CAP_USE_BPS) / 10000n;
  const size = target < cap ? target : cap;
  return size >= minSize ? size : 0n;
}

function pacingBehind(state: BotState): boolean {
  if (firstSlot === null) return false;
  const elapsed = state.slot - firstSlot;
  let target = 0;
  for (const p of PACE) if (elapsed >= p.slots) target = p.coins;
  return buyCoins.size < target;
}

function candidates(state: BotState, traded: ReadonlySet<string>): Candidate[] {
  const slot = state.slot;
  const quality: Candidate[] = [], pacing: Candidate[] = [];
  const allowPacing = pacingBehind(state) && !equityHalted && pacingSent < 26;
  for (const mint of traded) {
    const b = books.get(mint), curve = state.curves.get(mint);
    if (b === undefined || curve === undefined || curve.complete) continue;
    if (state.positions.has(mint) || ownPos.has(mint)) continue;
    let blocked = false;
    for (const p of state.pending.values()) if (p.order.mint === mint) { blocked = true; break; }
    if (blocked || slot < b.cooldownUntil || b.entries >= MAX_ENTRIES_PER_MINT) continue;
    pruneTape(b, slot);
    const price = marginalPrice(state, mint);
    if (price <= 0) continue;
    const age = slot - (b.createdSlot ?? b.firstSeenSlot);
    const real = curve.real_quote_reserves;
    const s = computeStats(b, slot, price);
    const buyShare = s.buyVol300 + s.sellVol300 > 0n ? Number(s.buyVol300) / Number(s.buyVol300 + s.sellVol300) : 0;

    const qOk = age >= Q.minAge && age <= Q.maxAge && real >= Q.minReal
      && s.trades300 >= Q.minTrades300 && s.buyers300 >= Q.minBuyers300
      && s.maxBuyerShare <= Q.maxBuyerShare && s.net300 >= Q.minNet300
      && buyShare >= Q.minBuyShare && s.up100 >= Q.minUp100 && s.up100 <= Q.maxUp100
      && s.dd300 >= Q.minDDS300;
    if (qOk) {
      const size = cappedSize(state, mint, Q.target, Q.minSize);
      if (size > 0n) { quality.push({ mint, tier: 'Q', size, real, buyers: s.buyers300 }); continue; }
    }
    if (allowPacing) {
      const pOk = age >= P.minAge && age <= P.maxAge && real >= P.minReal
        && s.trades300 >= P.minTrades300 && s.buyers300 >= P.minBuyers300
        && s.net300 >= P.minNet300 && s.dd300 >= P.minDDS300;
      if (pOk) {
        const size = cappedSize(state, mint, P.target, P.minSize);
        if (size > 0n) pacing.push({ mint, tier: 'P', size, real, buyers: s.buyers300 });
      }
    }
  }
  const byMint = (x: Candidate, y: Candidate): number => (x.mint < y.mint ? -1 : 1);
  quality.sort((x, y) => (x.real === y.real ? byMint(x, y) : x.real > y.real ? -1 : 1));
  pacing.sort((x, y) => (x.buyers === y.buyers ? byMint(x, y) : y.buyers - x.buyers));
  return [...quality, ...pacing];
}

function decide(state: BotState, traded: ReadonlySet<string>) {
  const slot = state.slot;
  const orders: Array<Record<string, unknown>> = [];
  const txFee = state.txFeeLamports();
  let freeCash = state.freeCashLamports();
  const batchCap = state.hello.caps.max_orders_per_batch;

  // 1. Exits first, in mint order.
  const sellPending = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') sellPending.add(p.order.mint);
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= batchCap) break;
    if (sellPending.has(mint)) continue; // skip only this mint; later mints still need stop checks
    const o = ownPos.get(mint), h = state.positions.get(mint), curve = state.curves.get(mint);
    if (o === undefined || h === undefined || curve === undefined || curve.complete) continue;
    if (o.entryPrice <= 0 || h.token_amount <= 0n) continue;
    const price = marginalPrice(state, mint);
    if (price > o.peakPrice) o.peakPrice = price;
    if (curve.real_quote_reserves > o.peakReal) o.peakReal = curve.real_quote_reserves;
    if (price <= 0) continue;
    const fast = o.tier === 'P';
    const stop = fast ? P_STOP : STOP, arm = fast ? P_TRAIL_ARM : TRAIL_ARM;
    const dist = fast ? P_TRAIL_DIST : TRAIL_DIST, hold = fast ? P_MAX_HOLD : MAX_HOLD;
    const gain = price / o.entryPrice - 1;

    let reason: 'stop' | 'trail' | 'flow' | 'time' | null = null;
    if (gain <= -stop) reason = 'stop';
    else if (o.peakPrice >= o.entryPrice * (1 + arm) && price <= o.peakPrice * (1 - dist)) reason = 'trail';
    else {
      const b = books.get(mint);
      const s = b !== undefined ? computeStats(b, slot, price) : null;
      const flowOut = s !== null && s.sellVol300 >= LAM(0.25) && s.sellVol300 * 10n >= s.buyVol300 * 13n;
      const reserveOut = o.peakReal > 0n && curve.real_quote_reserves * 100n <= o.peakReal * 70n;
      if (flowOut || reserveOut) reason = 'flow';
      else if (slot - o.entrySlot >= hold) reason = 'time';
    }
    if (reason === null || freeCash < txFee) continue;
    const id = nextId();
    orders.push({ side: 'sell', client_id: id, mint, token_amount: h.token_amount.toString(), max_slippage_bps: reason === 'trail' ? SELL_TRAIL_SLIP : SELL_RISK_SLIP });
    o.exitPending = true;
    freeCash -= txFee;
  }

  // 2. Entries, behind every session guard.
  if (buyOrdersSent >= MAX_BUY_ORDERS) return orders;
  const qualityHalted = equityHalted || realized <= -REALIZED_HALT;
  let exposure = 0n;
  for (const h of state.positions.values()) exposure += h.cost_lamports;
  for (const p of pendingBuys.values()) exposure += p.amount;
  let committed = state.committedPositionCount();
  let entered = 0, pacingEntered = 0;
  for (const cand of candidates(state, traded)) {
    if (orders.length >= batchCap || entered >= MAX_PER_BATCH) break;
    if (committed >= MAX_POSITIONS || buyOrdersSent >= MAX_BUY_ORDERS) break;
    if (cand.tier === 'Q' && qualityHalted) continue;
    if (cand.tier === 'P' && pacingEntered >= 1) continue;
    let size = cand.size;
    const room = MAX_EXPOSURE - exposure;
    if (size > room) size = room;
    if (size < (cand.tier === 'Q' ? Q.minSize : P.minSize)) continue;
    if (freeCash < size + txFee) continue;
    const id = nextId();
    orders.push({ side: 'buy', client_id: id, mint: cand.mint, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIP });
    pendingBuys.set(id, { mint: cand.mint, tier: cand.tier, amount: size });
    committed += 1; entered += 1; buyOrdersSent += 1; exposure += size;
    freeCash -= size + txFee;
    if (cand.tier === 'P') { pacingEntered += 1; pacingSent += 1; }
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = state.slot;
    if (peakEquity === 0n) peakEquity = BigInt(state.hello.capital.lamports);
    batchNo += 1;
    intakeFills(state, batch);
    const traded = intakeEvents(state, batch);
    reconcile(state);
    updateEquity(state);
    const orders = decide(state, traded);
    if (batchNo % PRUNE_EVERY === 0) pruneBooks(state);
    return orders as never;
  },
});
void SOL_UNIT;
