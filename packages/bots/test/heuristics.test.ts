import { boardSel, type Command, type GameState } from "@game/engine";
import { describe, expect, it } from "vitest";
import { createBot, type StrategyId } from "../src";
import { clean, exec, groups, inputFor, off, openAuction, openTrade, own, setCash, startedGame, turnOf } from "./helpers/fixture";

const base = (): GameState => {
  let s = clean(startedGame(4));
  for (const p of ["p0", "p1", "p2", "p3"]) s = setCash(s, p, 1500);
  return s;
};
const threes = (s: GameState) => groups(s).filter((g) => g.members.length === 3);
const price = (s: GameState, idx: number): number => (boardSel.propertySpace(s.board!, idx) as { price: number }).price;

describe("setCompleter", () => {
  it("bids above list price for a lot that completes its group", () => {
    let s = base();
    const g = threes(s)[1]!;
    const [a, b, c] = g.members;
    s = own(s, "p1", a!, b!);
    s = openAuction(s, c!, { by: "p2", amount: price(s, c!) });
    const input = inputFor(s, "p1");
    expect(input.prompt.kind).toBe("auction");
    const out = createBot("setCompleter").decide(input);
    expect(out.cmd?.type).toBe("PlaceBid");
    expect((out.cmd as Extract<Command, { type: "PlaceBid" }>).amount).toBeGreaterThan(price(s, c!));
  });
});

describe("conservative", () => {
  it("keeps its reserve: declines a buy that would break it, buys a cheap lot when rich", () => {
    let s = base();
    const idx = threes(s)[0]!.members[0]!;
    s = turnOf(s, "p1", { t: "buyDecision", player: "p1", idx });
    s = setCash(s, "p1", price(s, idx) + 100);
    expect(createBot("conservative").decide(inputFor(s, "p1")).cmd?.type).toBe("Decline");
    s = setCash(s, "p1", 3000);
    expect(createBot("conservative").decide(inputFor(s, "p1")).cmd?.type).toBe("Buy");
  });
});

describe("greedy", () => {
  it("builds evenly on fresh sets in postRoll and reaches 3 small on every street before any 4th", () => {
    let s = base();
    const gs = threes(s).slice(0, 2);
    for (const g of gs) s = own(s, "p1", ...g.members);
    s = setCash(s, "p1", 20_000);
    s = turnOf(s, "p1", { t: "postRoll", player: "p1" });
    const members = gs.flatMap((g) => g.members);
    const bot = createBot("greedy");
    let builds = 0;
    for (let step = 0; step < 10; step++) {
      const out = bot.decide(inputFor(s, "p1", null, step));
      if (!out.cmd || out.cmd.type !== "Build") break;
      s = exec(s, "p1", out.cmd);
      builds++;
      for (const g of gs) {
        const lv = g.members.map((i) => boardSel.level(s.properties[i]!));
        expect(Math.max(...lv) - Math.min(...lv)).toBeLessThanOrEqual(1);
      }
      const lv = members.map((i) => boardSel.level(s.properties[i]!));
      if (Math.max(...lv) >= 4) expect(Math.min(...lv)).toBeGreaterThanOrEqual(3);
    }
    expect(builds).toBe(10);
  });
});

describe("trader", () => {
  it("proposes a two-way completion and does not re-propose it at the same price within 2 rounds", () => {
    let s = base();
    const [g, h] = threes(s);
    // p1 needs g's last street from p2; p2 needs h's last street from p1.
    s = own(s, "p1", g!.members[0]!, g!.members[1]!, h!.members[2]!);
    s = own(s, "p2", g!.members[2]!, h!.members[0]!, h!.members[1]!);
    s = turnOf(s, "p1", { t: "postRoll", player: "p1" });
    const bot = createBot("trader");
    const out = bot.decide(inputFor(s, "p1"));
    expect(out.cmd).toMatchObject({ type: "ProposeTrade", to: "p2", give: { properties: [h!.members[2]] }, get: { properties: [g!.members[2]] } });
    // p2 rejects; on p1's next postRoll in the same round the same deal does not come back.
    s = exec(s, "p1", out.cmd!);
    const id = boardSel.tradeIdsInOrder(s)[0]!;
    s = exec(s, "p2", { type: "RejectTrade", tradeId: id });
    s = turnOf(s, "p1", { t: "postRoll", player: "p1" });
    const again = bot.decide(inputFor(s, "p1", out.memo ?? null));
    if (again.cmd?.type === "ProposeTrade") {
      const same = JSON.stringify(again.cmd.give.properties) === JSON.stringify(out.cmd!.type === "ProposeTrade" && out.cmd.give.properties);
      const sameGet = JSON.stringify(again.cmd.get.properties) === JSON.stringify(out.cmd!.type === "ProposeTrade" && out.cmd.get.properties);
      expect(same && sameGet).toBe(false);
    }
  });
});

describe("every strategy but random", () => {
  it.each(["greedy", "setCompleter", "trader", "conservative"] as StrategyId[])("%s rejects a trade that hands the partner a group for nothing", (id) => {
    let s = base();
    const g = threes(s)[2]!;
    s = own(s, "p2", g.members[0]!, g.members[1]!);
    s = own(s, "p1", g.members[2]!);
    s = openTrade(s, "p2", "p1", off(1), off(0, [g.members[2]!])).state;
    const out = createBot(id).decide(inputFor(s, "p1"));
    expect(out.cmd?.type).toBe("RejectTrade");
  });

  it.each(["greedy", "setCompleter", "trader", "conservative"] as StrategyId[])("%s accepts a clearly good cash offer for a loose street", (id) => {
    let s = base();
    const g = threes(s)[2]!;
    s = own(s, "p1", g.members[0]!);
    s = openTrade(s, "p2", "p1", off(price(s, g.members[0]!) * 2), off(0, [g.members[0]!])).state;
    expect(createBot(id).decide(inputFor(s, "p1")).cmd?.type).toBe("AcceptTrade");
  });
});
