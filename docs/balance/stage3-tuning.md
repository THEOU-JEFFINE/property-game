# Stage 3 tuning log

- **Date:** 2026-12-31
- **Cell tuned:** `party12 × 12 × table` (the gate cell, stage3-design §8.1). Soft checks: `mid × 8 × table`, `classic × 4 × table`.
- **How:** tools/sim balance runner with the human-time model. Each candidate runs the same tuning seeds (1,000,001 onward), so differences come from the levers. Lever values are absolute: `rentScale: 1.5` means rents are 1.5 times the `rentRow` formula. Bot parameters were never changed (D10).
- **Final numbers:** the confirm run on fresh seeds (1 onward, the nightly seeds) is in [stage3-report.md](stage3-report.md).
- Stalemate figures are in percent with a 95% binomial interval. Seat spread is max minus min win rate over turn positions, in percentage points. "First / last" is the win rate of the first and last position to roll (fair share at 12 players: 8.3%).

## Iteration 0: before tuning

party60 as built in Stage 2: rents ×1.0, 2,100 starting cash, 300 salary, 48/18 stock, boost die on.

| games | median min | p90 min | rounds | stalemate % | first set | seat spread pp |
|---|---|---|---|---|---|---|
| 450 | 133.9 | 232.3 | 48 | 4.22 ± 1.86 | 5 | 5.6 |

Too long (p90 well over 180) and too many stalemates (10 by the 360-minute cap, 9 by the 300-round cap). The first set comes on time, so the problem was that rents were too small to finish players off.

## Iterations 1-25: party12 at 12 players

Rows 1-21 are against the Stage 2 board; rows 22-25 start from the tuned board (rents ×1.5, 1,900 cash) and change one more lever.

| # | levers | games | median min | p90 min | rounds | stalemate % | first set | seat pp | first / last % |
|---|---|---|---|---|---|---|---|---|---|
| 1 | {rentScale: 1.3} | 300 | 112.5 | 169.7 | 37 | 0.67 ± 0.92 | 5 | 6.7 | - |
| 2 | {rentScale: 1.5} | 300 | 102.4 | 149.9 | 33 | 1.67 ± 1.45 | 5 | 6.1 | - |
| 3 | {startingCash: 1700} | 300 | 128.9 | 192.8 | 43 | 3 ± 1.93 | 5 | 5.5 | - |
| 4 | {rentScale: 1.3, startingCash: 1800} | 300 | 113.7 | 173.2 | 36 | 1.67 ± 1.45 | 5 | 4.1 | - |
| 5 | {buildRentScale: 1.3} | 300 | 113.2 | 173.9 | 37.5 | 1.33 ± 1.3 | 5 | 7.1 | - |
| 6 | {rentScale: 1.4} | 1000 | 107.8 | 165.5 | 35 | 1.4 ± 0.73 | 5 | 6.1 | 10.4 / 4.5 |
| 7 | {rentScale: 1.5} | 1000 | 103.1 | 153.7 | 33 | 1.4 ± 0.73 | 5 | 5.7 | 10.8 / 5.2 |
| 8 | {rentScale: 1.5, startingCash: 1900} | 1000 | 103.6 | 149.5 | 32 | 1.2 ± 0.67 | 5 | 4 | 9.9 / 6.3 |
| 9 | {rentScale: 1.4, buildRentScale: 1.2} | 1000 | 100.1 | 154.5 | 31 | 1 ± 0.62 | 5 | 5.5 | 10.7 / 5.3 |
| 10 | {rentScale: 1.6} | 1000 | 100.7 | 155.5 | 32 | 1.2 ± 0.67 | 5 | 5.6 | 10.6 / 5.1 |
| 11 | {rentScale: 1.5, salary: 360} | 1000 | 106.3 | 165.1 | 35 | 1.9 ± 0.85 | 5 | 5.2 | 10.5 / 5.3 |
| 12 | {rentScale: 1.6, startingCash: 2400} | 1000 | 104.5 | 160.7 | 34 | 1.7 ± 0.8 | 5 | 5.4 | 9.3 / 5.1 |
| 13 | {rentScale: 1.5, boostDie: false} | 1000 | 126.1 | 194.1 | 43 | 2.3 ± 0.93 | 8 | 7.3 | 11.1 / 3.8 |
| 14 | {rentScale: 1.5, unimprovedSetMultiplier: 3} | 1000 | 102.8 | 157.9 | 33 | 1.3 ± 0.7 | 5 | 5.8 | 10.7 / 5 |
| 15 | {rentScale: 1.5, buildCostScale: 0.8} | 1000 | 99.4 | 159.6 | 31 | 1.7 ± 0.8 | 5 | 4.8 | 10.1 / 5.3 |
| 16 | {rentScale: 1.5, stock: {small: 36, large: 12}} | 1000 | 104.8 | 172.1 | 35 | 2.3 ± 0.93 | 5 | 6 | 10.8 / 4.8 |
| 17 | {rentScale: 1.5, startingCash: 1900} | 3000 | 103.9 | 152.1 | 32 | 0.87 ± 0.33 | 5 | 4.4 | 10.5 / 6.4 |
| 18 | {rentScale: 1.5, startingCash: 1900, buildCostScale: 0.8} | 3000 | 98.8 | 147 | 31 | 0.8 ± 0.32 | 5 | 4.7 | 11.3 / 6.6 |
| 19 | {rentScale: 1.5} | 3000 | 105.4 | 163.1 | 34 | 1.53 ± 0.44 | 5 | 4.5 | 10.6 / 6.1 |
| 20 | {rentScale: 1.5, startingCash: 1900, salary: 260} | 3000 | 102.7 | 149.4 | 31 | 0.83 ± 0.32 | 5 | 4.9 | 11 / 6.1 |
| 21 | {rentScale: 1.6, startingCash: 1800} | 3000 | 101.5 | 147.9 | 31 | 0.7 ± 0.3 | 5 | 5.1 | 10.7 / 6 |
| 22 | {tuned + stock: {small: 56, large: 20}} | 3000 | 103.6 | 151.3 | 32 | 0.87 ± 0.33 | 5 | 4.5 | 10.8 / 6.3 |
| 23 | {tuned + rentScale: 1.7, buildRentScale: 0.8} | 3000 | 107.9 | 159.5 | 34 | 1.13 ± 0.38 | 5 | 4 | 10.5 / 6.6 |
| 24 | {tuned + buildCostScale: 1.2} | 3000 | 109.1 | 158.2 | 34 | 1.1 ± 0.37 | 5 | 4.7 | 10.9 / 6.3 |
| 25 | {tuned + rentScale: 1.3, buildRentScale: 1.3} | 3000 | 100.9 | 147.5 | 31 | 0.8 ± 0.32 | 5 | 4.5 | 10.5 / 6.3 |

What the iterations showed:

1. **Rent scale is the main lever for length.** Going from ×1.0 to ×1.5 cut the median from 134 to about 103 minutes and the p90 from 232 to about 152. Above ×1.5 the gain is small (×1.6: 101 minutes) and stalemates do not fall any further.
2. **Starting cash at 1,900 (from 2,100) cut stalemates** from about 1.5% to under 1% at ×1.5 rents (rows 17 and 19, 3,000 games each), with the median unchanged. Less cash means fewer players can wait out the end.
3. **Boost die off is clearly worse** (row 13): median 126 minutes, first set in round 8, 2.3% stalemates. It stays on, as the plan wants for 10-12 players.
4. **Smaller stock (36/12) is worse** (row 16: p90 172, 2.3% stalemates). Larger stock (56/20) changes nothing (row 22). It stays at 48/18.
5. **Salary, building cost, the unimproved-set multiplier and the shape of the rent curve** (rows 11, 14, 15, 18, 20, 23-25) move length by a few minutes. None changes the seat spread beyond noise.
6. **Seat advantage does not respond to any economy lever.** In every run with 1,000 or more games the first position to roll wins about 10.5% and the last about 5-6.5%, and the win rate falls steadily with turn position. At 3,000 games the spread is 4.0-5.1 pp, with a per-position noise of 1.0 pp. This is a first-mover effect in the 12-player first lap: the early movers buy the first properties and the last movers land on owned ones. Starting-order compensation is the likely fix, and it is a rule change, not a number change. See [ADR 0005](../adr/0005-stage-3-bots-balance.md).

**Chosen:** rents ×1.5 and 1,900 starting cash (row 17). Everything else stays at the Stage 2 values: salary 300, stock 48/18, boost die on, unimproved set ×2, building costs ×1. Row 17 met every target on the tuning seeds. The rows close to it (18, 20, 23, 25) are all within noise of it, and row 17 changes the fewest levers.

## mid × 8 and classic × 4 (soft targets)

| preset × players | levers | games | median min | p90 min | rounds | stalemate % | first set | seat pp |
|---|---|---|---|---|---|---|---|---|
| mid × 8 | Stage 3 board as built (rents ×1.0, 1,800 cash, 240 salary, 40/15) | 1000 | 102.3 | 152.8 | 45 | 0.6 ± 0.48 | 7 | 7.9 |
| mid × 8 | rentScale 1.3 | 1000 | 86.5 | 127.7 | 37 | 0.7 ± 0.52 | 6 | 7.0 |
| classic × 4 | Stage 2 board (rents ×1.0, 1,500 cash) | 1000 | 69.6 | 109.6 | 53 | 0.4 ± 0.39 | 8 | 5.7 |

Both already meet the soft targets (median 120 minutes or less, stalemates under 2%), so their numbers are unchanged, as stage3-design §8.3 step 7 says. Higher mid rents would shorten games below the 95-110 minute aim, so mid48 stays as built. The seat spread at 8 and at 6 players is larger than at 12 (see the report). It is not part of the Stage 3 exit, but it is the same first-mover effect.

## Baked in

- `packages/content/src/boards/party60.ts`: `PARTY60_TUNED = { rentScale: 1.5, startingCash: 1900 }`, board `version` 2. `party60Board({ rentScale: 1, startingCash: 2100 })` with version 1 still hashes to the Stage 2 board (test in `packages/content/test/mid48.test.ts`).
- `packages/content/src/presets.ts`: presets marked PROVISIONAL.
- `tools/sim/baseline/ci.json`: regenerated on the tuned presets (`pnpm --filter @game/sim drift -- --update`).

## Re-run after the review fixes (2026-12-31)

The Stage 3 review found bugs that changed bot play: the trader's counter-offers paid more instead of less, a mortgage-transfer interrupt below the top of the stack was never answered, a planned but dropped proposal still raised the bot's next price, and 30-second on-turn proposals ran past party12's 45 s turn budget (9.8% of turns ended by the timer). After the fixes trades go through as intended, and the runner ends a turn rather than start something the turn clock cannot fit. Seats now get a per-game permutation of the mix, so at 2 players every pairing of strategies meets.

Same tuning seeds (1,000,001 onward), table mix, party12 × 12, levers on top of the tuned board unless stated. "≤ 3" is the share of games whose first set came in round 3 or earlier.

| levers | games | median min | p90 min | rounds | stalemate % | first set p25/p50/p75 (≤ 3) | seat pp (95% CI) | first-last third pp |
|---|---|---|---|---|---|---|---|---|
| tuned (rents ×1.5, 1,900 cash) | 2000 | 91.4 | 130.6 | 30 | 0.60 | 2 / 3 / 4 | 6.5 (5.0-8.5) | 3.7 |
| Stage 2 board (rents ×1.0, 2,100 cash) | 1000 | 121.5 | 183.7 | 45 | 2.60 | 2 / 4 / 5 | 5.3 (4.8-8.5) | 4.1 |
| rentScale 1.2 | 3000 | 104.5 | 152.9 | 36 | 1.47 | 2 / 3 / 4 (52.4%) | 5.0 (3.9-6.5) | 2.7 |
| rentScale 1.3 | 3000 | 99.3 | 143.5 | 33 | 1.07 | 2 / 3 / 4 (52.5%) | 6.0 (4.8-7.7) | 3.7 |
| rentScale 1.4 | 3000 | 95.5 | 137.9 | 31 | 0.93 | 2 / 3 / 4 (52.5%) | 6.7 (5.3-8.2) | 3.5 |
| startingCash 1500 | 1000 | 89.3 | 126.2 | 28 | 0.30 | 2 / 3 / 5 | 8.5 (6.8-11.7) | 5.2 |
| startingCash 1700 | 1000 | 90.3 | 132.4 | 29 | 0.80 | 2 / 3 / 4 | 7.6 (6.3-10.3) | 4.8 |
| rentScale 1.2, startingCash 1600 | 1000 | 103.2 | 146.7 | 34 | 0.60 | 2 / 3 / 4 | 6.0 (5.1-9.2) | 4.1 |
| boostDie off | 1000 | 109.4 | 162.9 | 37 | 0.80 | 4 / 6 / 8 | 6.9 (5.9-9.8) | 5.0 |

What this showed:

1. **Games got shorter** (median 105 → 91 minutes on the tuned board). Working trades complete sets sooner, and fewer turns run to the timer.
2. **The first set now comes in round 3** (median), below the gate's 4-8 window. No economy lever moves it: across rents ×1.0-1.5 and cash 1,500-2,100 the mean stays at 3.6-3.8 and 52% of games have a set by round 3. Sets now come from trades, which rents and cash do not slow. Only the boost die moves it (off: round 6), and the plan keeps the boost die on at 10-12 players (plan §5.4).
3. **Seat spread is unchanged in kind.** The first-third minus last-third gap is 2.7-5.2 pp in every row, so the first-mover effect is still there.
4. **No re-tune.** Rents ×1.5 and 1,900 cash stay. Lower rents add length and stalemates without helping the first set or the seat spread. The first-set miss goes to ADR 0005 as an open question next to the seat spread.
5. **Selection bias in the earlier choice:** row 17 was picked from 25 candidates on the seeds it was scored on (4.4 pp), then gave 5.2 pp on fresh seeds. The fresh-seed numbers in the report are the ones to use, with the bootstrap interval the report now prints.
