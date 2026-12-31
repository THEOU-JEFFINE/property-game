// pnpm --filter @game/sim balance -- --spec ci|nightly [--shards N --shard-index I] [--parallel P]
//   [--out file.json] [--md file.md] [--baseline file.json [--subset-baseline]] [--strict] [--check]
// Local cells: --preset party12,auto --players 12 --mix table,all5 --games 200 --seed 1
//   [--time-scale 1.2] (every think time x1.2, for sensitivity).
// --write-baseline nightly: also write the report (no meta) as baseline/nightly.json, e.g. from
//   the 10k-game table run, whose cells and seeds are the nightly table cells.
// With --shard-index, writes a shard file of game records for balance:merge; otherwise writes the
// full report. Exit 1 on failed games, dead ends, bot rejects over 1%, a failed gate or drift.
import { baselinePath, has, int, list, meta, progressLogger, str, warnIfDirty, writeFile } from "./cli-util";
import { MIX_IDS } from "./mixes";
import { finish, type ShardFile } from "./outputs";
import { buildReport, opsProblems, reportJson, stripMeta } from "./report";
import { runJobs } from "./run-jobs";
import { allJobs, localSpec, shardJobs, specById, type Spec } from "./specs";

function specFromArgs(): Spec {
  const id = str("spec");
  if (id && id !== "local") return specById(id);
  const mixes = list("mix") ?? ["table"];
  for (const m of mixes) if (!(MIX_IDS as readonly string[]).includes(m)) throw new Error(`unknown mix ${m}`);
  return localSpec({
    presets: list("preset") ?? ["auto"],
    players: (list("players") ?? ["12"]).map(Number),
    mixes,
    games: int("games", 100),
    seed: int("seed", 1),
    timeScale: str("time-scale") === undefined ? undefined : Number(str("time-scale")),
  });
}

async function main(): Promise<number> {
  const t0 = Date.now();
  const spec = specFromArgs();
  const parallel = Math.max(1, int("parallel", 1));
  const shards = Math.max(1, int("shards", 1));
  const shardIndex = has("shard-index") ? int("shard-index", 0) : null;
  if (shardIndex !== null && shardIndex >= shards) throw new Error(`--shard-index ${shardIndex} is not below --shards ${shards}`);
  const jobs = shardIndex === null ? allJobs(spec) : shardJobs(allJobs(spec), shards, shardIndex);
  console.error(`spec ${spec.id}: ${spec.cells.length} cells, ${jobs.length} games${shardIndex === null ? "" : ` (shard ${shardIndex} of ${shards})`}, ${parallel} processes`);
  const { records, cpuMs } = await runJobs(spec, jobs, { parallel, strict: has("strict"), check: has("check"), onProgress: progressLogger(jobs.length, parallel), every: 250 });

  if (shardIndex !== null) {
    const out = str("out") ?? `shard-${shardIndex}.json`;
    const file: ShardFile = { spec, shard: shardIndex, shards, cpuMs, records };
    writeFile(out, JSON.stringify(file));
    const failed = records.filter((r) => r.failure);
    for (const r of failed.slice(0, 10)) console.error(`FAIL ${r.preset}x${r.players}x${r.mix} seed ${r.seed}: ${r.failure}`);
    console.error(`wrote ${records.length} records to ${out} (${Math.round(cpuMs / 1000)} CPU-s, ${Math.round((Date.now() - t0) / 1000)} s)`);
    return failed.length > 0 ? 1 : 0;
  }

  const { report, problems } = buildReport(spec, records, meta(cpuMs, t0));
  const wb = str("write-baseline");
  if (wb) {
    const bad = [...problems, ...opsProblems(report)];
    if (bad.length > 0) console.error(`not writing baseline ${wb}: ${bad.join("; ")}`);
    else {
      warnIfDirty(baselinePath(wb));
      writeFile(baselinePath(wb), reportJson({ ...stripMeta(report), spec: wb }));
      console.error(`wrote ${baselinePath(wb)}`);
    }
  }
  return finish(report, problems);
}

process.exitCode = await main();
