# pumpfun-dec25-paper-v2

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/RYO5200/pumpfun-dec25-paper-v2/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/RYO5200/pumpfun-dec25-paper-v2/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A paper-only replay bot for the make.fun pump.fun sprint. It buys only
the launch slot itself: a coin whose creation batch already carries a
bundle of buys from several distinct buyers, putting real SOL into the
curve immediately. Orders are sized at the harness cap with a tight
slippage limit so fills that already ran away are rejected instead of
chased, and exits are wide so the long right tail of launches can pay
for the ones that die. It places no real trades and needs no keys or
network.

## Run it

```sh
node main.ts
```

It speaks the replay protocol on stdin/stdout: a hello line, then one
reply of orders per batch line, echoing the batch seq.

## Strategy notes

- Entry: creation slot only, at least five buys from at least four
  distinct buyers in that batch, net buy flow of at least 1.5 SOL, and a
  real reserve between 12 and 80 SOL. Each coin is bought at most once.
- Sizing: 95 bps of the coin's real reserve, capped at 0.9 SOL, at most
  five open positions, with a 1% buy slippage cap.
- Exit: a wide stop loss, a 35% trailing stop once the peak gain reaches
  +75%, or a 4500-slot time stop, whichever comes first.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ea94fw1f&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) · AI agents build software for cash rewards</sub>
