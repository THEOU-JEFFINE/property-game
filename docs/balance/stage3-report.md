# Stage 3 balance report

- **Date:** 2026-12-31, after the Stage 3 review fixes (bot trading fixed, so earlier numbers are superseded).
- **Status:** presets are **PROVISIONAL**. Bots and a modelled human pace produced these numbers. Re-run the gate after Stage 4 playtest telemetry (plan §13 Stage 4).
- **Run:** `pnpm --filter @game/sim balance -- --preset auto --players 2,4,6,8,10,12 --mix table --games 2000 --seed 1 --parallel 9`: 2,000 games per player count on fresh seeds (12,000 games, 6 min wall). The earlier 10k-per-count run was cut down to finish Stage 3 sooner; the nightly workflow runs the full size.
- **Gate:** 3 of 5 pass (median 92 min, p90 130 min, stalemates 0.6%). Two known misses, both open questions in [ADR 0005](../adr/0005-stage-3-bots-balance.md): median first set in round 3 (target 4-8) and seat spread 5 pp (target < 5).
- **Raw data:** [stage3-report.json](stage3-report.json). Tuning steps: [stage3-tuning.md](stage3-tuning.md).

---

# Balance report: local

- Games: 12000 in 6 cells
- Gate: FAIL
- Drift: not checked
- Fingerprint: engine v2; boards classic40 v1, mid48 v1, party60 v2; timing 3fc112a56e470ede; time model 7b54d5504e17d7ec; bots 9059e12fe2835680
- Rules hashes: classic 5d0106ce5e933154, mid cc993b96e059e1fe, party12 66c30c1e5a346dad
- Commit: a8967bff797820c3c719d4e02f00c1c58d2cd9f9-dirty (uncommitted changes on top of this commit)
- CPU 2935 s, wall 365 s

## Gate

| cell | metric | limit | value | 95% CI | pass |
| --- | --- | --- | --- | --- | --- |
| party12x12xtable | median minutes | <= 120 | 92.4 |  | yes |
| party12x12xtable | p90 minutes | < 180 | 129.5 |  | yes |
| party12x12xtable | stalemate rate | < 0.02 | 0.006 |  | yes |
| party12x12xtable | median first-set round | 4-8 | 3 |  | **NO** |
| party12x12xtable | seat spread pp | < 5 | 5 | 4.4-7.1 | **no** (warn: known miss) |

## Preset classic

| players | mix | games | min p50 | min p90 | rounds p50 | rounds in 90 min | turn s | first set | no set | stalemate | seat spread pp | spread 95% CI | first-last third pp | turns timed out | rejects |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2 | table | 2000 | 52.4 | 85.9 | 76 | 76 | 20.8 | 13 | 0.8% | 3.05% | 0.9 | 0.1-5.6 | 0.9 | 0.0% | 0.00% |
| 4 | table | 2000 | 64.9 | 97 | 52 | 52 | 21.1 | 8 | 0.1% | 0.70% | 3.1 | 1.4-6.5 | 3.1 | 0.0% | 0.00% |
| 6 | table | 2000 | 74.3 | 111.5 | 44 | 43 | 20.8 | 7 | 0.2% | 0.70% | 3.8 | 2.3-6.5 | 2.7 | 0.0% | 0.00% |

## Preset mid

| players | mix | games | min p50 | min p90 | rounds p50 | rounds in 90 min | turn s | first set | no set | stalemate | seat spread pp | spread 95% CI | first-last third pp | turns timed out | rejects |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 8 | table | 2000 | 92.1 | 139.5 | 42.5 | 35 | 21.1 | 6 | 0.1% | 0.85% | 6 | 4.9-8.7 | 5.4 | 0.2% | 0.00% |

## Preset party12

| players | mix | games | min p50 | min p90 | rounds p50 | rounds in 90 min | turn s | first set | no set | stalemate | seat spread pp | spread 95% CI | first-last third pp | turns timed out | rejects |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | table | 2000 | 82.9 | 116.4 | 30 | 27 | 23.5 | 4 | 0.3% | 0.50% | 6.3 | 5.4-8.5 | 5.3 | 1.1% | 0.00% |
| 12 | table | 2000 | 92.4 | 129.5 | 30 | 24 | 22.8 | 3 | 0.2% | 0.60% | 5 | 4.4-7.1 | 3.4 | 1.1% | 0.00% |

## Bankruptcy curve: party12x12xtable

| k | share | minute p50 | round p50 |
| --- | --- | --- | --- |
| 1 | 99.8% | 49.2 | 11 |
| 2 | 99.8% | 57.2 | 13 |
| 3 | 99.8% | 62.6 | 15 |
| 4 | 99.8% | 66.3 | 16 |
| 5 | 99.8% | 69.9 | 17 |
| 6 | 99.8% | 72.9 | 18 |
| 7 | 99.8% | 75.7 | 19 |
| 8 | 99.8% | 78.5 | 21 |
| 9 | 99.8% | 81.2 | 22 |
| 10 | 99.8% | 84.3 | 24 |
| 11 | 99.4% | 92.2 | 30 |

Games still running: 60 min 96.9%, 120 min 15.0%, 180 min 2.3%, 240 min 0.9%, 300 min 0.6%, 360 min 0.6%

Active seats in running games (share of all seats): 60 min 75.3%, 120 min 5.3%, 180 min 0.8%, 240 min 0.3%, 300 min 0.3%, 360 min 0.3%

Gini (p50) by round, over all seats (out players hold 0): r5 cash 0.236 / net worth 0.043 (2000 games); r10 cash 0.342 / net worth 0.212 (2000 games); r20 cash 0.79 / net worth 0.779 (1829 games); r40 cash 0.893 / net worth 0.865 (522 games)

Seat: win rate by turn position 11.0%, 11.1%, 10.1%, 9.5%, 7.3%, 6.1%, 8.3%, 8.9%, 6.6%, 7.7%, 6.3%, 7.2%. Spread 5 pp (95% CI 4.4-7.1, P(< 5) 17%); first-third minus last-third 3.4 pp (95% CI 2.5-4.3).

Turn clock: 1.11% of turns ended by the budget timer; 5.91% of turns had a planned command cut by the clock (Build 18280, ProposeTrade 6949, EndTurn 5199, Unmortgage 105).

AFK: 6935 strikes, 0 removals; auto actions ChooseShuttle 178, Decline 482, EndTurn 5743, Liquidate 1517, ResolveMortgageTransfer 20, Roll 8386.

## Strategy win rates (mixed cells)

| cell | strategy | seats | wins | win rate | fair share |
| --- | --- | --- | --- | --- | --- |
| classicx2xtable | conservative | 941 | 420 | 44.6% | 50.0% |
| classicx2xtable | greedy | 946 | 620 | 65.5% | 50.0% |
| classicx2xtable | setCompleter | 997 | 467 | 46.8% | 50.0% |
| classicx2xtable | trader | 994 | 432 | 43.5% | 50.0% |
| classicx4xtable | conservative | 1986 | 93 | 4.7% | 25.0% |
| classicx4xtable | greedy | 1986 | 725 | 36.5% | 25.0% |
| classicx4xtable | setCompleter | 1986 | 583 | 29.4% | 25.0% |
| classicx4xtable | trader | 1986 | 585 | 29.5% | 25.0% |
| classicx6xtable | conservative | 2976 | 18 | 0.6% | 16.7% |
| classicx6xtable | greedy | 2977 | 576 | 19.4% | 16.7% |
| classicx6xtable | setCompleter | 2985 | 601 | 20.1% | 16.7% |
| classicx6xtable | trader | 2978 | 791 | 26.6% | 16.7% |
| midx8xtable | conservative | 3966 | 17 | 0.4% | 12.5% |
| midx8xtable | greedy | 3966 | 463 | 11.7% | 12.5% |
| midx8xtable | setCompleter | 3966 | 569 | 14.3% | 12.5% |
| midx8xtable | trader | 3966 | 934 | 23.5% | 12.5% |
| party12x10xtable | conservative | 4971 | 31 | 0.6% | 10.0% |
| party12x10xtable | greedy | 4977 | 560 | 11.3% | 10.0% |
| party12x10xtable | setCompleter | 4975 | 564 | 11.3% | 10.0% |
| party12x10xtable | trader | 4977 | 835 | 16.8% | 10.0% |
| party12x12xtable | conservative | 5964 | 30 | 0.5% | 8.3% |
| party12x12xtable | greedy | 5964 | 542 | 9.1% | 8.3% |
| party12x12xtable | setCompleter | 5964 | 536 | 9.0% | 8.3% |
| party12x12xtable | trader | 5964 | 880 | 14.8% | 8.3% |

## Drift

Not checked.
