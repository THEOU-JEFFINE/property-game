// Group A: decks and card effects. See docs/stage2-design.md §5.6.
import { nearestForward, ownedBy, seatOrderAfter, streetSpace } from "../board";
import { transfer } from "../flow";
import type { Tx } from "../tx";
import { DECK_KINDS, type CardEffect, type CardId, type DeckKind, type PlayerId } from "../types";
import { charge } from "../deals/debt";
import { rentFor } from "../economy/rent";
import { sinkFor } from "../economy/tax";
import { sendToCell } from "./cell";
import { resolveLanding } from "./landing";
import { walk, walkTo } from "./movement";
import { rollDice } from "./roll";

/** Fisher-Yates with ctx.rng (for i = n-1..1: j = int(i+1), swap). Sets tx.secret.deckOrder[deck], emits DeckShuffled{count}. */
export function shuffleDeck(tx: Tx, deck: DeckKind, cards: readonly CardId[]): void {
  const order = [...cards];
  for (let i = order.length - 1; i >= 1; i--) {
    const j = tx.ctx.rng.int(i + 1);
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }
  tx.secret = { ...tx.secret, deckOrder: { ...tx.secret.deckOrder, [deck]: order } };
  tx.emit({ e: "DeckShuffled", deck, count: order.length });
}

/** At HostStart, after GameStarted: shuffle every deck of the board. */
export function initDecks(tx: Tx): void {
  for (const deck of DECK_KINDS) shuffleDeck(tx, deck, tx.board.decks[deck].map((c) => c.id));
}

/**
 * Draw the front card (reshuffle the discards first when the pile is empty; nothing if both
 * are empty). CardDrawn{kept: effect is releasePass}, then applyCardEffect.
 */
export function drawCard(tx: Tx, player: PlayerId, deck: DeckKind): void {
  const pile = tx.state.decks[deck];
  if (pile.remaining === 0) {
    if (pile.discards.length === 0) return;
    shuffleDeck(tx, deck, pile.discards);
  }
  const order = tx.secret.deckOrder[deck];
  const cardId = order[0];
  const card = cardId === undefined ? undefined : tx.board.decks[deck].find((c) => c.id === cardId);
  if (!card) throw new Error(`deck ${deck} order and state disagree`);
  tx.secret = { ...tx.secret, deckOrder: { ...tx.secret.deckOrder, [deck]: order.slice(1) } };
  tx.emit({ e: "CardDrawn", player, deck, cardId: card.id, kept: card.effect.t === "releasePass" });
  applyCardEffect(tx, player, card.effect);
}

/** Every CardEffect kind (§5.6 table). Moves end with resolveLanding. */
export function applyCardEffect(tx: Tx, player: PlayerId, effect: CardEffect): void {
  const rules = tx.state.rules;
  switch (effect.t) {
    case "moveTo":
      walkTo(tx, player, effect.idx, effect.collectStart);
      resolveLanding(tx, player);
      return;
    case "moveBy":
      walk(tx, player, effect.n);
      resolveLanding(tx, player);
      return;
    case "moveToNearest": {
      const from = tx.player(player).position;
      const target = nearestForward(tx.board, from, (s) => s.kind === effect.kind);
      if (target === null) return;
      walkTo(tx, player, target, true);
      const multiplier = effect.rentMultiplier;
      if (effect.kind === "utility" && effect.reroll) {
        // The rent roll is drawn only when rent is due (§3.4).
        if (rentFor(tx.state, target, player, { diceTotal: 2, multiplier, flatUtility: true }) > 0) {
          const d = rollDice(tx, player, "rent", false);
          resolveLanding(tx, player, { diceTotal: d.d1 + d.d2, multiplier, flatUtility: true });
          return;
        }
      }
      resolveLanding(tx, player, { multiplier });
      return;
    }
    case "bank":
      if (effect.amount > 0) transfer(tx, "bank", player, effect.amount, "card");
      else if (effect.amount < 0) charge(tx, player, [{ to: sinkFor(rules, "card"), amount: -effect.amount }], "card");
      return;
    case "eachPlayer": {
      const me = tx.player(player);
      const others = seatOrderAfter(tx.state, me.seat).filter((p) => p.status === "active");
      if (others.length === 0 || effect.amount === 0) return;
      if (effect.amount > 0) {
        for (const o of others) charge(tx, o.id, [{ to: player, amount: effect.amount }], "card");
      } else {
        charge(tx, player, others.map((o) => ({ to: o.id, amount: -effect.amount })), "card");
      }
      return;
    }
    case "repairs": {
      let total = 0;
      for (const idx of ownedBy(tx.state, player)) {
        if (!streetSpace(tx.board, idx)) continue;
        const p = tx.state.properties[idx]!;
        total += p.small * effect.perSmall + (p.large ? effect.perLarge : 0);
      }
      if (total > 0) charge(tx, player, [{ to: sinkFor(rules, "card"), amount: total }], "card");
      return;
    }
    case "goToCell":
      sendToCell(tx, player, "card");
      return;
    case "releasePass":
      // CardDrawn{kept: true} already gave it to the player.
      return;
  }
}
