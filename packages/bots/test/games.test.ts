// Whole seeded games: purity, the §2.2 contract, legality, games ending, determinism.
import { canonicalJson, stateHash } from "@game/engine";
import { describe, expect, it } from "vitest";
import { createBot, STRATEGY_IDS, type BotInput, type StrategyId } from "../src";
import { playGame } from "./helpers/play";

const TABLE: StrategyId[] = ["greedy", "setCompleter", "trader", "conservative"];
const ALL5: StrategyId[] = ["greedy", "setCompleter", "trader", "random", "conservative"];

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

function deepFreeze<T>(x: T): T {
  if (x && typeof x === "object" && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}

describe("purity", () => {
  it.each(STRATEGY_IDS.map((s) => [s]))("%s: same frozen input, same output, input untouched", (id) => {
    const samples: BotInput[] = [];
    for (const players of [4, 12]) {
      for (let seed = 1; seed <= 3; seed++) {
        let n = 0;
        playGame({ players, seed, mix: [id, ...TABLE], maxRounds: 60, onAsk: (input, _o, s) => void (s === id && n++ % 5 === 0 && samples.push(clone(input))) });
      }
    }
    expect(samples.length).toBeGreaterThan(100);
    const bot = createBot(id);
    for (const input of samples) {
      const before = canonicalJson(input);
      const frozen = deepFreeze(clone(input));
      const a = bot.decide(frozen);
      const b = bot.decide(frozen);
      expect(canonicalJson(b)).toBe(canonicalJson(a));
      expect(canonicalJson(frozen)).toBe(before);
      // Memo stays small plain JSON; commands carry no undefined keys.
      if (a.memo) expect(JSON.stringify(a.memo).length).toBeLessThan(2048);
      if (a.cmd) expect(JSON.parse(JSON.stringify(a.cmd))).toEqual(a.cmd);
    }
  });
});

describe("contract and legality", () => {
  it.each(STRATEGY_IDS.flatMap((s) => [[s, 4], [s, 12]] as const))("%s at %i players: from legal or allowed, <= 0.5%% rejected, no NOT_YET", (id, players) => {
    let sent = 0;
    let rejected = 0;
    let notYet = 0;
    const contract: string[] = [];
    for (let seed = 1; seed <= 50; seed++) {
      const r = playGame({ players, seed, mix: [id], maxRounds: 80 });
      const st = r.stats[id]!;
      sent += st.sent;
      rejected += st.rejected;
      notYet += r.notYet;
      contract.push(...st.contract);
    }
    expect(contract).toEqual([]);
    expect(notYet).toBe(0);
    expect(sent).toBeGreaterThan(0);
    expect(rejected / sent).toBeLessThanOrEqual(0.005);
  }, 120_000);
});

describe("games end", () => {
  it.each([["table", TABLE, 4], ["table", TABLE, 12], ["all5", ALL5, 4], ["all5", ALL5, 12]] as const)(
    "%s at %i players: at least 18 of 20 reach last player standing, no AFK removals",
    (_name, mix, players) => {
      let ended = 0;
      let afk = 0;
      for (let seed = 1; seed <= 20; seed++) {
        const r = playGame({ players, seed, mix, maxRounds: 300, maxSteps: 400_000 });
        if (r.ended) ended++;
        if (r.reason !== null) expect(r.reason).toBe("lastStanding");
        afk += r.afkRemovals;
      }
      expect(ended).toBeGreaterThanOrEqual(18);
      expect(afk).toBe(0);
    },
    120_000,
  );
});

describe("determinism", () => {
  it.each([4, 12])("the same seed gives the same final state hash (%i players)", (players) => {
    const a = playGame({ players, seed: 42, mix: ALL5 });
    const b = playGame({ players, seed: 42, mix: ALL5 });
    expect(stateHash(a.state)).toBe(stateHash(b.state));
    expect(a.steps).toBe(b.steps);
  });
});
