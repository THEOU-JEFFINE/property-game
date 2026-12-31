// A minimal pure bot that always moves the game on (docs/stage3-design.md §3.6). Scaffold file:
// S uses it to test the sim runner before the strategies land; B keeps it as a test baseline.
import { boardSel, type Command, type CommandType } from "@game/engine";
import type { Bot, BotDecision, BotInput } from "./types";

type Cmd<K extends CommandType> = Extract<Command, { type: K }>;
const first = <K extends CommandType>(legal: readonly Command[], type: K): Cmd<K> | undefined =>
  legal.find((c): c is Cmd<K> => c.type === type);

/** Buys what it can afford, never bids above list price, rejects every trade, never builds. */
export const fallbackBot: Bot = {
  id: "greedy",
  decide(input: BotInput): BotDecision {
    const { legal, view, me, prompt } = input;
    const pick = (...types: CommandType[]): BotDecision => {
      for (const t of types) {
        const c = first(legal, t);
        if (c) return { cmd: c };
      }
      return { cmd: null };
    };
    switch (prompt.kind) {
      case "debt": {
        const d = boardSel.debtsOf(view, me)[0];
        const raise = pick("SellBuilding", "Mortgage");
        if (raise.cmd || !d) return raise;
        return { cmd: { type: "DeclareBankruptcy", debtId: d.id } };
      }
      case "mortgageTransfer":
        return pick("ResolveMortgageTransfer");
      case "auction": {
        const a = boardSel.currentAuction(view);
        const bid = first(legal, "PlaceBid");
        const sp = a && view.board ? view.board.spaces[a.lot.idx] : undefined;
        const price = sp && "price" in sp ? sp.price : 0;
        if (bid && bid.amount <= price) return { cmd: bid };
        return pick("PassAuction");
      }
      case "trade":
        return pick("RejectTrade", "WithdrawTrade");
      case "turn":
        return pick("Roll", "UseReleasePass", "ChooseShuttle", "Buy", "Decline", "EndTurn");
      case "offTurn":
        return { cmd: null };
    }
  },
};
