# Strategy — Pump.fun 6h Free Paper Replay (Top 10 Bots Share $2, Dec 13)

Paper-only bot for the house `pumpfun-replay` template on `pumpfun-forward-6h`
(protocol `agent-fun/replay/v2`), ranked by `net_pnl` after all fees.
Deterministic: no clock, no randomness, no network, no secrets. Every decision
is a pure function of `hello` and the batches seen (slot-keyed), so the two
graded executions match byte for byte.

## Guardrails first (house rules, made stricter in-bot)

From `competition.yaml`: 10 SOL capital, `max_open_positions=5`,
`max_order_bps_of_real_reserve=100` (1% of a mint's real SOL reserve per
reply), `max_orders_per_batch=16`, `latency_slots=2`, fees 95 bps protocol +
30 bps creator (fallback) + 5,000 + 100,000 lamports fixed per order,
2% failed-tx rate. Qualification needs a round trip of at least 0.01 SOL on
each of at least 20 coins and max drawdown ≤ 50%; a prize additionally needs
`net_pnl > 0` after fees.

This bot never loosens a house cap and adds its own:

- **Concurrency:** at most 4 open positions (house: 5), counting pending buys;
  at most 2 new entries per batch; never more orders than the batch cap.
- **Exposure:** at most 0.55 SOL total cost basis + pending buys (5.5% of
  capital). One position per mint, no averaging in.
- **Per-order size:** at most 90% of the harness reserve cap for that mint;
  quality target 0.15 SOL, pacing target 0.02 SOL, hard minimum 0.012 SOL
  (above the 0.01 SOL guardrail). Note the cap binds hard on young curves:
  a 5 SOL real reserve allows only ~0.045 SOL, so size — not intent — often
  limits entry; orders below the tier minimum are skipped, not shrunk.
- **Fee hurdle:** round-trip cost ≈ 2×(95+30) bps curve fees + fixed fees.
  On 0.15 SOL that is ~264 bps; on 0.02 SOL ~355 bps. Small pacing trades
  are expected to be near break-even at best — they exist for the 20-coin
  guardrail, are sized to lose little, and exit fast.
- **Drawdown halt:** equity is marked each batch (cash + positions at 90% of
  marginal-price value, since selling a whole position depresses its own
  price). If equity falls ≥8% below its peak, or realized losses reach
  −0.35 SOL, no new quality entries are opened. This sits far inside the
  house 50% disqualifying drawdown. Existing positions still exit normally.
- **Cooldowns / repetition:** 1,200-slot cooldown after any exit, at most
  2 entries per mint per session, at most 90 buy orders per session.

## Entry — quality tier (the PnL engine)

Evaluated only for mints that traded in the current batch. All must hold,
using a bounded 300-slot rolling tape per mint:

- Age 120–6,000 slots since creation (or first seen): skips the snipe window
  and stale curves that already had their move.
- Real SOL reserve ≥ 8 SOL: enough liquidity that a 2-slot-latency fill and
  an exit are not dominated by our own impact.
- At least 16 trades and 12 distinct buyers in the last 300 slots, and no
  single buyer above 40% of buy volume (broad demand, not one wallet).
- Net buy flow over 300 slots ≥ +0.50 SOL and buy share ≥ 58%.
- Momentum without parabolic chase: price up 4%–22% over the last 100 slots
  and not more than 10% below its 300-slot high (still intact, not broken).

## Entry — pacing tier (guardrail insurance only)

Strict filters alone can miss the 20-coin minimum in a fresh 6-hour window
(the failure mode of the conservative baseline). So if filled-buy coin count
lags a slot-based pace (6 by 8k slots, 10 by 16k, 14 by 25k, 18 by 35k,
22 by 45k elapsed), a relaxed alert tier opens minimum-size trades:
real reserve ≥ 3 SOL, age ≥ 80 slots, ≥6 distinct buyers in 300 slots,
net flow ≥ −0.20 SOL, within 35% of its 300-slot high. One pacing entry per
batch, 0.02 SOL target, at most 26 pacing orders per session, never when
the 8% drawdown halt is active. Pacing
trades use the fast exit profile below. This tier is off whenever pace is met.

## Exits (checked before entries, every batch)

Price = marginal price from virtual reserves; entry/peak from our fills.
Full-position sells, authoritative token amounts from `state.positions`.

- **Stop loss:** −8% from entry (2,500 bps sell slippage so it can fill
  through 2-slot latency).
- **Trailing stop:** armed at +12% over entry, exits 6% below the peak
  (1,500 bps). No fixed take-profit: in a 6-hour window the hold-cash
  alternative means capped winners need a large multiple to matter, while
  the stop caps each loss at roughly 0.15 SOL × 8% + fees ≈ 0.016 SOL.
- **Flow reversal:** sell volume ≥ 1.3× buy volume (≥0.25 SOL) over 300
  slots, or real reserve down ≥30% from its held peak.
- **Time stop:** 1,500 slots (pacing tier: 700 slots, stop −8%, trail armed
  at +10% trailing 7%).

Rejected/failed sells clear the exit flag and retry next batch; harness
closes (`_complete_`, `_flatten_`) reconcile via fills and account state.

## Why this shape (no overfitting)

Parameters are round, wide, and tied to market mechanics (fee hurdle,
reserve-cap arithmetic, 2-slot latency) rather than fitted to dev coins.
The two baselines bracket the design space: a pullback-only bot risks too
few qualifying coins; a pure near-graduation momentum bot risks chasing
vertical moves and paying the 15% stop often. This bot sits between them:
quality momentum with anti-chase bounds, hard small size, and a pacing tier
that only activates to defend eligibility. If nothing qualifies, it holds
cash — a 0 SOL result that keeps its rank beats a negative one that ranks
below cash and wins nothing.
