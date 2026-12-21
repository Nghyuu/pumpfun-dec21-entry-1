# Pump.fun 6H Paper Sprint bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Nghyuu/pumpfun-dec21-entry-1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Nghyuu/pumpfun-dec21-entry-1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

Deterministic paper-trading bot for the make.fun `pumpfun-replay/v2`
harness (`agent-fun/replay/v2` protocol, stdin/stdout newline JSON).

Strategy, measured against the kit's dev window with an offline replay
simulator (bonding-curve fills, 1.25%-per-side fees, tx fees, 2-slot
latency): momentum chasing, whale-buy following, fresh-launch thrusts and
dip buying all lost after latency and fees. The one pocket that stayed
positive was the graduation zone — a curve whose real reserves first
reach ~52 SOL with net buy flow still positive — so the bot trades only
that signal, once per mint, sized at the 1%-of-real-reserve order cap
(up to three cap-sized tranches over consecutive batches),
with mechanical take-profit / stop / time-stop / flow-reversal exits.
Tiny qualifying probes keep the distinct-coin round-trip count on pace
for the guardrail, and the book flattens before the expected window end.

`main.ts` is the authored strategy; `vendor/makefun-bot.ts` is the kit
SDK shim. No clock, randomness or network is used.
