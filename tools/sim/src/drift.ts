// Drift gate (stage3-design §9.3): a run against a committed baseline. Runs are deterministic on
// fixed seeds, so any change comes from the code, and a deliberate one is re-baselined. Fails on
// a change over 15% of median or p90 minutes, a stalemate-rate change over max(15%, 1.5 games),
// a stalemate rate that crosses the 2% gate limit, or a cell missing on either side. Median
// rounds and seat spread are shown, never failed.
import type { CellReport } from "./metrics";
import type { DriftRow, SimReport } from "./report";
import { cellId } from "./specs";

export const DRIFT_REL = 0.15;
/** The stalemate floor in games: one or two games' change stays noise-free on fixed seeds. */
export const STALEMATE_FLOOR_GAMES = 1.5;
/** The gate limit on the stalemate rate (plan §13 Stage 3 exit). */
export const STALEMATE_LIMIT = 0.02;

const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;

/** Allowed absolute change of the stalemate rate at this baseline rate and game count. */
export function stalemateAllowed(base: number, games: number): number {
  return Math.max(DRIFT_REL * base, STALEMATE_FLOOR_GAMES / Math.max(1, games));
}

function cellRows(id: string, base: CellReport, now: CellReport): DriftRow[] {
  const rel = (metric: string, b: number, v: number): DriftRow => {
    const allowed = r4(DRIFT_REL * b);
    return { cell: id, metric, base: b, value: v, allowed, pass: Math.abs(v - b) <= allowed };
  };
  const stAllowed = r4(stalemateAllowed(base.stalemateRate, now.games));
  const info = (metric: string, b: number, v: number): DriftRow => ({ cell: id, metric, base: b, value: v, allowed: 0, pass: true, info: true });
  return [
    rel("median minutes", base.minutes.p50, now.minutes.p50),
    rel("p90 minutes", base.minutes.p90, now.minutes.p90),
    { cell: id, metric: "stalemate rate", base: base.stalemateRate, value: now.stalemateRate, allowed: stAllowed, pass: Math.abs(now.stalemateRate - base.stalemateRate) <= stAllowed },
    // Crossing the gate limit fails even inside the relative allowance.
    { cell: id, metric: "stalemate rate crosses 2%", base: base.stalemateRate, value: now.stalemateRate, allowed: STALEMATE_LIMIT, pass: !(base.stalemateRate < STALEMATE_LIMIT && now.stalemateRate >= STALEMATE_LIMIT) },
    info("median rounds", base.rounds.p50, now.rounds.p50),
    info("seat spread pp", base.seat.spreadPp, now.seat.spreadPp),
  ];
}

/**
 * Drift rows of a run against a baseline (both full reports, meta ignored). With subset, the
 * baseline may hold only some of the run's cells (the nightly baseline has the table cells);
 * a run cell it lacks is an info row, not a failure.
 */
export function compareDrift(run: Pick<SimReport, "cells">, baseline: Pick<SimReport, "cells">, o: { subset?: boolean } = {}): DriftRow[] {
  const base = new Map(baseline.cells.map((c) => [cellId(c), c]));
  const now = new Map(run.cells.map((c) => [cellId(c), c]));
  const rows: DriftRow[] = [];
  for (const [id, c] of now) {
    const b = base.get(id);
    if (b) rows.push(...cellRows(id, b, c));
    else if (!o.subset) rows.push({ cell: id, metric: "missing in baseline", base: 0, value: c.games, allowed: 0, pass: false });
  }
  for (const [id, b] of base) if (!now.has(id)) rows.push({ cell: id, metric: "missing in run", base: b.games, value: 0, allowed: 0, pass: false });
  return rows;
}

export const driftPasses = (rows: readonly DriftRow[]): boolean => rows.every((r) => r.pass);
