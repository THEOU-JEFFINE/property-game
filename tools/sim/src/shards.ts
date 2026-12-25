// The Stage 2 10k invariant run in parallel shards, merged into one report.
// pnpm --filter @game/sim invariants:10k [-- --games 10000 --shards 10 --seed 1 --every 1]
// Each shard is a cli.ts process over its own seed range. Exit 1 on any failure or dead end.
// --shard-index I: run only shard I of the --shards N here (one CI matrix job each), split
// into --parallel P processes over consecutive seed ranges (default 1; nightly CI uses the
// runner's cores).
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = Number(process.argv[i + 1]);
  if (!Number.isInteger(v) || v < 0) throw new Error(`--${name} needs a whole number`);
  return v;
}

const games = arg("games", 10_000);
const shards = Math.max(1, arg("shards", 10));
const seed = arg("seed", 1);
const every = arg("every", 1);
const players = arg("players", 12);
const only = process.argv.includes("--shard-index") ? arg("shard-index", 0) : null;
const parallel = Math.max(1, arg("parallel", 1));
if (only !== null && only >= shards) throw new Error(`--shard-index ${only} is not below --shards ${shards}`);
const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

interface ShardReport {
  games: number;
  privateGames: number;
  failures: number;
  deadEnds: number;
  gameOver: number;
  endReasons: Record<string, number>;
  capped: number;
  medianRounds: number;
  steps: number;
  seconds: number;
}

/** Seeds [start, start + n) of shard i of `parts`, over the range [from, from + count). */
function range(from: number, count: number, parts: number, i: number): { start: number; n: number } {
  const per = Math.ceil(count / parts);
  const start = from + i * per;
  return { start, n: Math.max(0, Math.min(per, from + count - start)) };
}

function runShard(i: number, { start, n }: { start: number; n: number }): Promise<{ i: number; code: number; rep: ShardReport | null; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", cli, "--games", String(n), "--players", String(players), "--seed", String(start), "--every", String(every)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (b: Buffer) => {
      out += b;
      for (const line of String(b).split("\n")) if (/games, \d+ s$/.test(line)) console.log(`shard ${i}: ${line}`);
    });
    child.stderr.on("data", (b: Buffer) => {
      err += b;
      process.stderr.write(`shard ${i}: ${b}`);
    });
    child.on("close", (code) => {
      const json = out.slice(out.indexOf("\n{") + 1);
      let rep: ShardReport | null = null;
      try {
        rep = JSON.parse(json) as ShardReport;
      } catch {
        // No report (the shard crashed): counted as broken below.
      }
      resolve({ i, code: code ?? 1, rep, err });
    });
  });
}

const started = Date.now();
// Whole run: one process per shard. One shard (CI matrix job): `parallel` processes over its range.
const jobs =
  only === null
    ? Array.from({ length: shards }, (_, i) => range(seed, games, shards, i))
    : (() => {
        const mine = range(seed, games, shards, only);
        return Array.from({ length: parallel }, (_, i) => range(mine.start, mine.n, parallel, i)).filter((r) => r.n > 0);
      })();
console.log(`seeds ${jobs[0]?.start ?? seed}-${(jobs.at(-1)?.start ?? seed) + (jobs.at(-1)?.n ?? 0) - 1} in ${jobs.length} processes`);
const results = await Promise.all(jobs.map((r, i) => runShard(i, r)));
const sum = (f: (r: ShardReport) => number) => results.reduce((n, r) => n + (r.rep ? f(r.rep) : 0), 0);
const endReasons: Record<string, number> = {};
for (const r of results) for (const [k, v] of Object.entries(r.rep?.endReasons ?? {})) endReasons[k] = (endReasons[k] ?? 0) + v;
const broken = results.filter((r) => r.code !== 0 || !r.rep).map((r) => r.i);
console.log(
  JSON.stringify(
    {
      shard: only,
      processes: jobs.length,
      games: sum((r) => r.games),
      privateGames: sum((r) => r.privateGames),
      players,
      checkEvery: every,
      failures: sum((r) => r.failures),
      deadEnds: sum((r) => r.deadEnds),
      gameOver: sum((r) => r.gameOver),
      endReasons,
      capped: sum((r) => r.capped),
      medianRoundsPerShard: results.map((r) => r.rep?.medianRounds ?? null),
      steps: sum((r) => r.steps),
      brokenShards: broken,
      wallSeconds: Math.round((Date.now() - started) / 1000),
    },
    null,
    2,
  ),
);
process.exitCode = broken.length > 0 || sum((r) => r.failures) > 0 || sum((r) => r.deadEnds) > 0 ? 1 : 0;
