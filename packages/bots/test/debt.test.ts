import { boardSel, liquidationValue, owedByPlayer, type GameState } from "@game/engine";
import { describe, expect, it } from "vitest";
import { createBot, promptFor, type StrategyId } from "../src";
import { apply, clean, exec, groups, inputFor, NOW, own, setCash, setLevel, startedGame } from "./helpers/fixture";
import { playGame } from "./helpers/play";

const POLICY: StrategyId[] = ["greedy", "setCompleter", "trader", "conservative"];

function inDebt(s: GameState, p: string, amount: number): GameState {
  s = setCash(s, p, 0);
  return apply(s, [
    { e: "DebtOpened", debt: { id: `D${s.nextNo}`, debtor: p, creditors: [{ to: "bank", amount }], total: amount, reason: "fx", deadlineAt: NOW + 60_000, hardDeadlineAt: NOW + 240_000 } },
  ]);
}

describe("debt", () => {
  it.each(POLICY)("%s raises funds until the debt is paid, then the debt prompt goes away", (id) => {
    let s = clean(startedGame(4));
    const [g, h] = groups(s).filter((x) => x.members.length === 3);
    s = own(s, "p1", ...g!.members, h!.members[0]!);
    for (const i of g!.members) s = setLevel(s, i, 2);
    s = inDebt(s, "p1", 300);
    const bot = createBot(id);
    let n = 0;
    for (; n < 30; n++) {
      const pr = promptFor(s, "p1", NOW, new Set());
      if (pr?.kind !== "debt") break;
      const out = bot.decide(inputFor(s, "p1", null, n));
      expect(out.cmd?.type).not.toBe("DeclareBankruptcy");
      s = exec(s, "p1", out.cmd!);
    }
    expect(boardSel.inDebt(s, "p1")).toBe(false);
    expect(boardSel.findPlayer(s, "p1")!.status).toBe("active");
    expect(n).toBeGreaterThan(0);
  });

  it.each(POLICY)("%s mortgages a loose property before selling buildings", (id) => {
    let s = clean(startedGame(4));
    const [g, h] = groups(s).filter((x) => x.members.length === 3);
    s = own(s, "p1", ...g!.members, h!.members[0]!);
    for (const i of g!.members) s = setLevel(s, i, 1);
    s = inDebt(s, "p1", 20);
    expect(createBot(id).decide(inputFor(s, "p1")).cmd).toEqual({ type: "Mortgage", idx: h!.members[0] });
  });

  it.each(POLICY)("%s concedes at once when it cannot cover the debt", (id) => {
    let s = clean(startedGame(4));
    s = own(s, "p1", groups(s)[0]!.members[0]!);
    s = inDebt(s, "p1", 5000);
    const out = createBot(id).decide(inputFor(s, "p1"));
    expect(out.cmd?.type).toBe("DeclareBankruptcy");
  });

  it("no strategy concedes while it could still raise the money (seeded games)", () => {
    const bad: string[] = [];
    for (const players of [4, 12]) {
      for (let seed = 1; seed <= 15; seed++) {
        playGame({
          players,
          seed,
          mix: ["greedy", "setCompleter", "trader", "random", "conservative"],
          maxRounds: 150,
          onAsk: (input, out, strategy) => {
            if (out.cmd?.type !== "DeclareBankruptcy") return;
            const canRaise = input.legal.some((c) => c.type === "SellBuilding" || c.type === "Mortgage");
            const covers = liquidationValue(input.view, input.me) >= owedByPlayer(input.view, input.me);
            if (input.prompt.kind !== "debt" || (canRaise && covers)) bad.push(`${strategy} ${players}/${seed} ${input.prompt.key}`);
          },
        });
      }
    }
    expect(bad).toEqual([]);
  });
});
