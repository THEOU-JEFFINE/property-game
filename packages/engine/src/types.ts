// Engine types (plan §5.3, adapted). docs/stage2-design.md §2 lists every deviation.
// Rules for this file: plain data only, JSON-safe, no classes, no functions.

// ---------- ids & primitives ----------
// Plain string aliases, not branded (design decision 1): the wire schemas, fixtures and
// property tests stay simple, and the protocol can tie its zod types to these exactly.
export type PlayerId = string;
export type GroupId = string;
export type CardId = string;
/** "T<n>", made by the engine from state.nextNo. */
export type TradeId = string;
/** "A<n>" */
export type AuctionId = string;
/** "D<n>" */
export type DebtId = string;
export type SpaceIdx = number;
/** Integers only. */
export type Money = number;
export type DeckKind = "deckA" | "deckB";
export const DECK_KINDS: readonly DeckKind[] = ["deckA", "deckB"];
export type Viewer = PlayerId | "spectator";
/** Where money comes from or goes to. The bank has unlimited money. */
export type Account = PlayerId | "bank" | "jackpot";

// ---------- board (static content, embedded in state at GameStarted) ----------
export type Space =
  | { kind: "start"; idx: SpaceIdx }
  | {
      kind: "street";
      idx: SpaceIdx;
      group: GroupId;
      price: Money;
      buildCost: Money;
      /** rent[0] unimproved, rent[1..4] with 1..4 small buildings, rent[5] with a large one. */
      rent: readonly [Money, Money, Money, Money, Money, Money];
    }
  | { kind: "transit"; idx: SpaceIdx; price: Money; baseRent: Money }
  /** Rent = dice total x multipliers[count owned - 1]. */
  | { kind: "utility"; idx: SpaceIdx; price: Money; multipliers: readonly number[] }
  | { kind: "card"; idx: SpaceIdx; deck: DeckKind }
  /** Tax = amount, or min(amount, pctOfNetWorth % of net worth) when pctOfNetWorth is set. */
  | { kind: "tax"; idx: SpaceIdx; amount: Money; pctOfNetWorth?: number | undefined }
  | { kind: "holdingCell"; idx: SpaceIdx }
  | { kind: "goToCell"; idx: SpaceIdx }
  /** Collects the jackpot when jackpot is on. */
  | { kind: "free"; idx: SpaceIdx };
export type SpaceKind = Space["kind"];
export type StreetSpace = Extract<Space, { kind: "street" }>;
export type TransitSpace = Extract<Space, { kind: "transit" }>;
export type UtilitySpace = Extract<Space, { kind: "utility" }>;
export type PropertySpace = StreetSpace | TransitSpace | UtilitySpace;

export type CardEffect =
  | { t: "moveTo"; idx: SpaceIdx; collectStart: boolean }
  /** n > 0 walks forward (salary when passing start), n < 0 walks back (no salary). */
  | { t: "moveBy"; n: number }
  /** Rent there is multiplied by rentMultiplier. Utility with reroll: rent = new 2-dice total x rentMultiplier. */
  | { t: "moveToNearest"; kind: "transit" | "utility"; rentMultiplier: number; reroll?: boolean | undefined }
  /** amount > 0: bank pays the player. amount < 0: the player pays (bank or jackpot). */
  | { t: "bank"; amount: Money }
  /** amount > 0: every other active player pays the drawer. amount < 0: the drawer pays each of them. */
  | { t: "eachPlayer"; amount: Money }
  | { t: "repairs"; perSmall: Money; perLarge: Money }
  | { t: "goToCell" }
  | { t: "releasePass" };
/** Card text lives in the theme, keyed by id. */
export interface CardDef {
  id: CardId;
  deck: DeckKind;
  effect: CardEffect;
}

export interface BoardDef {
  id: string;
  version: number;
  spaces: readonly Space[];
  /** Street groups only. Members in board order. */
  groups: Record<GroupId, readonly SpaceIdx[]>;
  decks: Record<DeckKind, readonly CardDef[]>;
  /** Defaults; the rules preset may override them. */
  stock: { small: number; large: number };
  economy: {
    startingCash: Money;
    salary: Money;
    /** Transit rent = baseRent x transitMultipliers[count owned - 1]. Length = number of transit spaces. */
    transitMultipliers: readonly number[];
  };
}

// ---------- house rules (validated in content, frozen at start, hash journaled) ----------
export type EndRule =
  | { mode: "lastStanding" }
  | { mode: "rounds"; maxRounds: number }
  | { mode: "timed"; minutes: number }
  | { mode: "netWorthTarget"; target: Money }
  | { mode: "roundsOrTimed"; maxRounds: number; minutes: number };

export interface TimerRules {
  /** awaitRoll and cellDecision, counted from opensAt. */
  rollMs: number;
  /** buyDecision, shuttleChoice, mortgageTransfer. */
  decideMs: number;
  auctionMs: number;
  /** Anti-snipe window and extension (plan: 3 s). */
  auctionExtendMs: number;
  /** Hard cap from auction start. */
  auctionMaxMs: number;
  raiseFundsMs: number;
  tradeTtlMs: number;
  /** postRoll ends at TurnStarted.opensAt + turnBudgetMs (at least RESUME_MIN_MS after entering it). */
  turnBudgetMs: number;
}

export interface AfkRules {
  /** Auto-actions in a row before the reconnect timer starts for a connected player. */
  maxStrikes: number;
  /** Reconnect timer. Host-settable 60_000-600_000. */
  reconnectMs: number;
  /**
   * The engine pauses at once when no active player is connected (reason noHumans). After
   * this long in that pause the runtime marks the room suspended and may unload it.
   */
  noHumansSuspendMs: number;
}

export interface HouseRules {
  /** Board id in content. The BoardDef itself travels in GameStarted. */
  board: string;
  startingCash: Money;
  salary: Money;
  stock: { small: number; large: number };
  doubleSalaryOnExactLanding: boolean;
  auctionOnDecline: boolean;
  auctionMinIncrement: Money;
  evenBuilding: boolean;
  unimprovedSetMultiplier: number;
  /** Interest on unmortgage, and the fee for taking over a mortgaged property. */
  mortgageInterestPct: number;
  rentWhileDetained: boolean;
  cellFine: Money;
  maxCellTurns: number;
  jackpot: "off" | "taxesAndFines" | "taxesFinesAndFixed";
  boostDie: boolean;
  tripleDoublesToCell: boolean;
  multiCreditorSplit: "seatOrder" | "proRata";
  bankBankruptcy: "auctionAll" | "returnUnowned";
  privateTrades: boolean;
  end: EndRule;
  endVote: { threshold: "majorityConnectedHumans" | "allConnectedHumans" };
  timers: TimerRules;
  afk: AfkRules;
}

/** Shallow fields replace; timers, afk, stock and endVote merge one level deep; end replaces whole. */
export interface RulesOverrides {
  board?: string | undefined;
  startingCash?: Money | undefined;
  salary?: Money | undefined;
  stock?: { small?: number | undefined; large?: number | undefined } | undefined;
  doubleSalaryOnExactLanding?: boolean | undefined;
  auctionOnDecline?: boolean | undefined;
  auctionMinIncrement?: Money | undefined;
  evenBuilding?: boolean | undefined;
  unimprovedSetMultiplier?: number | undefined;
  mortgageInterestPct?: number | undefined;
  rentWhileDetained?: boolean | undefined;
  cellFine?: Money | undefined;
  maxCellTurns?: number | undefined;
  jackpot?: HouseRules["jackpot"] | undefined;
  boostDie?: boolean | undefined;
  tripleDoublesToCell?: boolean | undefined;
  multiCreditorSplit?: HouseRules["multiCreditorSplit"] | undefined;
  bankBankruptcy?: HouseRules["bankBankruptcy"] | undefined;
  privateTrades?: boolean | undefined;
  end?: EndRule | undefined;
  endVote?: { threshold?: HouseRules["endVote"]["threshold"] | undefined } | undefined;
  timers?: { [K in keyof TimerRules]?: number | undefined } | undefined;
  afk?: { [K in keyof AfkRules]?: number | undefined } | undefined;
}

/** What the host picked. preset "auto" picks by player count at HostStart. */
export interface RulesChoice {
  preset: string;
  overrides?: RulesOverrides | undefined;
}

/** Injected into decide (server: built from @game/content). Pure data lookups only. */
export interface ContentPort {
  resolveRules(choice: RulesChoice, playerCount: number): { ok: true; rules: HouseRules } | { ok: false; msg: string };
  board(id: string): BoardDef | null;
}

// ---------- dynamic state ----------
export type PlayerStatus = "active" | "bankrupt" | "left";

export interface Player {
  id: PlayerId;
  seat: number;
  name: string;
  /** "#rrggbb", unique per game. */
  color: string;
  /** Token shape id, unique per game. */
  tokenStyle: string;
  /** 1-3 chars, derived from the name unless set. */
  initials: string;
  /** Lobby only. */
  ready: boolean;
  cash: Money;
  position: SpaceIdx;
  cell: { detained: false } | { detained: true; attempts: number };
  /** Release pass card ids held. A held pass is out of its deck. */
  releasePasses: CardId[];
  status: PlayerStatus;
  conn: {
    connected: boolean;
    /** Room time of the last connection change (host migration counts from here). */
    since: number;
    afkStrikes: number;
    /** Reconnect timer deadline, or null. */
    removeAt: number | null;
  };
}

export interface PropertyState {
  owner: PlayerId | null;
  mortgaged: boolean;
  /** 0-4; 0 when large. */
  small: number;
  large: boolean;
  /** Set while the asset is an auction lot or part of an open mortgage transfer. Debts never lock. */
  lockedBy?: { kind: "auction" | "mortgageTransfer"; ref: string } | undefined;
}

export interface TradeOffer {
  cash: Money;
  properties: SpaceIdx[];
  releasePasses: CardId[];
}

export type TradeStatus = "open" | "accepted" | "rejected" | "withdrawn" | "expired" | "void";

/** `from` gives `give` and receives `get`. The orientation never changes across revisions. */
export interface Trade {
  id: TradeId;
  revision: number;
  from: PlayerId;
  to: PlayerId;
  give: TradeOffer;
  get: TradeOffer;
  lastActor: PlayerId;
  status: TradeStatus;
  expiresAt: number;
}

export interface Auction {
  id: AuctionId;
  lot: { kind: "property"; idx: SpaceIdx };
  eligible: PlayerId[];
  passed: PlayerId[];
  high: { by: PlayerId; amount: Money } | null;
  /** Every accepted bid, oldest first. When a bidder drops out, the best remaining bid becomes high again. */
  bids: { by: PlayerId; amount: Money }[];
  startedAt: number;
  endsAt: number;
  /** startedAt + auctionMaxMs. Anti-snipe never extends past it. */
  hardEndAt: number;
}

export interface DebtCreditor {
  to: Account;
  /** Still owed. */
  amount: Money;
}

export interface Debt {
  id: DebtId;
  debtor: PlayerId;
  /** In payment order (seatOrder mode pays them front to back). */
  creditors: DebtCreditor[];
  /** Original total, for display. */
  total: Money;
  reason: string;
  /**
   * null while frozen (debtor disconnected). A frozen debt waits for the debtor to return or
   * be removed by the reconnect timer (D2); only hardDeadlineAt still applies.
   */
  deadlineAt: number | null;
  /** Set while frozen. */
  frozenRemainingMs?: number | undefined;
  /**
   * Absolute cap: opened + raiseFundsMs + afk.reconnectMs. Freezing and unfreezing never move
   * it (only pauses and rebases do), so dropping and reconnecting cannot hold a debt open
   * forever. One drop while the debt runs always hits the reconnect timer first.
   */
  hardDeadlineAt: number;
}

export type Interrupt =
  | { kind: "auction"; auction: Auction }
  | { kind: "debt"; debt: Debt }
  | { kind: "mortgageTransfer"; player: PlayerId; props: SpaceIdx[]; deadlineAt: number };

export type BoostFace = 1 | 2 | 3 | "shuttle" | "bonus";
export interface Dice {
  d1: number;
  d2: number;
  boost?: BoostFace | undefined;
}

export type GameOverReason = "lastStanding" | "rounds" | "timed" | "target" | "vote";

export type Phase =
  | { t: "lobby" }
  | { t: "awaitRoll"; player: PlayerId; opensAt: number }
  | { t: "cellDecision"; player: PlayerId; opensAt: number }
  | { t: "shuttleChoice"; player: PlayerId; options: number[] }
  /** Landing effects in flight; only persisted while the interrupt stack is not empty. */
  | { t: "resolvingLanding"; player: PlayerId; idx: SpaceIdx }
  | { t: "buyDecision"; player: PlayerId; idx: SpaceIdx }
  | { t: "postRoll"; player: PlayerId }
  | { t: "gameOver"; winners: PlayerId[]; reason: GameOverReason };
export type PhaseT = Phase["t"];

export interface TurnState {
  round: number;
  /** Seat of the first player of the game. A new round starts when play wraps past it. */
  firstSeat: number;
  player: PlayerId | null;
  /** Doubles rolled this turn (move rolls only). */
  doubles: number;
  /** The last move roll was a double and the player may roll again. */
  rollAgain: boolean;
  /** The last move roll showed the boost "bonus" face; the bonus move is still to come. */
  bonusPending: boolean;
  /** TurnStarted.opensAt (pacing floor). */
  opensAt: number;
  /** opensAt + turnBudgetMs. */
  budgetAt: number;
  /** Deadline of the current phase; null while the interrupt stack blocks the turn. */
  deadlineAt: number | null;
}

export interface EndVote {
  yes: PlayerId[];
  no: PlayerId[];
  openedAt: number;
}

export interface GameState {
  gameId: string;
  engineVersion: number;
  /** Bumps on every PhaseChanged. Scoped precondition for turn commands. */
  stepId: number;
  /** Counter for engine ids (T/A/D). Every event that carries a new id raises it past that id. */
  nextNo: number;
  /** Lobby: what the host picked. rules = its resolution for the current player count. */
  rulesChoice: RulesChoice;
  rules: HouseRules;
  rulesHash: string;
  locked: boolean;
  /** null in the lobby. */
  board: BoardDef | null;
  /** Sorted by seat. Seats may have gaps after a lobby kick. */
  players: Player[];
  hostSeat: number;
  turn: TurnState;
  phase: Phase;
  /** Bottom to top. The top (last) resolves first. */
  pending: Interrupt[];
  /** Lots still to auction after a bankruptcy to the bank (auctionAll). Front first. */
  auctionQueue: SpaceIdx[];
  pause: null | { reason: "host" | "noHumans"; since: number };
  endVote: EndVote | null;
  /** One entry per street, transit and utility, keyed by idx. Empty in the lobby. */
  properties: Record<SpaceIdx, PropertyState>;
  bank: { small: number; large: number; jackpot: Money };
  /** Draw pile size and public discard pile. The order is secret. */
  decks: Record<DeckKind, { remaining: number; discards: CardId[] }>;
  /** Open trades only. Closed trades are removed. */
  trades: Record<TradeId, Trade>;
  lastDice: Dice | null;
  /** sha256(seed || salt), fixed at room creation. */
  seedCommitment: string;
  startedAt: number | null;
  /** Timed end modes: the first turn boundary at or after this time ends the game. Shifted by pauses. */
  endAt: number | null;
}

/** Server only. Never in GameState, never sent. */
export interface ServerSecret {
  /** Draw pile order, front first. */
  deckOrder: Record<DeckKind, CardId[]>;
  /** "<seedHex>.<saltHex>", published in GameEnded. */
  seedReveal: string;
}

// ---------- commands (client -> server) ----------
export interface BuildArgs {
  idx: SpaceIdx;
  size: "small" | "large";
}

export type Command =
  // turn (scoped by stepId)
  | { type: "Roll"; stepId: number }
  | { type: "ChooseShuttle"; stepId: number; steps: number }
  | { type: "PayCellFine"; stepId: number }
  | { type: "UseReleasePass"; stepId: number }
  | { type: "Buy"; stepId: number }
  | { type: "Decline"; stepId: number }
  | { type: "EndTurn"; stepId: number }
  // auction (scoped by auctionId)
  | { type: "PlaceBid"; auctionId: AuctionId; amount: Money }
  | { type: "PassAuction"; auctionId: AuctionId }
  // assets (any time in game)
  | { type: "Build"; idx: SpaceIdx; size: "small" | "large" }
  | { type: "SellBuilding"; idx: SpaceIdx; size: "small" | "large" }
  | { type: "Mortgage"; idx: SpaceIdx }
  | { type: "Unmortgage"; idx: SpaceIdx }
  | { type: "ResolveMortgageTransfer"; choices: { idx: SpaceIdx; payOffNow: boolean }[] }
  // trades (scoped by tradeId + revision)
  | { type: "ProposeTrade"; to: PlayerId; give: TradeOffer; get: TradeOffer }
  | { type: "CounterTrade"; tradeId: TradeId; revision: number; give: TradeOffer; get: TradeOffer }
  | { type: "AcceptTrade"; tradeId: TradeId; revision: number }
  | { type: "RejectTrade"; tradeId: TradeId }
  | { type: "WithdrawTrade"; tradeId: TradeId }
  // debt (scoped by debtId). Cash pays debts automatically, so there is no PayDebt.
  /** Concede. With debtId: STALE if that debt is gone (the click was about it). Without: concede at any time. */
  | { type: "DeclareBankruptcy"; debtId?: DebtId | undefined }
  | { type: "VoteEndGame"; yes: boolean }
  // lobby and host (journaled like everything else)
  | { type: "SetProfile"; name?: string | undefined; color?: string | undefined; tokenStyle?: string | undefined; initials?: string | undefined }
  | { type: "SetReady"; ready: boolean }
  | { type: "HostSetRules"; preset: string; overrides?: RulesOverrides | undefined }
  | { type: "HostKick"; player: PlayerId }
  | { type: "HostTransfer"; to: PlayerId }
  | { type: "HostLock"; locked: boolean }
  | { type: "HostStart" }
  | { type: "HostPause" }
  | { type: "HostResume" }
  /** The new token goes only in the host's ack. Never journaled. */
  | { type: "HostReissueSeat"; seat: number };
export type CommandType = Command["type"];

// ---------- system commands (runtime only, never on the wire) ----------
export type SystemCommand =
  | { type: "AddPlayer"; playerId: PlayerId; name: string }
  | { type: "Timeout"; timerToken: string }
  | { type: "PlayerConnection"; player: PlayerId; connected: boolean }
  | { type: "RebaseTimers"; deltaMs: number }
  | { type: "SuspendNoHumans" }
  | { type: "ResumeFromSuspend" };

export type DecideInput = { actor: PlayerId; cmd: Command } | { actor: "system"; cmd: SystemCommand };

// ---------- events (the only thing evolve consumes) ----------
export interface PlayerProfile {
  id: PlayerId;
  seat: number;
  name: string;
  color: string;
  tokenStyle: string;
  initials: string;
}

export type BuildingReason = "build" | "sell" | "shortageBreak" | "liquidation" | "bankruptcy";

export type GameEvent =
  // lobby
  | { e: "PlayerJoined"; player: PlayerProfile; at: number }
  | { e: "PlayerLeftLobby"; player: PlayerId; reason: "kicked" }
  | { e: "ProfileChanged"; player: PlayerProfile }
  | { e: "ReadyChanged"; player: PlayerId; ready: boolean }
  | { e: "RulesChanged"; choice: RulesChoice; rules: HouseRules; rulesHash: string }
  | { e: "LobbyLocked"; locked: boolean }
  | { e: "HostChanged"; from: number; to: number; reason: "transfer" | "migrate" | "removed" | "bankrupt" }
  | { e: "SeatTokenRotated"; seat: number }
  // start and turns
  | {
      e: "GameStarted";
      order: PlayerId[];
      board: BoardDef;
      rules: HouseRules;
      rulesHash: string;
      seedCommitment: string;
      startedAt: number;
      endAt: number | null;
    }
  | { e: "DeckShuffled"; deck: DeckKind; count: number }
  | { e: "TurnStarted"; player: PlayerId; round: number; opensAt: number; budgetAt: number }
  | { e: "PhaseChanged"; phase: Phase; stepId: number; deadlineAt: number | null }
  | { e: "TurnUpdated"; doubles: number; rollAgain: boolean; bonusPending: boolean }
  | { e: "DiceRolled"; player: PlayerId; dice: Dice; isDouble: boolean; throwSeed: number; purpose: "move" | "cell" | "rent" }
  | { e: "TokenMoved"; player: PlayerId; from: SpaceIdx; to: SpaceIdx; path: SpaceIdx[]; mode: "walk" | "jump" }
  | { e: "SalaryPaid"; player: PlayerId; amount: Money }
  | { e: "SentToCell"; player: PlayerId; reason: "space" | "card" | "tripleDoubles" }
  | { e: "CellAttempt"; player: PlayerId; attempts: number }
  | { e: "LeftCell"; player: PlayerId; via: "fine" | "pass" | "doubles" | "forced" }
  // cards
  | { e: "CardDrawn"; player: PlayerId; deck: DeckKind; cardId: CardId; kept: boolean }
  | { e: "ReleasePassReturned"; player: PlayerId; cardId: CardId; reason: "used" | "bankrupt" }
  | { e: "ReleasePassTransferred"; cardId: CardId; from: PlayerId; to: PlayerId }
  // money and property
  | { e: "MoneyTransferred"; from: Account; to: Account; amount: Money; reason: string }
  | { e: "PropertyBought"; player: PlayerId; idx: SpaceIdx; price: Money }
  | { e: "OwnershipTransferred"; idx: SpaceIdx; from: PlayerId | null; to: PlayerId | null }
  | { e: "BuildingChanged"; idx: SpaceIdx; small: number; large: boolean; bankSmall: number; bankLarge: number; reason: BuildingReason }
  | { e: "MortgageChanged"; idx: SpaceIdx; mortgaged: boolean; amount: Money }
  // auctions
  | { e: "AuctionStarted"; auction: Auction }
  | { e: "BidPlaced"; auctionId: AuctionId; by: PlayerId; amount: Money; endsAt: number }
  | { e: "AuctionPassed"; auctionId: AuctionId; by: PlayerId }
  | { e: "AuctionUpdated"; auction: Auction }
  | { e: "AuctionEnded"; auctionId: AuctionId; winner: PlayerId | null; amount: Money }
  | { e: "AuctionQueued"; lots: SpaceIdx[] }
  // trades
  | { e: "TradeUpdated"; trade: Trade }
  /** Stand-in sent instead of TradeUpdated to non-parties when privateTrades is on. */
  /** Only the id (keeps nextNo in step) and status: who trades with whom stays private. */
  | { e: "TradeActivity"; tradeId: TradeId; status: TradeStatus }
  | { e: "TradeExecuted"; tradeId: TradeId; revision: number }
  // debts and mortgage transfers
  | { e: "DebtOpened"; debt: Debt }
  | { e: "DebtUpdated"; debt: Debt }
  | { e: "DebtSettled"; debtId: DebtId; outcome: "paid" | "bankrupt" }
  | { e: "MortgageTransferOpened"; player: PlayerId; props: SpaceIdx[]; deadlineAt: number }
  | { e: "MortgageTransferResolved"; player: PlayerId }
  /** ref: "turn" | DebtId | "mt:<playerId>". deadlineAt null = frozen (debts only). */
  | { e: "DeadlineChanged"; ref: string; deadlineAt: number | null; frozenRemainingMs?: number | undefined }
  // players
  | { e: "PlayerBankrupt"; player: PlayerId; to: PlayerId | "bank" }
  | { e: "PlayerRemoved"; player: PlayerId; reason: "reconnectTimeout" | "kicked" }
  | { e: "AutoAction"; player: PlayerId; action: CommandType | "Liquidate"; afkStrikes: number; removeAt: number | null }
  | { e: "AfkReset"; player: PlayerId }
  | { e: "ConnectionChanged"; player: PlayerId; connected: boolean; at: number; removeAt: number | null }
  // table
  | { e: "GamePaused"; reason: "host" | "noHumans"; at: number }
  | { e: "GameResumed"; deltaMs: number }
  | { e: "TimersRebased"; deltaMs: number }
  | { e: "EndVoteChanged"; vote: EndVote | null }
  | { e: "GameEnded"; winners: PlayerId[]; reason: GameOverReason; netWorths: Record<PlayerId, Money>; seedReveal: string };
export type EventName = GameEvent["e"];

export type RuleErrorCode =
  | "NOT_SEATED"
  | "NOT_HOST"
  | "NOT_YOUR_TURN"
  | "ILLEGAL_PHASE"
  | "NOT_YET"
  | "STALE"
  | "PAUSED"
  | "INVALID"
  | "LIMIT_REACHED"
  | "LOCKED"
  | "INSUFFICIENT_FUNDS"
  | "UNEVEN_BUILD"
  | "NO_STOCK"
  | "ASSET_LOCKED"
  | "OUTBID"
  | "AUCTION_CLOSED"
  | "INVALID_TRADE";

export interface RuleError {
  code: RuleErrorCode;
  msg: string;
}

export type DecideResult = { ok: true; events: GameEvent[]; secret: ServerSecret } | { ok: false; error: RuleError };

/** One armed-able deadline. token = "<kind>:<ref>:<at>", so a shifted deadline gets a new token. */
export type DeadlineKind = "turn" | "auction" | "debt" | "mortgageTransfer" | "trade" | "removal" | "hostMigrate" | "endVote";
export interface Deadline {
  kind: DeadlineKind;
  ref: string;
  at: number;
  timerToken: string;
}
