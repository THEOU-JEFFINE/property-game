// Metrics, drift and report on hand-built records (stage3-design §10.2).
import { CLASSIC40 } from "@game/content";
import type { GameState } from "@game/engine";
import { describe, expect, it } from "vitest";
import { compareDrift, driftPasses, stalemateAllowed } from "../src/drift";
import { cellReport, dist, seatSpread } from "../src/metrics";
import { buildReport, gateFailures, reportJson, reportMarkdown, stripMeta, type Meta, type SimReport } from "../src/report";
import { anySetOwned, gini, type GameRecord } from "../src/runner";
import type { Spec } from "../src/specs";

const META: Meta = { generatedAt: "x", gitSha: null, cpuMs: 0, wallMs: 0, node: "x" };

function rec(seed: number, o: Partial<GameRecord> = {}): GameRecord {
  return {
    seed,
    preset: "classic",
    players: 4,
    mix: "table",
    ended: true,
    stalemate: null,
    minutes: 60,
    rounds: 30,
    roundsAt90: 30,
    firstSetRound: 6,
    bankruptAt: [{ minute: 30, round: 15 }, { minute: 45, round: 22 }, { minute: 60, round: 30 }],
    giniCash: [0.1, 0.2, null, null],
    giniNetWorth: [0.15, 0.25, null, null],
    winnerPosition: seed % 4,
    winnerStrategy: "greedy",
    strategies: ["greedy", "setCompleter", "trader", "conservative"],
    turnSec: { n: 10, sum: 200, p50: 20, budgetTimeouts: 1, cutBy: {} },
    ops: { sent: 100, rejected: {}, promptCaps: 0, autoActions: {}, afkStrikes: 0, afkRemovals: 0, offContract: 0 },
    failure: null,
    ...o,
  };
}

describe("metric helpers", () => {
  it("gini: all equal is 0, one holding everything is (n-1)/n, zero mean is 0", () => {
    expect(gini([5, 5, 5, 5])).toBe(0);
    expect(gini([0, 0, 0, 100])).toBeCloseTo(3 / 4, 10);
    expect(gini([0, 0])).toBe(0);
    expect(gini([])).toBe(0);
  });

  it("seat spread and noise", () => {
    const s = seatSpread([30, 25, 25, 20], 100);
    expect(s.winRate).toEqual([0.3, 0.25, 0.25, 0.2]);
    expect(s.spreadPp).toBe(10);
    // 100 x 2 x sqrt(1/4 x 3/4 / 100)
    expect(s.noisePp).toBe(8.7);
    // 10k games at 12 players: about 0.55 pp (§5.7)
    expect(seatSpread(Array.from({ length: 12 }, () => 0), 10_000).noisePp).toBe(0.6);
    // First third (position 0) minus last third (position 3).
    expect(s.thirdsPp).toBe(10);
    expect(s.spreadCi[0]).toBeLessThan(s.spreadCi[1]);
    expect(s.thirdsCi[0]).toBeLessThan(10);
    expect(s.thirdsCi[1]).toBeGreaterThan(10);
    // Deterministic: the bootstrap has a fixed seed.
    expect(seatSpread([30, 25, 25, 20], 100)).toEqual(s);
  });

  it("max-min is biased up by noise; the thirds difference is not", () => {
    const fair = Array.from({ length: 12 }, () => 833);
    const s = seatSpread(fair, 9996);
    expect(s.spreadPp).toBe(0);
    // Resampling noise alone lifts the max-min interval clear of 0 on a perfectly fair table.
    expect(s.spreadCi[0]).toBeGreaterThanOrEqual(0.5);
    expect(s.pSpreadUnder5).toBe(1);
    // The thirds difference is linear in the counts, so its interval sits around 0.
    expect(s.thirdsCi[0]).toBeLessThan(0);
    expect(s.thirdsCi[1]).toBeGreaterThan(0);
  });

  it("dist interpolates percentiles", () => {
    expect(dist([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toEqual({ n: 10, p10: 1.9, p25: 3.3, p50: 5.5, p75: 7.8, p90: 9.1, max: 10, mean: 5.5 });
    expect(dist([]).n).toBe(0);
  });

  it("first set detected when a trade completes a group of an active player", () => {
    const owners: Record<number, string | null> = { 1: "p0", 2: "p1" };
    const state = (o: Record<number, string | null>) =>
      ({
        board: CLASSIC40,
        players: [{ id: "p0", status: "active" }, { id: "p1", status: "active" }, { id: "p2", status: "bankrupt" }],
        properties: Object.fromEntries(CLASSIC40.spaces.filter((s) => "price" in s).map((s) => [s.idx, { owner: o[s.idx] ?? null, mortgaged: false, small: 0, large: false }])),
      }) as unknown as GameState;
    expect(anySetOwned(state(owners))).toBe(false);
    // p1 gives idx 2 to p0 in a trade: group c1 (1, 2) is complete.
    expect(anySetOwned(state({ ...owners, 2: "p0" }))).toBe(true);
    // a bankrupt owner does not count
    expect(anySetOwned(state({ 1: "p2", 2: "p2" }))).toBe(false);
  });
});

describe("cell report", () => {
  it("counts stalemates at the cap, finished-only win rates, never-set games and ops", () => {
    const recs = [
      rec(1),
      rec(2),
      rec(3, { ended: false, stalemate: "minutes", minutes: 360, winnerPosition: null, winnerStrategy: null, firstSetRound: null, bankruptAt: [] }),
      rec(4, { ended: false, stalemate: "rounds", minutes: 360, winnerPosition: null, winnerStrategy: null, ops: { sent: 100, rejected: { "Build:NO_STOCK": 2 }, promptCaps: 1, autoActions: { EndTurn: 3 }, afkStrikes: 3, afkRemovals: 0, offContract: 0 }, turnSec: { n: 10, sum: 200, p50: 20, budgetTimeouts: 1, cutBy: { ProposeTrade: 2 } } }),
    ];
    const c = cellReport(recs.reverse());
    expect(c.games).toBe(4);
    expect(c.finished).toBe(2);
    expect(c.stalemates).toEqual({ total: 2, minutes: 1, rounds: 1, steps: 0 });
    expect(c.stalemateRate).toBe(0.5);
    expect(c.minutes.max).toBe(360);
    expect(c.minutes.p50).toBe(210);
    expect(c.firstSetRound.never).toBe(1);
    expect(c.seat.winRate).toEqual([0, 0.5, 0.5, 0]);
    expect(c.strategy.greedy).toEqual({ seats: 2, wins: 2, winRate: 1 });
    expect(c.bankruptcy[0]).toEqual({ k: 1, share: 0.75, minuteP50: 30, roundP50: 15 });
    expect(c.activeShareAt[0]).toEqual({ minute: 15, share: 1, running: 1 });
    expect(c.activeShareAt.find((a) => a.minute === 60)!.share).toBe(0.4375);
    // Games 1 and 2 ended at minute 60: their winners are not active at 75 (only the two stalemates run).
    expect(c.activeShareAt.find((a) => a.minute === 75)).toEqual({ minute: 75, share: 0.3125, running: 0.5 });
    expect(c.giniCash).toEqual([{ round: 5, p50: 0.1, n: 4 }, { round: 10, p50: 0.2, n: 4 }, { round: 20, p50: 0, n: 0 }, { round: 40, p50: 0, n: 0 }]);
    expect(c.ops).toMatchObject({ sent: 400, rejected: 2, rejectRate: 0.005, rejectedBy: { "Build:NO_STOCK": 2 }, promptCaps: 1, autoActions: { EndTurn: 3 }, afkStrikes: 3 });
    expect(c.turnBudgetTimeoutShare).toBe(0.1);
    expect(c.turnCut).toEqual({ share: 0.05, by: { ProposeTrade: 2 } });
    expect(() => cellReport([rec(1), rec(2, { players: 6 })])).toThrow();
  });
});

const spec: Spec = { id: "local", cells: [{ preset: "classic", players: 4, mix: "table", games: 3, seed: 1 }], gate: [] };

describe("drift", () => {
  const base = buildReport(spec, [rec(1), rec(2), rec(3)], META).report;

  it("an unchanged run has zero drift", () => {
    const rows = compareDrift(base, base);
    expect(driftPasses(rows)).toBe(true);
    expect(rows.filter((r) => !r.info).map((r) => r.metric)).toEqual(["median minutes", "p90 minutes", "stalemate rate", "stalemate rate crosses 2%"]);
  });

  it("fails on a p90-minutes change over 15% with the median unchanged", () => {
    const cell = base.cells[0]!;
    const run = (p90: number) => ({ cells: [{ ...cell, minutes: { ...cell.minutes, p90 } }] });
    expect(driftPasses(compareDrift(run(cell.minutes.p90 * 1.1), base))).toBe(true);
    expect(driftPasses(compareDrift(run(cell.minutes.p90 * 1.2), base))).toBe(false);
  });

  it("fails on a median-minutes change over 15%", () => {
    const run = buildReport(spec, [rec(1, { minutes: 70 }), rec(2, { minutes: 70 }), rec(3, { minutes: 70 })], META).report;
    expect(driftPasses(compareDrift(run, base))).toBe(false);
    const ok = buildReport(spec, [rec(1, { minutes: 68 }), rec(2, { minutes: 68 }), rec(3, { minutes: 68 })], META).report;
    expect(driftPasses(compareDrift(ok, base))).toBe(true);
  });

  it("stalemate drift: 15% or 1.5 games, whichever is more; crossing 2% always fails", () => {
    expect(stalemateAllowed(0.01, 400)).toBeCloseTo(1.5 / 400, 10);
    expect(stalemateAllowed(0.5, 10_000)).toBe(0.075);
    const cell = base.cells[0]!;
    const run = (rate: number, games = 400) => ({ cells: [{ ...cell, games, stalemateRate: rate }] });
    const baseline = (rate: number, games = 400) => ({ cells: [{ ...cell, games, stalemateRate: rate }] });
    // party12 CI cell: 4 of 400 stalemates. One more game is noise; two more (+50%) fail.
    expect(driftPasses(compareDrift(run(0.0125), baseline(0.01)))).toBe(true);
    expect(driftPasses(compareDrift(run(0.015), baseline(0.01)))).toBe(false);
    // A zero baseline at 300 games: one stalemate passes, two fail.
    expect(driftPasses(compareDrift(run(1 / 300, 300), baseline(0, 300)))).toBe(true);
    expect(driftPasses(compareDrift(run(2 / 300, 300), baseline(0, 300)))).toBe(false);
    // Inside 15% but over the gate limit: fails. Already over it in the baseline (classic x 2): only the 15% rule.
    const rows = compareDrift(run(0.0205, 10_000), baseline(0.019, 10_000));
    expect(rows.find((r) => r.metric === "stalemate rate")!.pass).toBe(true);
    expect(rows.find((r) => r.metric === "stalemate rate crosses 2%")!.pass).toBe(false);
    expect(driftPasses(compareDrift(run(0.045, 10_000), baseline(0.044, 10_000)))).toBe(true);
  });

  it("a subset baseline checks only its own cells", () => {
    const other = buildReport({ ...spec, cells: [{ ...spec.cells[0]!, players: 5 }] }, [1, 2, 3].map((s) => rec(s, { players: 5, strategies: ["greedy", "setCompleter", "trader", "conservative", "greedy"] })), META).report;
    const run = { cells: [...base.cells, ...other.cells] };
    expect(driftPasses(compareDrift(run, base, { subset: true }))).toBe(true);
    expect(driftPasses(compareDrift(run, base))).toBe(false);
  });

  it("a cell missing on either side fails", () => {
    const other = buildReport({ ...spec, cells: [{ ...spec.cells[0]!, players: 5 }] }, [1, 2, 3].map((s) => rec(s, { players: 5, strategies: ["greedy", "setCompleter", "trader", "conservative", "greedy"] })), META).report;
    const rows = compareDrift(other, base);
    expect(rows.map((r) => r.metric).sort()).toEqual(["missing in baseline", "missing in run"]);
    expect(driftPasses(rows)).toBe(false);
  });
});

describe("report", () => {
  it("has the schema shape in a fixed key order and flags missing games", () => {
    const { report, problems } = buildReport(spec, [rec(3), rec(1), rec(2)], META);
    expect(problems).toEqual([]);
    expect(Object.keys(report)).toEqual(["schema", "spec", "fingerprint", "cells", "gate", "drift", "meta"]);
    expect(Object.keys(report.fingerprint)).toEqual(["engineVersion", "rulesHash", "boards", "timingTableHash", "timeModelHash", "botsHash"]);
    expect(Object.keys(report.fingerprint.boards)).toEqual(["classic40", "mid48", "party60"]);
    expect(Object.keys(report.cells[0]!).slice(0, 6)).toEqual(["preset", "players", "mix", "games", "finished", "stalemates"]);
    expect(reportJson(stripMeta(report))).toBe(reportJson(stripMeta(buildReport(spec, [rec(1), rec(2), rec(3)], { ...META, cpuMs: 9 }).report)));
    expect(buildReport(spec, [rec(1), rec(2)], META).problems.join()).toMatch(/2 distinct games of 3/);
    expect(buildReport(spec, [rec(1), rec(2), rec(2)], META).problems.length).toBeGreaterThan(0);
  });

  it("markdown renders every section and the gate", () => {
    const gateSpec: Spec = { id: "local", cells: [{ preset: "party12", players: 12, mix: "table", games: 2, seed: 1 }], gate: ["party12x12xtable"] };
    const strategies = Array.from({ length: 12 }, (_, i) => ["greedy", "setCompleter", "trader", "conservative"][i % 4]!);
    const { report } = buildReport(gateSpec, [1, 2].map((s) => rec(s, { preset: "party12", players: 12, strategies })), META);
    report.drift = compareDrift(report, report);
    const md = reportMarkdown(report as SimReport);
    for (const h of ["# Balance report: local", "## Gate", "## Preset party12", "## Bankruptcy curve: party12x12xtable", "## Strategy win rates", "## Drift"]) expect(md).toContain(h);
    // 2 games: every check passes but seat spread (both wins land on two positions), a known miss.
    expect(md).toContain("- Gate: PASS with a known miss (warn)");
    expect(report.gate.filter((g) => !g.pass).map((g) => g.metric)).toEqual(["seat spread pp"]);
    expect(gateFailures(report.gate)).toEqual([]);
    expect(md).toContain("Turn clock:");
    for (const g of report.gate.filter((x) => x.metric !== "seat spread pp")) g.pass = false;
    // The first-set check is a known miss too (warn), so only 3 checks are hard failures.
    expect(gateFailures(report.gate).map((g) => g.metric)).toEqual(["median minutes", "p90 minutes", "stalemate rate"]);
    expect(report.gate.map((g) => g.metric)).toEqual(["median minutes", "p90 minutes", "stalemate rate", "median first-set round", "seat spread pp"]);
  });
});
