// Regression tests for bugs found in the Stage 3 review.
import { boardSel, legalActions, type Command, type GameState } from "@game/engine";
import { describe, expect, it } from "vitest";
import { createBot, promptFor } from "../src";
import { NOW, apply, clean, exec, inputFor, off, openTrade, own, setCash, startedGame } from "./helpers/fixture";

const base = (): GameState => {
  let s = clean(startedGame(4));
  for (const p of ["p0", "p1", "p2", "p3"]) s = setCash(s, p, 1500);
  return s;
};

describe("trader counter", () => {
  it("asks to pay less, never more", () => {
    let s = base();
    s = own(s, "p0", 16);
    // p0 gives 16 to p1 for 200: slightly short for p1, so the trader counters.
    s = openTrade(s, "p0", "p1", off(0, [16]), off(200)).state;
    const out = createBot("trader").decide(inputFor(s, "p1"));
    expect(out.cmd?.type).toBe("CounterTrade");
    const c = out.cmd as Extract<Command, { type: "CounterTrade" }>;
    // p1 is t.to: it pays get.cash and receives give.cash.
    expect(c.get.cash).toBeLessThan(200);
    expect(c.give.cash).toBe(0);
    expect(c.give.properties).toEqual([16]);
  });

  it("asks for more cash when it pays nothing", () => {
    let s = base();
    s = own(s, "p1", 16);
    // p0 buys 16 from p1 for a little under its value to p1.
    const value = (boardSel.propertySpace(s.board!, 16) as { price: number }).price;
    s = openTrade(s, "p0", "p1", off(value), off(0, [16])).state;
    const out = createBot("trader").decide(inputFor(s, "p1"));
    if (out.cmd?.type === "CounterTrade") {
      expect(out.cmd.give.cash).toBeGreaterThan(value);
      expect(out.cmd.get.cash).toBe(0);
    } else expect(["AcceptTrade", "RejectTrade"]).toContain(out.cmd?.type);
  });
});

describe("mortgage transfer prompt", () => {
  it("opens only for the top interrupt, and the second player is asked once its interrupt is on top", () => {
    let s = base();
    s = own(s, "p0", 11);
    s = own(s, "p1", 21);
    s = apply(s, [
      { e: "MortgageChanged", idx: 11, mortgaged: true, amount: 0 },
      { e: "MortgageChanged", idx: 21, mortgaged: true, amount: 0 },
    ]);
    // p0 gives 11 for p1's 21; p1 accepts. Both get a mortgage-transfer interrupt.
    s = openTrade(s, "p0", "p1", off(0, [11]), off(0, [21])).state;
    const id = boardSel.tradeIdsInOrder(s)[0]!;
    s = exec(s, "p1", { type: "AcceptTrade", tradeId: id, revision: 1 });
    const mts = s.pending.filter((it) => it.kind === "mortgageTransfer");
    expect(mts).toHaveLength(2);
    const top = boardSel.topInterrupt(s)!;
    expect(top.kind).toBe("mortgageTransfer");
    const first = (top as { player: string }).player;
    const second = first === "p0" ? "p1" : "p0";

    // The lower one gets no mortgageTransfer prompt yet (it would have no legal answer).
    expect(promptFor(s, second, NOW, new Set())?.kind).not.toBe("mortgageTransfer");
    const done = new Set<string>();
    const pr = promptFor(s, first, NOW, done)!;
    expect(pr.kind).toBe("mortgageTransfer");
    const a = createBot("setCompleter").decide(inputFor(s, first));
    expect(a.cmd?.type).toBe("ResolveMortgageTransfer");
    s = exec(s, first, a.cmd!);

    // Now the second player's interrupt is on top and is prompted with a legal answer.
    const pr2 = promptFor(s, second, NOW, new Set())!;
    expect(pr2.kind).toBe("mortgageTransfer");
    expect(legalActions(s, second, NOW).some((c) => c.type === "ResolveMortgageTransfer")).toBe(true);
    const b = createBot("setCompleter").decide(inputFor(s, second));
    expect(b.cmd?.type).toBe("ResolveMortgageTransfer");
  });
});
