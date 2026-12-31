// The random strategy (docs/stage3-design.md §3.6): a fuzz baseline that still moves games on.
import { boardSel, createTestRng, type Command, type Rng } from "@game/engine";
import { priceOf } from "./eval";
import { RANDOM_WEIGHTS as W } from "./params";
import type { Bot, BotDecision, BotInput } from "./types";

const TURN = new Set(["Roll", "ChooseShuttle", "PayCellFine", "UseReleasePass", "Buy", "Decline", "EndTurn"]);
const ASSET = new Set(["Mortgage", "Unmortgage", "SellBuilding"]);

function weight(c: Command): number {
  if (TURN.has(c.type)) return W.turn;
  if (ASSET.has(c.type)) return W.asset;
  switch (c.type) {
    case "Build":
      return W.Build;
    case "PlaceBid":
      return W.PlaceBid;
    case "PassAuction":
      return W.PassAuction;
    case "AcceptTrade":
      return W.AcceptTrade;
    case "RejectTrade":
      return W.RejectTrade;
    case "ProposeTrade":
    case "CounterTrade":
    case "WithdrawTrade":
      return W.otherTrade;
    default:
      return 0;
  }
}

/** Uniform in [0, 1) from the rng, in 1/10^6 steps. */
const unit = (rng: Rng): number => rng.int(1_000_000) / 1_000_000;

function pickWeighted(rng: Rng, items: readonly Command[]): Command | null {
  const ws = items.map((c) => Math.round(weight(c) * 1000));
  const total = ws.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  let r = rng.int(total);
  for (let i = 0; i < items.length; i++) {
    r -= ws[i]!;
    if (r < 0) return items[i]!;
  }
  return null;
}

export const randomBot: Bot = {
  id: "random",
  decide(input: BotInput): BotDecision {
    const { view, me, legal, prompt } = input;
    const rng = createTestRng(input.seed);
    switch (prompt.kind) {
      case "debt": {
        const raise = legal.filter((c) => c.type === "SellBuilding" || c.type === "Mortgage");
        if (raise.length > 0) return { cmd: raise[rng.int(raise.length)]! };
        const d = boardSel.debtsOf(view, me)[0];
        return { cmd: d ? { type: "DeclareBankruptcy", debtId: d.id } : null };
      }
      case "mortgageTransfer": {
        const opts = legal.filter((c) => c.type === "ResolveMortgageTransfer");
        return { cmd: opts.length > 0 ? opts[rng.int(opts.length)]! : null };
      }
      case "auction": {
        const a = boardSel.currentAuction(view);
        const bid = legal.find((c) => c.type === "PlaceBid");
        const pass = legal.find((c) => c.type === "PassAuction") ?? null;
        if (!a || !bid || bid.type !== "PlaceBid") return { cmd: pass };
        const cap = (0.3 + unit(rng)) * priceOf(view, a.lot.idx);
        return { cmd: bid.amount <= cap && rng.int(3) < 2 ? bid : pass };
      }
      case "trade": {
        const id = prompt.key.split(":")[1] ?? "";
        const mine = legal.filter((c) => "tradeId" in c && c.tradeId === id);
        const accept = mine.find((c) => c.type === "AcceptTrade");
        if (accept && unit(rng) < W.accept) return { cmd: accept };
        return { cmd: mine.find((c) => c.type === "RejectTrade" || c.type === "WithdrawTrade") ?? null };
      }
      case "turn": {
        const ph = view.phase;
        if (ph.t === "awaitRoll") return { cmd: { type: "Roll", stepId: view.stepId } };
        if (ph.t === "buyDecision") {
          const buy = legal.find((c) => c.type === "Buy");
          const decline = legal.find((c) => c.type === "Decline") ?? null;
          return { cmd: buy && unit(rng) < W.buy ? buy : decline };
        }
        if (ph.t === "cellDecision" && !legal.some((c) => c.type === "Roll")) {
          const other = legal.filter((c) => c.type === "PayCellFine" || c.type === "UseReleasePass");
          return { cmd: other.length > 0 && rng.int(2) === 0 ? other[rng.int(other.length)]! : { type: "Roll", stepId: view.stepId } };
        }
        // Keep the turn moving: after 8 commands under one prompt, end it.
        if (ph.t === "postRoll" && input.step >= 8) return { cmd: legal.find((c) => c.type === "EndTurn") ?? null };
        return { cmd: pickWeighted(rng, legal.filter((c) => c.type !== "DeclareBankruptcy")) };
      }
      case "offTurn": {
        if (unit(rng) < W.offTurnNull || input.step >= 3) return { cmd: null };
        return { cmd: pickWeighted(rng, legal.filter((c) => c.type === "Build" || ASSET.has(c.type) || c.type === "ProposeTrade")) };
      }
    }
  },
};
