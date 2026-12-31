// pnpm --filter @game/sim tune -- --preset party12 --players 12 --stage grid|refine|confirm
//   [--games N] [--parallel P] [--budget-cpu-h 2] [--out tools/sim/out/tune-<id>.json]
// Balance tuning (stage3-design §8.3). Every candidate runs the same tuning seeds (1,000,001
// onward) with the table mix, so differences come from the levers. Stages add to one file:
// grid (coarse, 400 games), refine (coordinate moves from the best 3, 1,000 games), confirm
// (the winner on 10,000 fresh nightly seeds, with the gate). Bot parameters are never levers (D10).
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BOARD_DEFAULT_LEVERS, PRESETS, contentPort } from "@game/content";
import { canonicalJson } from "@game/engine";
import { has, int, str, writeFile } from "./cli-util";
import type { Levers } from "./levers";
import type { CellReport } from "./metrics";
import { GATE_MIX } from "./mixes";
import { buildReport, gateChecks, gateFailures, type GateCheck } from "./report";
import { runJobs } from "./run-jobs";
import { allJobs, type Spec } from "./specs";

export const TUNING_SEED = 1_000_001;

/** Lever ranges and steps (§8.2), per preset where the board sets the scale. */
export interface LeverSpace {
  rentScale: number[];
  buildRentScale: number[];
  startingCash: number[];
  stock: { small: number; large: number }[];
  salary: number[];
  unimprovedSetMultiplier: number[];
  boostDie: boolean[];
  buildCostScale: number[];
}

const steps = (lo: number, hi: number, step: number): number[] => {
  const out: number[] = [];
  for (let x = lo; x <= hi + 1e-9; x += step) out.push(Math.round(x * 100) / 100);
  return out;
};

export function leverSpace(preset: string): LeverSpace {
  const common = { rentScale: steps(0.8, 1.6, 0.1), buildRentScale: steps(0.8, 1.3, 0.1), unimprovedSetMultiplier: [2, 3], boostDie: [false, true], buildCostScale: steps(0.8, 1.2, 0.1) };
  if (preset === "party12")
    return { ...common, startingCash: steps(1500, 2400, 100), stock: [36, 40, 44, 48, 52, 56].map((small, i) => ({ small, large: Math.min(20, 12 + 2 * i) })), salary: steps(200, 360, 20) };
  if (preset === "mid")
    return { ...common, startingCash: steps(1300, 2200, 100), stock: [32, 36, 40, 44, 48].map((small, i) => ({ small, large: 12 + i })), salary: steps(180, 300, 20) };
  return { ...common, startingCash: steps(1100, 2000, 100), stock: [28, 32, 36, 40].map((small, i) => ({ small, large: 10 + i })), salary: steps(160, 260, 20) };
}

/** The three stock pairs the grid tries (§8.3 step 2). */
const GRID_STOCK: Record<string, { small: number; large: number }[]> = {
  party12: [{ small: 40, large: 15 }, { small: 48, large: 18 }, { small: 56, large: 20 }],
  mid: [{ small: 32, large: 12 }, { small: 40, large: 15 }, { small: 48, large: 18 }],
  classic: [{ small: 28, large: 10 }, { small: 32, large: 12 }, { small: 40, large: 15 }],
};

/** Lower is better (§8.3 step 3). */
export function objective(c: CellReport): number {
  const set = c.firstSetRound.n > 0 ? c.firstSetRound.p50 : 99;
  const outside = set < 5 ? 5 - set : set > 7 ? set - 7 : 0;
  const v = Math.abs(c.minutes.p50 - 102) / 10 + (4 * Math.max(0, c.minutes.p90 - 160)) / 10 + 100 * Math.max(0, c.stalemateRate - 0.01) + 2 * outside + Math.max(0, c.seat.spreadPp - 3);
  return Math.round(v * 1000) / 1000;
}

export interface Candidate {
  levers: Levers;
  games: number;
  seed: number;
  objective: number;
  summary: { minutesP50: number; minutesP90: number; stalemateRate: number; firstSetP50: number; seatSpreadPp: number; rejectRate: number };
  cell: CellReport;
}

export interface TuneFile {
  id: string;
  preset: string;
  players: number;
  mix: string;
  grid: Candidate[];
  refine: Candidate[];
  confirm: (Candidate & { gate: GateCheck[]; pass: boolean }) | null;
}

const key = (l: Levers): string => canonicalJson(l);

async function evaluate(preset: string, players: number, levers: Levers, games: number, seed: number, parallel: number): Promise<{ c: Candidate; cpuMs: number }> {
  const spec: Spec = { id: "tune", cells: [{ preset, players, mix: GATE_MIX, games, seed, levers }], gate: [] };
  const jobs = allJobs(spec);
  const { records, cpuMs } = await runJobs(spec, jobs, { parallel, every: 1_000_000 });
  const { report, problems } = buildReport(spec, records, { generatedAt: "", gitSha: null, cpuMs, wallMs: 0, node: "" });
  if (problems.length > 0) throw new Error(`tune run problems: ${problems.join("; ")}`);
  const cell = report.cells[0]!;
  return {
    cpuMs,
    c: {
      levers,
      games,
      seed,
      objective: objective(cell),
      summary: { minutesP50: cell.minutes.p50, minutesP90: cell.minutes.p90, stalemateRate: cell.stalemateRate, firstSetP50: cell.firstSetRound.p50, seatSpreadPp: cell.seat.spreadPp, rejectRate: cell.ops.rejectRate },
      cell,
    },
  };
}

const fmt = (c: Candidate) =>
  `obj ${c.objective} | min ${c.summary.minutesP50}/${c.summary.minutesP90} | stalemate ${(c.summary.stalemateRate * 100).toFixed(2)}% | set ${c.summary.firstSetP50} | seat ${c.summary.seatSpreadPp} pp | ${JSON.stringify(c.levers)}`;

/** Grid levers: rentScale x startingCash x stock, the rest at today's values. */
export function gridCandidates(preset: string): Levers[] {
  const sp = leverSpace(preset);
  const out: Levers[] = [];
  for (const rentScale of sp.rentScale) for (const startingCash of sp.startingCash) for (const stock of GRID_STOCK[preset] ?? [sp.stock[0]!]) out.push({ rentScale, startingCash, stock });
  return out;
}

/** Every other value of a list (keeps the ends). */
const thin = (xs: number[]): number[] => xs.filter((_, i) => i % 2 === 0 || i === xs.length - 1);

/** Neighbours of l: one step up or down on one lever, in the §8.3 step 4 order. */
export function neighbours(preset: string, l: Levers, base: Required<Pick<Levers, "startingCash" | "salary" | "stock" | "boostDie" | "unimprovedSetMultiplier">>): Levers[] {
  const sp = leverSpace(preset);
  const out: Levers[] = [];
  // An unset board lever means the board's own default (party60: the tuned rents), not 1.
  const board = PRESETS.find((x) => x.id === preset)?.board;
  const def = (board && BOARD_DEFAULT_LEVERS[board]) || { rentScale: 1, buildRentScale: 1, buildCostScale: 1 };
  const moveNum = (name: "rentScale" | "buildRentScale" | "startingCash" | "salary" | "unimprovedSetMultiplier" | "buildCostScale", values: number[], cur: number) => {
    const i = values.findIndex((v) => Math.abs(v - cur) < 1e-9);
    for (const j of i < 0 ? [] : [i - 1, i + 1]) if (j >= 0 && j < values.length) out.push({ ...l, [name]: values[j]! });
  };
  moveNum("rentScale", sp.rentScale, l.rentScale ?? def.rentScale);
  moveNum("buildRentScale", sp.buildRentScale, l.buildRentScale ?? def.buildRentScale);
  moveNum("startingCash", sp.startingCash, l.startingCash ?? base.startingCash);
  const st = l.stock ?? base.stock;
  const si = sp.stock.findIndex((s) => s.small === st.small);
  for (const j of si < 0 ? [] : [si - 1, si + 1]) if (j >= 0 && j < sp.stock.length) out.push({ ...l, stock: sp.stock[j]! });
  moveNum("salary", sp.salary, l.salary ?? base.salary);
  moveNum("unimprovedSetMultiplier", sp.unimprovedSetMultiplier, l.unimprovedSetMultiplier ?? base.unimprovedSetMultiplier);
  out.push({ ...l, boostDie: !(l.boostDie ?? base.boostDie) });
  moveNum("buildCostScale", sp.buildCostScale, l.buildCostScale ?? def.buildCostScale);
  return out;
}

export function tuneMarkdown(t: TuneFile): string {
  const lines = [`# Tuning ${t.id} (${t.mix} mix)`, ""];
  const all = [...t.grid, ...t.refine].sort((a, b) => a.objective - b.objective);
  lines.push(`Candidates: ${t.grid.length} grid, ${t.refine.length} refine.`, "", "## Top 20 by objective", "");
  for (const c of all.slice(0, 20)) lines.push(`- ${c.games} games: ${fmt(c)}`);
  if (t.confirm) {
    lines.push("", `## Confirm (${t.confirm.games} games, seeds from ${t.confirm.seed}): ${t.confirm.pass ? "PASS" : "FAIL"}`, "", `- ${fmt(t.confirm)}`);
    for (const g of t.confirm.gate) lines.push(`- ${g.metric}: ${g.value} (${g.limit}) ${g.pass ? "ok" : "FAIL"}`);
  }
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<number> {
  const preset = str("preset") ?? "party12";
  const p = PRESETS.find((x) => x.id === preset);
  if (!p) throw new Error(`unknown preset ${preset}`);
  const players = int("players", p.players[1]);
  const stage = str("stage") ?? "grid";
  const parallel = Math.max(1, int("parallel", 4));
  const id = `${preset}x${players}`;
  const out = str("out") ?? fileURLToPath(new URL(`../out/tune-${id}.json`, import.meta.url));
  const t: TuneFile = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as TuneFile) : { id, preset, players, mix: GATE_MIX, grid: [], refine: [], confirm: null };
  const save = () => {
    writeFile(out, `${JSON.stringify(t, null, 2)}\n`);
    writeFile(out.replace(/\.json$/, ".md"), tuneMarkdown(t));
  };
  const seen = new Map([...t.grid, ...t.refine].map((c) => [`${c.games}|${key(c.levers)}`, c]));
  const run = async (levers: Levers, games: number, into: Candidate[]): Promise<{ c: Candidate; cpuMs: number }> => {
    const k = `${games}|${key(levers)}`;
    const old = seen.get(k);
    if (old) return { c: old, cpuMs: 0 };
    const r = await evaluate(preset, players, levers, games, TUNING_SEED, parallel);
    into.push(r.c);
    seen.set(k, r.c);
    save();
    console.error(`${into.length}: ${fmt(r.c)} (${Math.round(r.cpuMs / 1000)} CPU-s)`);
    return r;
  };

  if (stage === "grid") {
    const games = int("games", 400);
    const budgetMs = Number(str("budget-cpu-h") ?? "2") * 3_600_000;
    let sp = leverSpace(preset);
    // Measure one candidate first, then cut the ranges until the grid fits the budget (§8.3 step 2).
    const first = await run({}, games, t.grid);
    const perCandidate = Math.max(1, first.cpuMs || 1);
    let rent = sp.rentScale;
    let cash = sp.startingCash;
    const stocks = GRID_STOCK[preset]!.length;
    while (rent.length * cash.length * stocks * perCandidate > budgetMs && (rent.length > 3 || cash.length > 3)) {
      if (cash.length >= rent.length) cash = thin(cash);
      else rent = thin(rent);
    }
    sp = { ...sp, rentScale: rent, startingCash: cash };
    const grid = gridCandidates(preset).filter((l) => sp.rentScale.includes(l.rentScale!) && sp.startingCash.includes(l.startingCash!));
    console.error(`grid: ${grid.length} candidates x ${games} games (about ${Math.round((grid.length * perCandidate) / 3_600_000 * 10) / 10} CPU-h)`);
    for (const l of grid) await run(l, games, t.grid);
  } else if (stage === "refine") {
    const games = int("games", 1000);
    if (t.grid.length === 0) throw new Error("run --stage grid first");
    const r0 = contentPort.resolveRules({ preset }, players);
    if (!r0.ok) throw new Error(`preset does not resolve: ${r0.msg}`);
    const base = { startingCash: r0.rules.startingCash, salary: r0.rules.salary, stock: r0.rules.stock, boostDie: r0.rules.boostDie, unimprovedSetMultiplier: r0.rules.unimprovedSetMultiplier };
    const starts = [...t.grid].sort((a, b) => a.objective - b.objective).slice(0, 3);
    for (const s of starts) {
      let best = (await run(s.levers, games, t.refine)).c;
      for (let changed = true; changed; ) {
        changed = false;
        for (const n of neighbours(preset, best.levers, base)) {
          const c = (await run(n, games, t.refine)).c;
          if (c.objective < best.objective) {
            best = c;
            changed = true;
          }
        }
      }
      console.error(`refine from ${key(s.levers)}: ${fmt(best)}`);
    }
  } else if (stage === "confirm") {
    const games = int("games", 10_000);
    const pool = t.refine.length > 0 ? t.refine : t.grid;
    if (pool.length === 0) throw new Error("run --stage grid (and refine) first");
    const maxGames = Math.max(...pool.map((c) => c.games));
    const winner = pool.filter((c) => c.games === maxGames).sort((a, b) => a.objective - b.objective)[0]!;
    const levers = str("levers") ? (JSON.parse(str("levers")!) as Levers) : winner.levers;
    // Fresh seeds: the nightly ones, not the tuning seeds.
    const { c } = await evaluate(preset, players, levers, games, 1, parallel);
    const gate = gateChecks(c.cell);
    t.confirm = { ...c, gate, pass: gateFailures(gate).length === 0 };
    save();
    console.error(`confirm: ${fmt(c)} -> ${t.confirm.pass ? "PASS" : "FAIL"}`);
  } else throw new Error(`--stage must be grid, refine or confirm`);
  save();
  console.log(tuneMarkdown(t));
  console.error(`wrote ${out}`);
  return stage === "confirm" && t.confirm && !t.confirm.pass && !has("no-fail") ? 1 : 0;
}

if (process.argv[1]?.endsWith("tune.ts")) process.exitCode = await main();
