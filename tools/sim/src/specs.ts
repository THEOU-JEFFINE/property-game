// Run specs (stage3-design §9.1): lists of cells, which of them are gate cells, and how the
// games split into shards and processes.
import { PRESETS, presetForPlayerCount } from "@game/content";
import type { Levers } from "./levers";
import { GATE_MIX, MIX_IDS } from "./mixes";

export interface Cell {
  preset: string;
  players: number;
  mix: string;
  games: number;
  /** Game i of the cell uses seed + i. */
  seed: number;
  levers?: Levers | undefined;
  /** Think-time multiplier for sensitivity runs (default 1). */
  timeScale?: number | undefined;
}

export interface Spec {
  id: string;
  cells: Cell[];
  /** Ids of the cells the balance gate checks (stage3-design §8.1). */
  gate: string[];
}

export const cellId = (c: Pick<Cell, "preset" | "players" | "mix">): string => `${c.preset}x${c.players}x${c.mix}`;

/** The cell the Stage 3 exit criteria are measured on. */
export const GATE_CELL = cellId({ preset: "party12", players: 12, mix: GATE_MIX });

/** Cells sorted by preset, players, mix (the report order). */
export function sortCells<T extends Pick<Cell, "preset" | "players" | "mix">>(cells: readonly T[]): T[] {
  return [...cells].sort((a, b) => (a.preset < b.preset ? -1 : a.preset > b.preset ? 1 : a.players - b.players || (a.mix < b.mix ? -1 : a.mix > b.mix ? 1 : 0)));
}

/**
 * CI spec: three table cells. Measured at about 0.21 CPU-s per game over this mix, so 1,000
 * games are about 215 CPU-s: under a minute of wall time on 4 processes.
 */
export const CI_GAMES = { party12: 400, mid: 300, classic: 300 } as const;

export function ciSpec(): Spec {
  return {
    id: "ci",
    cells: sortCells([
      { preset: "party12", players: 12, mix: GATE_MIX, games: CI_GAMES.party12, seed: 1 },
      { preset: "mid", players: 8, mix: GATE_MIX, games: CI_GAMES.mid, seed: 1 },
      { preset: "classic", players: 4, mix: GATE_MIX, games: CI_GAMES.classic, seed: 1 },
    ]),
    gate: [],
  };
}

export const NIGHTLY_COUNTS = [2, 4, 6, 8, 10, 12] as const;
/**
 * Games per cell. The table mix at the home counts always gets 10k (D8). The budget allows 10k
 * for the other mixes too: 46 cells, 460k games, about 30 CPU-hours (stalemate-heavy 12-player
 * mixes cost about 0.5 CPU-s a game), run as 12 shards of 4 processes in nightly.yml.
 */
export const NIGHTLY_GAMES = { table: 10_000, otherMixes: 10_000, edges: 10_000 } as const;
/** Counts just outside each preset's range, with the table mix: are the auto boundaries right? */
export const NIGHTLY_EDGES = [
  { preset: "classic", players: 8 },
  { preset: "mid", players: 6 },
  { preset: "mid", players: 10 },
  { preset: "party12", players: 8 },
] as const;

/** Nightly spec (D8): each count on the preset auto picks for it, x every mix, plus edge cells. */
export function nightlySpec(games: { table: number; otherMixes: number; edges: number } = NIGHTLY_GAMES): Spec {
  const cells: Cell[] = [];
  for (const n of NIGHTLY_COUNTS) {
    const preset = presetForPlayerCount(n).id;
    for (const mix of MIX_IDS) cells.push({ preset, players: n, mix, games: mix === GATE_MIX ? games.table : games.otherMixes, seed: 1 });
  }
  for (const e of NIGHTLY_EDGES) cells.push({ ...e, mix: GATE_MIX, games: games.edges, seed: 1 });
  return { id: "nightly", cells: sortCells(cells), gate: [GATE_CELL] };
}

/** A spec from CLI flags: every preset x players x mix given. */
export function localSpec(o: { presets: string[]; players: number[]; mixes: string[]; games: number; seed: number; levers?: Levers | undefined; timeScale?: number | undefined }): Spec {
  const cells: Cell[] = [];
  for (const preset of o.presets) {
    if (preset !== "auto" && !PRESETS.some((p) => p.id === preset)) throw new Error(`unknown preset ${preset}`);
    for (const players of o.players) {
      const id = preset === "auto" ? presetForPlayerCount(players).id : preset;
      for (const mix of o.mixes) cells.push({ preset: id, players, mix, games: o.games, seed: o.seed, ...(o.levers ? { levers: o.levers } : {}), ...(o.timeScale !== undefined && o.timeScale !== 1 ? { timeScale: o.timeScale } : {}) });
    }
  }
  const spec: Spec = { id: "local", cells: sortCells(cells), gate: [] };
  if (spec.cells.some((c) => cellId(c) === GATE_CELL)) spec.gate.push(GATE_CELL);
  return spec;
}

export function specById(id: string): Spec {
  if (id === "ci") return ciSpec();
  if (id === "nightly") return nightlySpec();
  throw new Error(`unknown spec ${id} (ci, nightly; or pass --preset/--players/--mix for a local run)`);
}

/** One game to run: cell index in the spec and seed. */
export interface Job {
  cell: number;
  seed: number;
}

/** Every game of the spec, in cell order then seed order. */
export function allJobs(spec: Spec): Job[] {
  return spec.cells.flatMap((c, cell) => Array.from({ length: c.games }, (_, i) => ({ cell, seed: c.seed + i })));
}

/** Jobs of shard i of n (interleaved, so every shard gets a fair share of every cell). */
export const shardJobs = (jobs: readonly Job[], shards: number, index: number): Job[] => jobs.filter((_, j) => j % shards === index);
