// Group B through the real dispatcher (decide + finalize + Timeout).
import { describe, expect, it } from "vitest";
import { boardSel, legalActions, nextDeadlines } from "../../src";
import { T0, Table, pid } from "../fixtures";

const P0 = pid(0);
const P1 = pid(1);

describe("economy through decide", () => {
  it("Mortgage and Unmortgage are accepted at any phase", () => {
    const t = Table.game({ players: 2 }).own(1, P1);
    expect(t.ok(P1, { type: "Mortgage", idx: 1 }).map((e) => e.e)).toContain("MortgageChanged");
    expect(t.run(P1, { type: "Mortgage", idx: 1 })).toMatchObject({ ok: false, error: { code: "INVALID" } });
    t.ok(P1, { type: "Unmortgage", idx: 1 });
    expect(t.player(P1).cash).toBe(1500 + 30 - 33);
  });

  it("decline, auction, deadline close, landing continues to postRoll", () => {
    const t = Table.game({ players: 3 }).moveTo(P0, 6);
    t.apply([{ e: "PhaseChanged", phase: { t: "buyDecision", player: P0, idx: 6 }, stepId: 2, deadlineAt: T0 + 15_000 }]);
    t.ok(P0, { type: "Decline", stepId: t.stepId });
    const a = boardSel.currentAuction(t.state)!;
    expect(legalActions(t.state, P1, t.now)).toContainEqual({ type: "PlaceBid", auctionId: a.id, amount: 10 });
    t.ok(P1, { type: "PlaceBid", auctionId: a.id, amount: 10 });
    const d = nextDeadlines(t.state).find((x) => x.kind === "auction")!;
    t.now = d.at;
    expect(t.run(pid(2), { type: "PlaceBid", auctionId: a.id, amount: 20 })).toMatchObject({ ok: false, error: { code: "AUCTION_CLOSED" } });
    t.ok("system", { type: "Timeout", timerToken: d.timerToken });
    expect(t.state.properties[6]!.owner).toBe(P1);
    expect(t.state.pending).toEqual([]);
    expect(t.state.phase.t).toBe("postRoll");
  });

  it("every legal economy command is accepted", () => {
    const t = Table.game({ players: 2 }).own(1, P0, { small: 1 }).own(3, P0).own(5, P0).own(9, P0, { mortgaged: true });
    const snapshot = t.state;
    const cmds = legalActions(t.state, P0, t.now).filter((c) => ["Build", "SellBuilding", "Mortgage", "Unmortgage"].includes(c.type));
    expect(cmds.length).toBeGreaterThan(0);
    for (const c of cmds) {
      t.state = snapshot;
      expect(t.run(P0, c)).toMatchObject({ ok: true });
    }
  });
});
