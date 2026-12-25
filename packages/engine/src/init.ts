// Initial lobby state and secret. Core: implemented, not owned by a group.
import { ENGINE_VERSION } from "./constants";
import { stateHash } from "./hash";
import type { GameState, HouseRules, RulesChoice, ServerSecret } from "./types";

export interface InitConfig {
  gameId: string;
  /** sha256(seed || salt) hex, computed by the server at room creation. */
  seedCommitment: string;
  /** Normally { preset: "auto" }. */
  rulesChoice: RulesChoice;
  /** content.resolveRules(rulesChoice, 1). */
  rules: HouseRules;
}

export const rulesHashOf = (rules: HouseRules): string => stateHash(rules);

export function initialState(cfg: InitConfig): GameState {
  if (!cfg.gameId) throw new Error("gameId required");
  return {
    gameId: cfg.gameId,
    engineVersion: ENGINE_VERSION,
    stepId: 0,
    nextNo: 1,
    rulesChoice: cfg.rulesChoice,
    rules: cfg.rules,
    rulesHash: rulesHashOf(cfg.rules),
    locked: false,
    board: null,
    players: [],
    hostSeat: 0,
    turn: { round: 0, firstSeat: 0, player: null, doubles: 0, rollAgain: false, bonusPending: false, opensAt: 0, budgetAt: 0, deadlineAt: null },
    phase: { t: "lobby" },
    pending: [],
    auctionQueue: [],
    pause: null,
    endVote: null,
    properties: {},
    bank: { small: cfg.rules.stock.small, large: cfg.rules.stock.large, jackpot: 0 },
    decks: { deckA: { remaining: 0, discards: [] }, deckB: { remaining: 0, discards: [] } },
    trades: {},
    lastDice: null,
    seedCommitment: cfg.seedCommitment,
    startedAt: null,
    endAt: null,
  };
}

/** seedHex and saltHex are what the server committed to; they are revealed in GameEnded. */
export function initialSecret(reveal: { seedHex: string; saltHex: string }): ServerSecret {
  return { deckOrder: { deckA: [], deckB: [] }, seedReveal: `${reveal.seedHex}.${reveal.saltHex}` };
}
