// The balance runner: determinism, time model, prompt flow, caps, smoke (stage3-design §10.2).
import { fallbackBot, type Bot, type BotInput } from "@game/bots";
import type { Command } from "@game/engine";
import { describe, expect, it } from "vitest";
import { buildReport, canonicalReport, type Meta } from "../src/report";
import { runJobs, runJobsHere } from "../src/run-jobs";
import { PROMPT_CAP, runGame, type PendingInfo, type SentInfo } from "../src/runner";
import { strategyFor } from "../src/mixes";
import { allJobs, shardJobs, type Spec } from "../src/specs";
import { TIME_MODEL, baseSeconds, type TimeModel } from "../src/time-model";

const META: Meta = { generatedAt: "", gitSha: null, cpuMs: 0, wallMs: 0, node: "" };
const fb = () => fallbackBot;
/** A bot that plays like the fallback bot except where `over` returns a command (or null). */
const botWith = (over: (i: BotInput) => Command | null | undefined): (() => Bot) => () => ({
  id: "greedy",
  decide: (i) => {
    const c = over(i);
    return c === undefined ? fallbackBot.decide(i) : { cmd: c };
  },
});

describe("time model", () => {
  it("gives the §4.4 seconds per command and step", () => {
    const m = TIME_MODEL;
    expect(baseSeconds(m, "Roll", 0, { turnOverhead: true })).toBe(10);
    expect(baseSeconds(m, "Roll", 0, { inCell: true })).toBe(4);
    expect(baseSeconds(m, "Build", 0)).toBe(8);
    expect(baseSeconds(m, "Build", 3)).toBe(2.5);
    expect(baseSeconds(m, "Mortgage", 1)).toBe(2);
    expect(baseSeconds(m, "ProposeTrade", 2)).toBe(30);
    expect(baseSeconds(m, "PlaceBid", 0)).toBe(2.5);
    expect(baseSeconds(m, "DeclareBankruptcy", 0)).toBe(10);
  });

  it("think time is the table value from max(now, animEndAt); Roll never before opensAt", () => {
    const pend: PendingInfo[] = [];
    const sent: SentInfo[] = [];
    const r = runGame({ preset: "classic", players: 3, mix: "table", seed: 5, bots: fb, jitter: false, caps: { minutes: 30 }, onPending: (p) => pend.push(p), onSent: (s) => sent.push(s) });
    expect(r.failure).toBeNull();
    expect(pend.length).toBeGreaterThan(100);
    for (const p of pend) {
      // Rolls are checked below (overhead once per turn).
      if (p.cmd.type !== "Roll") expect(p.thinkMs, p.cmd.type).toBe(baseSeconds(TIME_MODEL, p.cmd.type, p.step, { ownTurn: p.kind === "turn" }) * 1000);
      expect(p.readyAt).toBeGreaterThanOrEqual(p.from + p.thinkMs);
    }
    // One overhead per turn: the first roll of each turn takes 10 s, rolls again after doubles 4 s.
    expect(new Set(pend.filter((p) => p.cmd.type === "Roll").map((p) => p.thinkMs))).toEqual(new Set([10_000, 4_000]));
    expect(sent.filter((s) => s.code === "NOT_YET")).toEqual([]);
    expect(sent.every((s) => s.ok)).toBe(true);
    // Every sent command fires at its pending action's readyAt.
    for (const s of sent) expect(pend.some((p) => p.seat === s.seat && p.key === s.key && p.readyAt === s.now)).toBe(true);
  });

  it("a think time past the deadline lets the timeout fire first (auto-roll with a strike)", () => {
    const slow: TimeModel = { ...TIME_MODEL, id: "slow", seconds: { ...TIME_MODEL.seconds, Roll: { first: 40 } } };
    const r = runGame({ preset: "classic", players: 2, mix: "table", seed: 3, bots: fb, jitter: false, timeModel: slow, caps: { minutes: 20 } });
    expect(r.failure).toBeNull();
    expect(r.ops.autoActions.Roll ?? 0).toBeGreaterThan(5);
  });
});

describe("prompt flow", () => {
  it("drops pending actions whose prompt key changed", () => {
    const pend: PendingInfo[] = [];
    const sent: SentInfo[] = [];
    runGame({ preset: "party12", players: 12, mix: "table", seed: 2, bots: fb, caps: { minutes: 60 }, onPending: (p) => pend.push(p), onSent: (s) => sent.push(s) });
    // Auction keys change on every bid, so some bids are dropped before they fire.
    const firedKeys = new Set(sent.map((s) => `${s.seat}|${s.key}|${s.now}`));
    const dropped = pend.filter((p) => !firedKeys.has(`${p.seat}|${p.key}|${p.readyAt}`));
    expect(dropped.some((p) => p.kind === "auction")).toBe(true);
  });

  it("stops at the per-prompt cap", () => {
    // In postRoll, mortgage and unmortgage the same lot forever instead of ending the turn.
    const flip = botWith((i) => {
      if (i.prompt.kind !== "turn" || i.view.phase.t !== "postRoll") return undefined;
      return i.legal.find((c) => c.type === "Mortgage") ?? i.legal.find((c) => c.type === "Unmortgage");
    });
    const sent: SentInfo[] = [];
    const r = runGame({ preset: "classic", players: 2, mix: "table", seed: 4, bots: flip, caps: { minutes: 30 }, onSent: (s) => sent.push(s) });
    expect(r.failure).toBeNull();
    expect(r.ops.promptCaps).toBeGreaterThan(0);
    const perKey = new Map<string, number>();
    for (const s of sent) perKey.set(`${s.seat}|${s.key}`, (perKey.get(`${s.seat}|${s.key}`) ?? 0) + 1);
    expect(Math.max(...perKey.values())).toBe(PROMPT_CAP);
    // The capped turn then ends by the turn-budget timeout.
    expect(r.turnSec.budgetTimeouts).toBeGreaterThan(0);
  });

  it("a rejected command marks the key done and is counted; strict mode fails on it", () => {
    const bad = botWith((i) => (i.prompt.kind === "turn" && i.view.phase.t === "postRoll" && i.step === 0 ? { type: "Build", idx: 1, size: "small" } : undefined));
    const sent: SentInfo[] = [];
    const r = runGame({ preset: "classic", players: 2, mix: "table", seed: 6, bots: bad, caps: { minutes: 20 }, onSent: (s) => sent.push(s) });
    expect(r.failure).toBeNull();
    const rejected = Object.entries(r.ops.rejected);
    expect(rejected.length).toBeGreaterThan(0);
    expect(rejected.every(([k]) => k.startsWith("Build:"))).toBe(true);
    expect(r.ops.offContract).toBeGreaterThan(0);
    // After a reject nothing more is sent under that key: the turn ends by timeout.
    for (const [i, s] of sent.entries()) if (!s.ok) expect(sent.slice(i + 1).some((t) => t.seat === s.seat && t.key === s.key)).toBe(false);
    expect(r.ops.autoActions.EndTurn ?? 0).toBeGreaterThan(0);
    expect(runGame({ preset: "classic", players: 2, mix: "table", seed: 6, bots: bad, strict: true, caps: { minutes: 20 } }).failure).toMatch(/not in legal/);
  });
});

describe("caps", () => {
  it.each([
    ["minutes", { minutes: 10 }],
    ["rounds", { rounds: 3 }],
    ["steps", { steps: 150 }],
  ] as [string, { minutes?: number; rounds?: number; steps?: number }][])("stops at the %s cap and counts the game at the minutes cap", (cause, caps) => {
    const r = runGame({ preset: "classic", players: 4, mix: "table", seed: 9, bots: fb, caps: { minutes: 360, ...caps } });
    expect(r.failure).toBeNull();
    expect(r.stalemate).toBe(cause);
    expect(r.ended).toBe(false);
    expect(r.minutes).toBe(caps.minutes ?? 360);
    if (cause === "rounds") expect(r.rounds).toBe(4);
  });
});

describe("determinism and sharding", () => {
  const spec: Spec = {
    id: "local",
    cells: [
      { preset: "classic", players: 4, mix: "table", games: 6, seed: 11 },
      { preset: "mid", players: 8, mix: "all5", games: 4, seed: 11 },
    ],
    gate: [],
  };

  it("same spec and seeds give the same report; shards merged equal a single run", async () => {
    const jobs = allJobs(spec);
    const one = buildReport(spec, runJobsHere(spec, jobs), META).report;
    const again = buildReport(spec, runJobsHere(spec, jobs), META).report;
    expect(canonicalReport(again)).toBe(canonicalReport(one));
    const sharded = [0, 1, 2].flatMap((i) => runJobsHere(spec, shardJobs(jobs, 3, i)));
    expect(canonicalReport(buildReport(spec, sharded, META).report)).toBe(canonicalReport(one));
    const par = await runJobs(spec, jobs, { parallel: 2 });
    expect(canonicalReport(buildReport(spec, par.records, META).report)).toBe(canonicalReport(one));
  }, 120_000);
});

describe("smoke", () => {
  it("10 games with the fallback bot: no failures, stalemates expected at 12 players", () => {
    const recs = Array.from({ length: 10 }, (_, i) => runGame({ preset: "party12", players: 12, mix: "table", seed: 1 + i, bots: fb, caps: { minutes: 120 }, strict: true }));
    expect(recs.filter((r) => r.failure)).toEqual([]);
    expect(recs.every((r) => r.ops.offContract === 0)).toBe(true);
    expect(recs.filter((r) => r.stalemate).length).toBeGreaterThan(5);
  });

  it("10 games of the table mix end at 4 players", () => {
    const recs = Array.from({ length: 10 }, (_, i) => runGame({ preset: "classic", players: 4, mix: "table", seed: 1 + i, strict: true }));
    expect(recs.filter((r) => r.failure).map((r) => r.failure)).toEqual([]);
    expect(recs.filter((r) => r.ended).length).toBeGreaterThanOrEqual(8);
    expect(recs.every((r) => r.ops.afkRemovals === 0)).toBe(true);
  });
});

describe("review regressions", () => {
  it("the memo is stored only when a command is sent and accepted, never when it is just planned", () => {
    // Every answer bumps a counter in the memo. The counter a bot sees must equal its accepted sends.
    const seen: { me: string; n: number }[] = [];
    const okBy = new Map<string, number>();
    const counting = (): Bot => ({
      id: "greedy",
      decide: (i) => {
        const n = typeof i.memo?.["n"] === "number" ? (i.memo["n"] as number) : 0;
        seen.push({ me: i.me, n });
        const d = fallbackBot.decide(i);
        return d.cmd ? { cmd: d.cmd, memo: { n: n + 1 } } : { cmd: null };
      },
    });
    const pend: PendingInfo[] = [];
    const r = runGame({
      preset: "classic",
      players: 3,
      mix: "table",
      seed: 8,
      bots: counting,
      caps: { minutes: 40 },
      onPending: (p) => pend.push(p),
      onSent: (s) => {
        if (s.ok) okBy.set(`p${s.seat}`, (okBy.get(`p${s.seat}`) ?? 0) + 1);
      },
    });
    expect(r.failure).toBeNull();
    // Some planned actions are dropped (auction keys move), so planning alone must not count.
    expect(pend.length).toBeGreaterThan([...okBy.values()].reduce((a, b) => a + b, 0));
    // Forced EndTurns are the runner's, not the bot's: none here, so the counts compare.
    expect(pend.some((p) => p.forced)).toBe(false);
    const last = new Map<string, number>();
    for (const s of seen) last.set(s.me, s.n);
    for (const [me, n] of last) expect(n).toBeLessThanOrEqual(okBy.get(me) ?? 0);
    expect(Math.max(...seen.map((s) => s.n))).toBeGreaterThan(10);
  });

  it("a command that would pass the turn clock is replaced by EndTurn and counted as cut", () => {
    // Mortgage takes 60 s: always past party12's 45 s turn budget.
    const slow: TimeModel = { ...TIME_MODEL, id: "slow-mortgage", seconds: { ...TIME_MODEL.seconds, Mortgage: { first: 60 } } };
    const mortgager = botWith((i) => (i.prompt.kind === "turn" && i.view.phase.t === "postRoll" ? (i.legal.find((c) => c.type === "Mortgage") ?? undefined) : undefined));
    const sent: SentInfo[] = [];
    const r = runGame({ preset: "party12", players: 4, mix: "table", seed: 3, bots: mortgager, jitter: false, timeModel: slow, caps: { minutes: 60 }, onSent: (s) => sent.push(s) });
    expect(r.failure).toBeNull();
    expect(r.turnSec.cutBy.Mortgage ?? 0).toBeGreaterThan(5);
    expect(sent.some((s) => s.cmd.type === "Mortgage")).toBe(false);
    // The forced EndTurn nearly always beats the timer (before the fix every cut was a timeout).
    expect(r.turnSec.budgetTimeouts).toBeLessThan((r.turnSec.cutBy.Mortgage ?? 0) / 5);
  });

  it("gini counts every seat: a player who is out holds 0", () => {
    const recs = Array.from({ length: 6 }, (_, i) => runGame({ preset: "party12", players: 12, mix: "table", seed: 40 + i }));
    for (const r of recs) {
      expect(r.failure).toBeNull();
      const i20 = 2;
      // By round 20 most games have players out; survivors-only Gini would ignore them.
      if (r.giniNetWorth[i20] !== null && r.bankruptAt.filter((b) => b.round <= 20).length >= 6) expect(r.giniNetWorth[i20]!).toBeGreaterThan(0.45);
    }
  }, 120_000);
});

describe("mixes", () => {
  it("every ordered pair of the table mix meets at 2 players, and every strategy sits in every seat", () => {
    const pairs = new Map<string, number>();
    for (let g = 0; g < 24; g++) {
      const k = `${strategyFor("table", 0, g)}|${strategyFor("table", 1, g)}`;
      pairs.set(k, (pairs.get(k) ?? 0) + 1);
    }
    expect(pairs.size).toBe(12);
    expect([...pairs.values()].every((n) => n === 2)).toBe(true);
    for (let seat = 0; seat < 12; seat++) {
      const by = new Map<string, number>();
      for (let g = 0; g < 24; g++) by.set(strategyFor("table", seat, g), (by.get(strategyFor("table", seat, g)) ?? 0) + 1);
      expect([...by.values()]).toEqual([6, 6, 6, 6]);
    }
    // At 12 seats each game still has three of each.
    for (let g = 0; g < 24; g++) {
      const c = new Map<string, number>();
      for (let seat = 0; seat < 12; seat++) c.set(strategyFor("table", seat, g), (c.get(strategyFor("table", seat, g)) ?? 0) + 1);
      expect([...c.values()]).toEqual([3, 3, 3, 3]);
    }
  });
});
