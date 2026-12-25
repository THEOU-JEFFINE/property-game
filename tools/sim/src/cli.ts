// pnpm --filter @game/sim invariants -- --games 10000 --players 12 --seed 1 [--profile mixed|churn|economy] [--max-steps 50000] [--max-rounds 0] [--every 0] [--private-every 20]
// --private-every N runs every seed divisible by N with privateTrades and the convergence oracle (0 = none).
// --every N checks the sampled invariants (legal command re-run, views, JSON round trip) every
// N steps instead of the defaults (3 and 5). Exit code 1 on any invariant failure or dead end.
// Step- or round-capped games are listed apart, not counted as failures.
import { DEFAULT_MAX_STEPS, DEFAULT_PRIVATE_EVERY, PROFILES, runInvariantGames, type ProfileName } from "./invariants";

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = Number(process.argv[i + 1]);
  if (!Number.isInteger(v) || v < 0) throw new Error(`--${name} needs a whole number`);
  return v;
}

const games = arg("games", 100);
const players = arg("players", 12);
const seed = arg("seed", 1);
const maxSteps = arg("max-steps", DEFAULT_MAX_STEPS);
const maxRounds = arg("max-rounds", 0);
const every = arg("every", 0);
const privateEvery = arg("private-every", DEFAULT_PRIVATE_EVERY);
const pi = process.argv.indexOf("--profile");
const profile = (pi < 0 ? "mixed" : process.argv[pi + 1]) as ProfileName;
if (!(profile in PROFILES)) throw new Error(`--profile must be one of ${Object.keys(PROFILES).join(", ")}`);
const started = performance.now();

const rep = runInvariantGames({
  games,
  players,
  seed,
  profile,
  maxSteps,
  maxRounds,
  legalEvery: every || undefined,
  viewsEvery: every || undefined,
  privateEvery,
  onGame: (g) => {
    if (g.failure) console.error(`FAIL seed ${g.seed}: ${g.failure}`);
    const done = g.seed - seed + 1;
    if (done % 500 === 0) console.log(`${done}/${games} games, ${Math.round((performance.now() - started) / 1000)} s`);
  },
});

console.log(
  JSON.stringify(
    {
      games: rep.games,
      privateGames: rep.privateGames,
      players,
      seed,
      profile,
      maxSteps,
      maxRounds,
      checkEvery: every || "default (legal 3, views 5)",
      failures: rep.failures.length,
      deadEnds: rep.deadEnds,
      gameOver: rep.ended,
      endReasons: rep.endReasons,
      capped: rep.capped.length,
      cappedSeeds: rep.capped.slice(0, 20),
      medianRounds: rep.medianRounds,
      medianRoundsEnded: rep.medianRoundsEnded,
      medianSteps: rep.medianSteps,
      steps: rep.steps,
      gamesWithFeature: rep.features,
      seconds: Math.round((performance.now() - started) / 1000),
    },
    null,
    2,
  ),
);
process.exitCode = rep.failures.length > 0 || rep.deadEnds > 0 ? 1 : 0;
