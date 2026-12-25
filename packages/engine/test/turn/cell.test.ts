// Group A: the holding cell, every way out (stage2-design §5.5).
import { describe, expect, it } from "vitest";
import { legalActions } from "../../src";
import { legalTurn } from "../../src/turn/turn";
import { T0, Table, pid } from "../fixtures";
import { detainedGame, names, only, roll } from "../fixtures/turn";

const givePass = (t: Table, cardId = "a11") => t.apply([{ e: "CardDrawn", player: pid(0), deck: "deckA", cardId, kept: true }]);

describe("going in", () => {
  it("goToCell space: to the cell, no salary, postRoll", () => {
    const t = Table.game().moveTo(pid(0), 14);
    const evs = roll(t, 2, 4);
    expect(only(evs, "SentToCell")[0]).toMatchObject({ reason: "space" });
    expect(names(evs)).not.toContain("SalaryPaid");
    expect(t.player(pid(0))).toMatchObject({ position: 10, cell: { detained: true, attempts: 0 } });
    expect(t.state.phase).toEqual({ t: "postRoll", player: pid(0) });
  });

  it("a double that lands on goToCell does not roll again", () => {
    const t = Table.game().moveTo(pid(0), 16);
    roll(t, 2, 2);
    expect(t.state.turn).toMatchObject({ doubles: 1, rollAgain: false });
    expect(t.state.phase.t).toBe("postRoll");
  });

  it("the next turn of a detained player starts in cellDecision", () => {
    const t = Table.game({ players: 2 }).moveTo(pid(0), 14);
    roll(t, 2, 4);
    t.ok(pid(0), { type: "EndTurn", stepId: t.stepId });
    t.now = t.state.turn.opensAt;
    roll(t, 1, 3); // 4: tax
    t.ok(pid(1), { type: "EndTurn", stepId: t.stepId });
    expect(t.state.phase).toMatchObject({ t: "cellDecision", player: pid(0) });
  });
});

describe("ways out", () => {
  it("legal actions in cellDecision", () => {
    const t = detainedGame();
    const s = t.stepId;
    expect(legalTurn(t.state, t.player(pid(0)), t.now)).toEqual([
      { type: "Roll", stepId: s },
      { type: "PayCellFine", stepId: s },
    ]);
    givePass(t);
    expect(legalActions(t.state, pid(0), t.now)).toEqual(expect.arrayContaining([{ type: "UseReleasePass", stepId: s }]));
    t.setCash(pid(0), 10);
    expect(legalTurn(t.state, t.player(pid(0)), t.now).map((c) => c.type)).toEqual(["Roll", "UseReleasePass"]);
  });

  it("pay the fine, then a normal roll", () => {
    const t = detainedGame();
    t.now = T0 + 500;
    const evs = t.ok(pid(0), { type: "PayCellFine", stepId: t.stepId });
    expect(only(evs, "MoneyTransferred")[0]).toMatchObject({ from: pid(0), to: "bank", amount: 50 });
    expect(only(evs, "LeftCell")[0]).toMatchObject({ via: "fine" });
    expect(t.state.phase).toEqual({ t: "awaitRoll", player: pid(0), opensAt: T0 + 500 });
    expect(t.player(pid(0))).toMatchObject({ cash: 1450, cell: { detained: false } });
    roll(t, 1, 2);
    expect(t.player(pid(0)).position).toBe(13);
  });

  it("the fine goes to the jackpot with taxesAndFines, and the free space pays it out", () => {
    const t = detainedGame(0, { rules: { jackpot: "taxesAndFines" } });
    t.ok(pid(0), { type: "PayCellFine", stepId: t.stepId });
    expect(t.state.bank.jackpot).toBe(50);
    const evs = roll(t, 3, 3); // 16: free
    expect(only(evs, "MoneyTransferred").at(-1)).toMatchObject({ from: "jackpot", to: pid(0), amount: 50 });
    expect(t.state.bank.jackpot).toBe(0);
  });

  it("the fine needs the cash", () => {
    const t = detainedGame().setCash(pid(0), 49);
    expect(t.run(pid(0), { type: "PayCellFine", stepId: t.stepId })).toMatchObject({ ok: false, error: { code: "INSUFFICIENT_FUNDS" } });
  });

  it("use a release pass: it goes back to its deck's discards", () => {
    const t = detainedGame();
    givePass(t);
    expect(t.state.decks.deckA.discards).not.toContain("a11");
    const evs = t.ok(pid(0), { type: "UseReleasePass", stepId: t.stepId });
    expect(only(evs, "ReleasePassReturned")[0]).toEqual({ e: "ReleasePassReturned", player: pid(0), cardId: "a11", reason: "used" });
    expect(only(evs, "LeftCell")[0]).toMatchObject({ via: "pass" });
    expect(t.player(pid(0))).toMatchObject({ releasePasses: [], cash: 1500, cell: { detained: false } });
    expect(t.state.decks.deckA.discards).toContain("a11");
    expect(t.state.phase.t).toBe("awaitRoll");
  });

  it("uses the first pass held", () => {
    const t = detainedGame();
    givePass(t, "b05");
    t.apply([{ e: "CardDrawn", player: pid(0), deck: "deckA", cardId: "a11", kept: true }]);
    t.ok(pid(0), { type: "UseReleasePass", stepId: t.stepId });
    expect(t.player(pid(0)).releasePasses).toEqual(["a11"]);
    expect(t.state.decks.deckB.discards).toContain("b05");
  });

  it("no pass: INVALID", () => {
    const t = detainedGame();
    expect(t.run(pid(0), { type: "UseReleasePass", stepId: t.stepId })).toMatchObject({ ok: false, error: { code: "INVALID" } });
  });

  it.each([
    { cmd: "PayCellFine" as const },
    { cmd: "UseReleasePass" as const },
  ])("$cmd outside cellDecision is ILLEGAL_PHASE", ({ cmd }) => {
    const t = Table.game();
    givePass(t);
    expect(t.run(pid(0), { type: cmd, stepId: t.stepId })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
  });

  it("roll doubles: out and move, no roll again", () => {
    const t = detainedGame();
    const evs = roll(t, 3, 3); // 16 free
    expect(names(evs)).toEqual(expect.arrayContaining(["DiceRolled", "LeftCell", "TokenMoved"]));
    expect(only(evs, "DiceRolled")[0]).toMatchObject({ purpose: "cell", isDouble: true });
    expect(only(evs, "LeftCell")[0]).toMatchObject({ via: "doubles" });
    expect(t.player(pid(0))).toMatchObject({ position: 16, cell: { detained: false } });
    expect(t.state.turn.doubles).toBe(0);
    expect(t.state.phase.t).toBe("postRoll");
  });

  it("a cell roll never uses the boost die", () => {
    const t = detainedGame(0, { rules: { boostDie: true } });
    const evs = roll(t, 1, 2);
    expect(only(evs, "DiceRolled")[0]!.dice).toEqual({ d1: 1, d2: 2 });
  });

  it.each([
    { attempts: 0, max: 3 },
    { attempts: 1, max: 3 },
  ])("no doubles at $attempts attempts: stay, postRoll", ({ attempts, max }) => {
    const t = detainedGame(attempts, { rules: { maxCellTurns: max } });
    const evs = roll(t, 1, 2);
    expect(only(evs, "CellAttempt")[0]).toMatchObject({ attempts: attempts + 1 });
    expect(names(evs)).not.toContain("TokenMoved");
    expect(t.player(pid(0))).toMatchObject({ position: 10, cell: { detained: true, attempts: attempts + 1 } });
    expect(t.state.phase.t).toBe("postRoll");
  });

  it.each([
    { attempts: 2, max: 3 },
    { attempts: 0, max: 1 },
  ])("forced exit after maxCellTurns ($attempts + 1 of $max): fine, then move", ({ attempts, max }) => {
    const t = detainedGame(attempts, { rules: { maxCellTurns: max } });
    const evs = roll(t, 1, 2); // 13: unowned
    const order = names(evs).filter((n) => ["CellAttempt", "MoneyTransferred", "LeftCell", "TokenMoved"].includes(n));
    expect(order).toEqual(["CellAttempt", "MoneyTransferred", "LeftCell", "TokenMoved"]);
    expect(only(evs, "MoneyTransferred")[0]).toMatchObject({ from: pid(0), to: "bank", amount: 50, reason: "fine" });
    expect(only(evs, "LeftCell")[0]).toMatchObject({ via: "forced" });
    expect(t.player(pid(0))).toMatchObject({ position: 13, cash: 1450, cell: { detained: false } });
    expect(t.state.phase).toMatchObject({ t: "buyDecision", idx: 13 });
  });

  it("a forced fine the player cannot pay opens a debt; the cash goes first, then the move", () => {
    const t = detainedGame(2).setCash(pid(0), 20);
    const evs = roll(t, 1, 5); // 16: free
    expect(names(evs).indexOf("DebtOpened")).toBeLessThan(names(evs).indexOf("LeftCell"));
    expect(t.player(pid(0))).toMatchObject({ position: 16, cash: 0, cell: { detained: false } });
    const debt = t.state.pending.find((it) => it.kind === "debt");
    expect(debt).toMatchObject({ kind: "debt", debt: { debtor: pid(0), total: 50, creditors: [{ to: "bank", amount: 30 }] } });
    expect(t.state.phase).toMatchObject({ t: "resolvingLanding", idx: 16 });
    expect(t.state.turn.deadlineAt).toBeNull();
  });

  it("a forced exit onto rent after an unpaid fine: the rent is a second debt", () => {
    const t = detainedGame(2).setCash(pid(0), 20).own(13, pid(1));
    roll(t, 1, 2); // 13: owned by p1
    const debts = t.state.pending.flatMap((it) => (it.kind === "debt" ? [it.debt] : []));
    expect(debts.map((d) => d.reason)).toEqual(["fine", "rent"]);
    expect(t.player(pid(0)).cash).toBe(0);
  });
});

describe("rent while detained", () => {
  it.each([
    { on: true, rent: 2 },
    { on: false, rent: 0 },
  ])("rentWhileDetained $on", ({ on, rent }) => {
    const t = Table.game({ rules: { rentWhileDetained: on } }).own(1, pid(1)).moveTo(pid(0), 21);
    t.apply([{ e: "SentToCell", player: pid(1), reason: "space" }]);
    const evs = roll(t, 1, 3); // 1, passing start
    const paid = only(evs, "MoneyTransferred").filter((e) => e.to === pid(1));
    expect(paid.map((e) => e.amount)).toEqual(rent > 0 ? [rent] : []);
    expect(t.state.phase.t).toBe("postRoll");
  });
});
