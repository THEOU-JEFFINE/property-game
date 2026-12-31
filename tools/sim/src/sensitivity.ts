// pnpm --filter @game/sim sensitivity -- [--games 2000] [--seed 1] [--parallel 4] [--scales 0.8,1,1.2,1.5]
// Gate metrics of party12 x 12 x table with every think time scaled. The human-time model is a
// guess, so the gate "pass" holds only near the guessed seconds: this shows how near.
import { int, list } from "./cli-util";
import { buildReport, gateChecks } from "./report";
import { runJobs } from "./run-jobs";
import { allJobs, GATE_CELL, localSpec } from "./specs";

const games = int("games", 2000);
const seed = int("seed", 1);
const parallel = Math.max(1, int("parallel", 4));
const scales = (list("scales") ?? ["0.8", "1", "1.2", "1.5"]).map(Number);
const META = { generatedAt: "", gitSha: null, cpuMs: 0, wallMs: 0, node: process.version };

const rows: string[] = [];
for (const timeScale of scales) {
  const spec = localSpec({ presets: ["party12"], players: [12], mixes: ["table"], games, seed, timeScale });
  const { records } = await runJobs(spec, allJobs(spec), { parallel });
  const cell = buildReport(spec, records, META).report.cells[0]!;
  const g = gateChecks(cell);
  const v = (m: string) => g.find((x) => x.metric === m)!;
  const mark = (m: string) => `${v(m).value}${v(m).pass ? "" : " (miss)"}`;
  rows.push(
    `| x${timeScale} | ${mark("median minutes")} | ${mark("p90 minutes")} | ${(cell.stalemateRate * 100).toFixed(2)}%${v("stalemate rate").pass ? "" : " (miss)"} | ${cell.rounds.p50} | ${mark("median first-set round")} | ${mark("seat spread pp")} | ${(cell.turnBudgetTimeoutShare * 100).toFixed(1)}% |`,
  );
  console.error(`x${timeScale} done`);
}
console.log(`Sensitivity: ${GATE_CELL}, ${games} games per scale, seeds ${seed}-${seed + games - 1}`);
console.log("");
console.log("| think-time scale | median min | p90 min | stalemate | rounds p50 | first set | seat spread pp | turns timed out |");
console.log("|---|---|---|---|---|---|---|---|");
for (const r of rows) console.log(r);
