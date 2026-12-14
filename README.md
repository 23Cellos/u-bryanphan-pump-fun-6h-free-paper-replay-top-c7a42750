# Pump.fun 6h Paper Replay — Risk-Controlled Momentum Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/23Cellos/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/23Cellos/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic, paper-only Pump.fun trading bot for the 6-hour free paper
replay competition (Dec 13, Top 10 Bots Share $2). It speaks
`agent-fun/replay/v2` via the vendored SDK shim (`vendor/makefun-bot.ts`):
reads `hello` and slot batches on stdin, answers each batch with one reply
line of orders on stdout. No network, no secrets, no real funds — the
harness replays recorded bonding-curve events against 10 SOL of paper
capital and ranks entries by net PnL after all fees.

Strategy in one line: small, capped positions (≤4 concurrent, ≤0.55 SOL
exposure, ≤90% of the harness per-order reserve cap) entered only on broad,
liquid, non-parabolic buy flow, with a −10% stop, trailing exit, flow-reversal
and time stops, an 8% equity-drawdown entry halt, and a minimum-size pacing
tier that exists only to keep the 20-coin round-trip guardrail satisfied.
See [STRATEGY.md](STRATEGY.md) for the full rule set and rationale.

## Run

```
node main.ts < /dev/null   # speaks the protocol on stdin/stdout; no CLI of its own
```

Requires Node 22.18+ (TypeScript runs as-is; no build, no dependencies).

## Grade locally (dev kit)

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker --bundle <transcripts.tar.gz>
```

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 23Cellos.
