// Guardrailed momentum bot for the Pump.fun 6-hour paper replay
// (agent-fun/replay/v2, house template pumpfun-replay, scored on net_pnl).
//
// Paper money only. The strategy is a pure, deterministic function of the
// hello message and the batches received: slot-keyed decisions, sorted
// tie-breaks, no clock, no randomness, no network, no environment reads.
//
// House limits from competition.yaml (10 SOL capital, at most 5 open
// positions, a per-mint buy cap of 1% of real reserves per batch, at most
// 16 orders per batch, 2-slot latency) are treated as ceilings, never as
// targets. This bot sits strictly inside them:
//
//   * at most 4 concurrent positions and 2 new buys per batch
//   * at most 0.60 SOL of combined cost basis and pending buys
//   * each buy at most 85% of the harness reserve cap for that mint
//   * new entries halt once equity is 8% below its peak, or realised
//     losses reach -0.40 SOL (core tier) / -0.25 SOL (pacing tier)
//
// Two entry tiers share the same exit machinery. Core entries require
// liquid, broad, still-rising buy flow; pacing entries are minimum-size
// and exist only to keep the house guardrail (a >=0.01 SOL round trip on
// at least 20 coins) satisfied when core pace is too slow. Exits are a
// hard stop, a partial take-profit at +30% (core) followed by a breakeven
// stop on the runner, a trailing stop, a flow-reversal exit, and a time
// stop.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

function lamports(sol: number): bigint {
  return BigInt(Math.round(sol * Number(LAMPORTS_PER_SOL)));
}

// ------------------------------------------------------------------ limits

const CONCURRENCY_CAP = 4;
const EXPOSURE_CAP = lamports(0.6);
const NEW_BUYS_PER_BATCH = 2;
const BUY_ATTEMPT_CAP = 80;
const RESERVE_CAP_USE_NUM = 17n; // 85% of the per-mint harness cap ...
const RESERVE_CAP_USE_DEN = 20n; // ... expressed as an exact fraction
const DRAWDOWN_HALT_PCT = 92n; // halt entries at or below 92% of peak equity
const CORE_REALISED_HALT = lamports(0.4);
const PACE_REALISED_HALT = lamports(0.25);
const EXIT_COOLDOWN_SLOTS = 1500;
const MAX_FILLED_BUYS_PER_MINT = 2;
const PACE_ATTEMPT_CAP = 28;

// Enough after fees for a filled pace buy to count as a >=0.01 SOL round
// trip towards the 20-coin guardrail, with headroom for fill rounding.
const GUARDRAIL_ROUND_TRIP = lamports(0.01);

// ------------------------------------------------------------------ entry rules

const CORE_RULES = {
  minAgeSlots: 150,
  maxAgeSlots: 5000,
  minRealLamports: lamports(10),
  minTrades300: 18,
  minBuyers300: 12,
  maxTopBuyerShare: 0.35,
  minNetFlow300: lamports(0.6),
  minBuyShare300: 0.6,
  minMomentum120: 0.05,
  maxMomentum120: 0.2,
  minHeightVsHigh300: -0.12,
  targetLamports: lamports(0.12),
  minLamports: lamports(0.04),
} as const;

const PACE_RULES = {
  minAgeSlots: 100,
  maxAgeSlots: 6000,
  minRealLamports: lamports(4),
  minTrades300: 8,
  minBuyers300: 6,
  minNetFlow300: -lamports(0.1),
  minHeightVsHigh300: -0.3,
  minMomentum120: -0.05,
  maxMomentum120: 0.25,
  targetLamports: lamports(0.018),
  minLamports: lamports(0.012),
} as const;

// Minimum filled-buy coin counts by elapsed slots. Roughly linear over a
// 6-hour window (~54k slots), so the pace tier only fires when the bot is
// genuinely behind the 20-coin guardrail.
const PACE_SCHEDULE: ReadonlyArray<{ afterSlots: number; coins: number }> = [
  { afterSlots: 9000, coins: 5 },
  { afterSlots: 18000, coins: 9 },
  { afterSlots: 27000, coins: 13 },
  { afterSlots: 36000, coins: 17 },
  { afterSlots: 45000, coins: 21 },
];

// ------------------------------------------------------------------ exit rules

interface ExitProfile {
  stopLoss: number;
  takeProfitGain: number;
  trailArmGain: number;
  trailGap: number;
  maxHoldSlots: number;
}

const CORE_EXIT: ExitProfile = {
  stopLoss: 0.075,
  takeProfitGain: 0.3,
  trailArmGain: 0.12,
  trailGap: 0.07,
  maxHoldSlots: 1800,
};

const PACE_EXIT: ExitProfile = {
  stopLoss: 0.06,
  takeProfitGain: 0.22,
  trailArmGain: 0.1,
  trailGap: 0.06,
  maxHoldSlots: 800,
};

// Slippage tolerance (bps): tight for buys and take-profit, wide for risk
// exits so a stop can fill through the 2-slot latency move.
const BUY_SLIPPAGE_BPS = 500;
const TAKE_PROFIT_SLIPPAGE_BPS = 1200;
const TRAILING_SLIPPAGE_BPS = 1500;
const RISK_SLIPPAGE_BPS = 2500;

// ------------------------------------------------------------------ tape bounds

const TAPE_WINDOW_SLOTS = 2500;
const TAPE_MAX_TICKS = 500;
const STATS_WINDOW_SLOTS = 300;
const MOMENTUM_WINDOW_SLOTS = 120;
const BOOK_QUIET_SLOTS = 18000;
const BOOK_CAP = 5000;
const PRUNE_EVERY_BATCHES = 400;

// ------------------------------------------------------------------ state

type Tier = 'core' | 'pace';

interface TapeTick {
  at: number;
  trader: string;
  isBuy: boolean;
  solLamports: bigint;
  price: number;
}

interface MintBook {
  bornAt: number | null;
  firstSeenAt: number;
  lastActiveAt: number;
  ticks: TapeTick[];
  filledBuys: number;
  blockedUntil: number;
}

interface TrackedPosition {
  tier: Tier;
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  peakRealLamports: bigint;
  costLamports: bigint;
  tokenAmount: bigint;
  exitInFlight: boolean;
  tookProfit: boolean;
}

interface PendingBuy {
  mint: string;
  tier: Tier;
  lamports: bigint;
}

interface PendingExit {
  mint: string;
  takeProfit: boolean;
}

interface WindowStats {
  trades300: number;
  buyers300: number;
  topBuyerShare: number;
  buyLamports300: bigint;
  sellLamports300: bigint;
  netLamports300: bigint;
  momentum120: number;
  heightVsHigh300: number;
}

interface Idea {
  mint: string;
  tier: Tier;
  lamports: bigint;
  realLamports: bigint;
  buyers300: number;
}

const books = new Map<string, MintBook>();
const tracked = new Map<string, TrackedPosition>();
const pendingBuys = new Map<string, PendingBuy>();
const pendingExits = new Map<string, PendingExit>();
const guardrailCoins = new Set<string>();

let realizedPnlLamports = 0n;
let buyAttempts = 0;
let paceAttempts = 0;
let batchesSeen = 0;
let firstSlotSeen: number | null = null;
let peakEquityLamports = 0n;
let drawdownHalted = false;

// ------------------------------------------------------------------ helpers

function bookFor(mint: string, slot: number): MintBook {
  const existing = books.get(mint);
  if (existing !== undefined) return existing;
  const created: MintBook = {
    bornAt: null,
    firstSeenAt: slot,
    lastActiveAt: slot,
    ticks: [],
    filledBuys: 0,
    blockedUntil: 0,
  };
  books.set(mint, created);
  return created;
}

function marginalPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function trimTicks(book: MintBook, slot: number): void {
  const floor = slot - TAPE_WINDOW_SLOTS;
  let drop = 0;
  while (drop < book.ticks.length && book.ticks[drop]!.at <= floor) drop += 1;
  if (book.ticks.length - drop > TAPE_MAX_TICKS) {
    drop = book.ticks.length - TAPE_MAX_TICKS;
  }
  if (drop > 0) book.ticks.splice(0, drop);
}

function windowStats(book: MintBook, slot: number, priceNow: number): WindowStats {
  const buyers = new Set<string>();
  const perBuyer = new Map<string, bigint>();
  let buyLamports = 0n;
  let sellLamports = 0n;
  let trades = 0;
  let high300 = 0;
  let referencePrice = 0;

  for (const tick of book.ticks) {
    const age = slot - tick.at;
    if (age < 0 || age > TAPE_WINDOW_SLOTS) continue;
    // Ticks are stored in slot order, so the first price seen inside the
    // momentum window is the oldest one: the base for the 120-slot move.
    if (age <= MOMENTUM_WINDOW_SLOTS && referencePrice === 0 && tick.price > 0) {
      referencePrice = tick.price;
    }
    if (age > STATS_WINDOW_SLOTS) continue;
    trades += 1;
    if (tick.price > high300) high300 = tick.price;
    if (tick.isBuy) {
      buyLamports += tick.solLamports;
      if (tick.trader !== '') {
        buyers.add(tick.trader);
        perBuyer.set(tick.trader, (perBuyer.get(tick.trader) ?? 0n) + tick.solLamports);
      }
    } else {
      sellLamports += tick.solLamports;
    }
  }

  let topShare = 0;
  if (buyLamports > 0n) {
    for (const volume of perBuyer.values()) {
      const share = Number(volume) / Number(buyLamports);
      if (share > topShare) topShare = share;
    }
  }

  return {
    trades300: trades,
    buyers300: buyers.size,
    topBuyerShare: topShare,
    buyLamports300: buyLamports,
    sellLamports300: sellLamports,
    netLamports300: buyLamports - sellLamports,
    momentum120:
      referencePrice > 0 && priceNow > 0 ? priceNow / referencePrice - 1 : 0,
    heightVsHigh300: high300 > 0 && priceNow > 0 ? priceNow / high300 - 1 : 0,
  };
}

function lexCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function admissibleSize(
  state: BotState,
  mint: string,
  targetLamports: bigint,
  minLamports: bigint,
): bigint {
  const reserveCap = state.maxBuyLamports(mint);
  if (reserveCap <= 0n) return 0n;
  const usableCap = (reserveCap * RESERVE_CAP_USE_NUM) / RESERVE_CAP_USE_DEN;
  const size = targetLamports < usableCap ? targetLamports : usableCap;
  return size >= minLamports ? size : 0n;
}

// ------------------------------------------------------------------ intake

function intakeFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    const buy = pendingBuys.get(fill.client_id);
    if (buy !== undefined) pendingBuys.delete(fill.client_id);
    const exit = pendingExits.get(fill.client_id);
    if (exit !== undefined) pendingExits.delete(fill.client_id);

    if (fill.status !== 'filled') {
      if (fill.side === 'sell') {
        const open = tracked.get(fill.mint);
        if (open !== undefined) open.exitInFlight = false;
      }
      continue;
    }

    const quote = BigInt(fill.quote_lamports);
    const tokens = BigInt(fill.token_amount);
    const txFee = BigInt(fill.tx_fee_lamports);

    if (fill.side === 'buy') {
      if (tokens <= 0n || quote <= 0n) continue;
      if (quote >= GUARDRAIL_ROUND_TRIP) guardrailCoins.add(fill.mint);
      const book = bookFor(fill.mint, fill.slot);
      book.filledBuys += 1;
      const entryPrice = Number(quote) / Number(tokens);
      const priceNow = marginalPrice(state, fill.mint);
      const open = tracked.get(fill.mint);
      if (open !== undefined) {
        const totalTokens = open.tokenAmount + tokens;
        open.tokenAmount = totalTokens;
        open.costLamports += quote + txFee;
        if (totalTokens > 0n) {
          open.entryPrice = Number(open.costLamports) / Number(totalTokens);
        }
        if (priceNow > open.peakPrice) open.peakPrice = priceNow;
      } else {
        tracked.set(fill.mint, {
          tier: buy?.tier ?? 'core',
          entryPrice,
          entrySlot: fill.slot,
          peakPrice: priceNow > entryPrice ? priceNow : entryPrice,
          peakRealLamports: state.curves.get(fill.mint)?.real_quote_reserves ?? 0n,
          costLamports: quote + txFee,
          tokenAmount: tokens,
          exitInFlight: false,
          tookProfit: false,
        });
      }
      continue;
    }

    // Sell fill (ours, a harness close, or a write-off with zero tokens).
    const open = tracked.get(fill.mint);
    if (open !== undefined) {
      const settledQuote = quote > txFee ? quote - txFee : 0n;
      if (tokens <= 0n || tokens >= open.tokenAmount) {
        // Full close or write-off: the entire remaining basis is settled.
        realizedPnlLamports += settledQuote - open.costLamports;
        tracked.delete(fill.mint);
      } else {
        const basis = (open.costLamports * tokens) / open.tokenAmount;
        realizedPnlLamports += settledQuote - basis;
        open.tokenAmount -= tokens;
        open.costLamports -= basis;
        open.exitInFlight = false;
        if (exit?.takeProfit === true) open.tookProfit = true;
      }
    }
    bookFor(fill.mint, fill.slot).blockedUntil = fill.slot + EXIT_COOLDOWN_SLOTS;
  }
}

function intakeEvents(state: BotState, batch: Batch): Set<string> {
  void state;
  const tradedNow = new Set<string>();
  for (const event of batch.events) {
    const book = bookFor(event.mint, event.slot);
    book.lastActiveAt = event.slot;
    if (event.event === 'CreateEvent') {
      if (book.bornAt === null) book.bornAt = event.slot;
    } else if (event.event === 'TradeEvent') {
      const quoteReserves = BigInt(event.virtual_quote_reserves);
      const tokenReserves = BigInt(event.virtual_token_reserves);
      const price =
        quoteReserves > 0n && tokenReserves > 0n
          ? Number(quoteReserves) / Number(tokenReserves)
          : 0;
      book.ticks.push({
        at: event.slot,
        trader: event.user,
        isBuy: event.is_buy,
        solLamports: BigInt(event.quote_amount),
        price,
      });
      trimTicks(book, event.slot);
      tradedNow.add(event.mint);
    }
  }
  return tradedNow;
}

function reconcilePositions(state: BotState): void {
  for (const [mint, holding] of state.positions) {
    const open = tracked.get(mint);
    if (open === undefined) {
      const entryPrice =
        holding.token_amount > 0n && holding.cost_lamports > 0n
          ? Number(holding.cost_lamports) / Number(holding.token_amount)
          : 0;
      const priceNow = marginalPrice(state, mint);
      tracked.set(mint, {
        // A position we did not open through a tracked buy (or whose fill
        // raced a reconcile): infer the tier from its size.
        tier: holding.cost_lamports < lamports(0.03) ? 'pace' : 'core',
        entryPrice,
        entrySlot: state.slot,
        peakPrice: priceNow > entryPrice ? priceNow : entryPrice,
        peakRealLamports: state.curves.get(mint)?.real_quote_reserves ?? 0n,
        costLamports: holding.cost_lamports,
        tokenAmount: holding.token_amount,
        exitInFlight: false,
        tookProfit: false,
      });
      bookFor(mint, state.slot);
    } else {
      open.tokenAmount = holding.token_amount;
      open.costLamports = holding.cost_lamports;
    }
  }
  for (const mint of [...tracked.keys()]) {
    if (!state.positions.has(mint)) tracked.delete(mint);
  }
}

function refreshEquity(state: BotState): void {
  let equity = state.cash;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const markable =
      curve !== undefined &&
      curve.virtual_token_reserves > 0n &&
      curve.virtual_quote_reserves > 0n &&
      holding.token_amount > 0n;
    if (markable) {
      // Value the holding at a 10% liquidation haircut, in exact lamport
      // arithmetic rounded to the nearest lamport: selling the whole
      // position would itself depress the marginal price.
      const denominator = curve.virtual_token_reserves * 10n;
      equity +=
        (holding.token_amount * curve.virtual_quote_reserves * 9n + denominator / 2n) /
        denominator;
    } else {
      equity += holding.cost_lamports;
    }
  }
  if (equity > peakEquityLamports) peakEquityLamports = equity;
  if (
    peakEquityLamports > 0n &&
    equity * 100n <= peakEquityLamports * DRAWDOWN_HALT_PCT
  ) {
    drawdownHalted = true;
  }
}

function pruneBooks(state: BotState): void {
  const held = new Set<string>(state.positions.keys());
  for (const pending of pendingBuys.values()) held.add(pending.mint);
  for (const mint of tracked.keys()) held.add(mint);

  for (const [mint, book] of books) {
    if (!held.has(mint) && book.lastActiveAt < state.slot - BOOK_QUIET_SLOTS) {
      books.delete(mint);
    }
  }
  if (books.size > BOOK_CAP) {
    const removable = [...books.entries()]
      .filter(([mint]) => !held.has(mint))
      .sort(
        (a, b) =>
          a[1].lastActiveAt - b[1].lastActiveAt || lexCompare(a[0], b[0]),
      );
    let excess = books.size - BOOK_CAP;
    for (const [mint] of removable) {
      if (excess <= 0) break;
      books.delete(mint);
      excess -= 1;
    }
  }
}

// ------------------------------------------------------------------ candidates

function paceIsLagging(state: BotState): boolean {
  if (firstSlotSeen === null) return false;
  const elapsed = state.slot - firstSlotSeen;
  let needed = 0;
  for (const step of PACE_SCHEDULE) {
    if (elapsed >= step.afterSlots) needed = step.coins;
  }
  return guardrailCoins.size < needed;
}

function collectIdeas(state: BotState, tradedNow: ReadonlySet<string>): Idea[] {
  const slot = state.slot;
  const coreIdeas: Idea[] = [];
  const paceIdeas: Idea[] = [];
  const paceAllowed =
    paceIsLagging(state) &&
    !drawdownHalted &&
    realizedPnlLamports > -PACE_REALISED_HALT &&
    paceAttempts < PACE_ATTEMPT_CAP;

  const pendingMints = new Set<string>();
  for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

  for (const mint of tradedNow) {
    const book = books.get(mint);
    const curve = state.curves.get(mint);
    if (book === undefined || curve === undefined || curve.complete) continue;
    if (state.positions.has(mint) || tracked.has(mint)) continue;
    if (pendingMints.has(mint)) continue;
    if (slot < book.blockedUntil) continue;
    if (book.filledBuys >= MAX_FILLED_BUYS_PER_MINT) continue;

    trimTicks(book, slot);
    const priceNow = marginalPrice(state, mint);
    if (priceNow <= 0) continue;

    const bornAt = book.bornAt ?? curve.created_slot ?? book.firstSeenAt;
    const ageSlots = slot - bornAt;
    const realLamports = curve.real_quote_reserves;
    const stats = windowStats(book, slot, priceNow);
    const tradedVolume = stats.buyLamports300 + stats.sellLamports300;
    const buyShare =
      tradedVolume > 0n ? Number(stats.buyLamports300) / Number(tradedVolume) : 0;

    const coreOk =
      ageSlots >= CORE_RULES.minAgeSlots &&
      ageSlots <= CORE_RULES.maxAgeSlots &&
      realLamports >= CORE_RULES.minRealLamports &&
      stats.trades300 >= CORE_RULES.minTrades300 &&
      stats.buyers300 >= CORE_RULES.minBuyers300 &&
      stats.topBuyerShare <= CORE_RULES.maxTopBuyerShare &&
      stats.netLamports300 >= CORE_RULES.minNetFlow300 &&
      buyShare >= CORE_RULES.minBuyShare300 &&
      stats.momentum120 >= CORE_RULES.minMomentum120 &&
      stats.momentum120 <= CORE_RULES.maxMomentum120 &&
      stats.heightVsHigh300 >= CORE_RULES.minHeightVsHigh300;

    if (coreOk) {
      const size = admissibleSize(
        state,
        mint,
        CORE_RULES.targetLamports,
        CORE_RULES.minLamports,
      );
      if (size > 0n) {
        coreIdeas.push({
          mint,
          tier: 'core',
          lamports: size,
          realLamports,
          buyers300: stats.buyers300,
        });
        continue;
      }
    }

    if (!paceAllowed) continue;
    const paceOk =
      ageSlots >= PACE_RULES.minAgeSlots &&
      ageSlots <= PACE_RULES.maxAgeSlots &&
      realLamports >= PACE_RULES.minRealLamports &&
      stats.trades300 >= PACE_RULES.minTrades300 &&
      stats.buyers300 >= PACE_RULES.minBuyers300 &&
      stats.netLamports300 >= PACE_RULES.minNetFlow300 &&
      stats.heightVsHigh300 >= PACE_RULES.minHeightVsHigh300 &&
      stats.momentum120 >= PACE_RULES.minMomentum120 &&
      stats.momentum120 <= PACE_RULES.maxMomentum120;
    if (!paceOk) continue;
    const size = admissibleSize(
      state,
      mint,
      PACE_RULES.targetLamports,
      PACE_RULES.minLamports,
    );
    if (size > 0n) {
      paceIdeas.push({
        mint,
        tier: 'pace',
        lamports: size,
        realLamports,
        buyers300: stats.buyers300,
      });
    }
  }

  coreIdeas.sort((a, b) => {
    if (a.realLamports !== b.realLamports) return a.realLamports > b.realLamports ? -1 : 1;
    return lexCompare(a.mint, b.mint);
  });
  paceIdeas.sort((a, b) => {
    if (a.buyers300 !== b.buyers300) return b.buyers300 - a.buyers300;
    if (a.realLamports !== b.realLamports) return a.realLamports > b.realLamports ? -1 : 1;
    return lexCompare(a.mint, b.mint);
  });
  return [...coreIdeas, ...paceIdeas];
}

// ------------------------------------------------------------------ orders

type ExitReason = 'stop' | 'take-profit' | 'trailing' | 'flow-reversal' | 'time';

function buildOrders(state: BotState, tradedNow: ReadonlySet<string>): OrderInput[] {
  const slot = state.slot;
  const orders: OrderInput[] = [];
  const batchCap = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();
  let freeCash = state.freeCashLamports();

  // ---- exits first, in mint order, so risk reduction always wins the
  // batch budget over new entries.
  const sellInFlight = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell') sellInFlight.add(pending.order.mint);
  }

  for (const mint of [...state.positions.keys()].sort(lexCompare)) {
    if (orders.length >= batchCap) break;
    if (sellInFlight.has(mint)) continue;
    const open = tracked.get(mint);
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (open === undefined || holding === undefined || curve === undefined) continue;
    if (curve.complete) continue; // the harness closes completed curves itself
    if (open.entryPrice <= 0 || holding.token_amount <= 0n) continue;

    const priceNow = marginalPrice(state, mint);
    if (priceNow > open.peakPrice) open.peakPrice = priceNow;
    if (curve.real_quote_reserves > open.peakRealLamports) {
      open.peakRealLamports = curve.real_quote_reserves;
    }
    if (priceNow <= 0) continue;
    if (open.exitInFlight) continue;

    const profile = open.tier === 'pace' ? PACE_EXIT : CORE_EXIT;
    const gain = priceNow / open.entryPrice - 1;
    // Once half the position has been banked at the take-profit, the
    // runner's stop moves up to breakeven.
    const stopLine = open.tookProfit ? 0 : -profile.stopLoss;

    let reason: ExitReason | null = null;
    let tokensToSell = holding.token_amount;
    let slippageBps = RISK_SLIPPAGE_BPS;

    if (gain <= stopLine) {
      reason = 'stop';
    } else if (!open.tookProfit && gain >= profile.takeProfitGain) {
      reason = 'take-profit';
      tokensToSell = holding.token_amount / 2n;
      slippageBps = TAKE_PROFIT_SLIPPAGE_BPS;
    } else if (
      open.peakPrice >= open.entryPrice * (1 + profile.trailArmGain) &&
      priceNow <= open.peakPrice * (1 - profile.trailGap)
    ) {
      reason = 'trailing';
      slippageBps = TRAILING_SLIPPAGE_BPS;
    } else {
      const book = books.get(mint);
      const stats = book !== undefined ? windowStats(book, slot, priceNow) : null;
      const flowReversed =
        stats !== null &&
        stats.sellLamports300 >= lamports(0.2) &&
        stats.sellLamports300 * 10n >= stats.buyLamports300 * 14n;
      const reserveDrained =
        open.peakRealLamports > 0n &&
        curve.real_quote_reserves * 100n <= open.peakRealLamports * 65n;
      if (flowReversed || reserveDrained) {
        reason = 'flow-reversal';
      } else if (slot - open.entrySlot >= profile.maxHoldSlots) {
        reason = 'time';
      }
    }

    if (reason === null || tokensToSell <= 0n || freeCash < txFee) continue;
    const clientId = state.clientId();
    orders.push({
      side: 'sell',
      client_id: clientId,
      mint,
      token_amount: tokensToSell,
      max_slippage_bps: slippageBps,
    });
    pendingExits.set(clientId, { mint, takeProfit: reason === 'take-profit' });
    open.exitInFlight = true;
    freeCash -= txFee;
  }

  // ---- entries, behind every session guard.
  if (buyAttempts >= BUY_ATTEMPT_CAP) return orders;
  const coreHalted = drawdownHalted || realizedPnlLamports <= -CORE_REALISED_HALT;
  const paceHalted = drawdownHalted || realizedPnlLamports <= -PACE_REALISED_HALT;

  let exposure = 0n;
  for (const holding of state.positions.values()) exposure += holding.cost_lamports;
  for (const pending of pendingBuys.values()) exposure += pending.lamports;

  const concurrencyCap = Math.min(CONCURRENCY_CAP, state.hello.caps.max_open_positions);
  let committed = state.committedPositionCount();
  let buysThisBatch = 0;
  let paceThisBatch = 0;

  for (const idea of collectIdeas(state, tradedNow)) {
    if (orders.length >= batchCap || buysThisBatch >= NEW_BUYS_PER_BATCH) break;
    if (committed >= concurrencyCap || buyAttempts >= BUY_ATTEMPT_CAP) break;
    if (idea.tier === 'core' && coreHalted) continue;
    if (idea.tier === 'pace' && (paceHalted || paceThisBatch >= 1)) continue;

    const room = EXPOSURE_CAP - exposure;
    if (room <= 0n) break;
    const size = idea.lamports < room ? idea.lamports : room;
    const minSize = idea.tier === 'core' ? CORE_RULES.minLamports : PACE_RULES.minLamports;
    if (size < minSize) continue;
    if (freeCash < size + txFee) continue;

    const clientId = state.clientId();
    orders.push({
      side: 'buy',
      client_id: clientId,
      mint: idea.mint,
      quote_lamports: size,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pendingBuys.set(clientId, { mint: idea.mint, tier: idea.tier, lamports: size });
    committed += 1;
    buysThisBatch += 1;
    buyAttempts += 1;
    exposure += size;
    freeCash -= size + txFee;
    if (idea.tier === 'pace') {
      paceThisBatch += 1;
      paceAttempts += 1;
    }
  }

  return orders;
}

// ------------------------------------------------------------------ run

await runBot({
  onBatch(state, batch) {
    if (firstSlotSeen === null) firstSlotSeen = state.slot;
    if (peakEquityLamports === 0n) {
      peakEquityLamports = BigInt(state.hello.capital.lamports);
    }
    batchesSeen += 1;

    intakeFills(state, batch);
    const tradedNow = intakeEvents(state, batch);
    reconcilePositions(state);
    refreshEquity(state);
    const orders = buildOrders(state, tradedNow);
    if (batchesSeen % PRUNE_EVERY_BATCHES === 0) pruneBooks(state);
    return orders;
  },
});
