// zod for every GameEvent and the nested state types they carry. Tied to the engine below.
import type {
  Auction as EngineAuction,
  Debt as EngineDebt,
  GameEvent as EngineGameEvent,
  Phase as EnginePhase,
  Trade as EngineTrade,
} from "@game/engine";
import { z } from "zod";
import { BoardDef, CardId, DeckKind, Money, SpaceIdx } from "./board";
import { AuctionId, Color, DebtId, Initials, PlayerId, PlayerName, Seat, TokenStyle, TradeId, TradeOffer } from "./commands";
import { HouseRules, RulesChoice } from "./rules";
import { type Equal, type Mutual } from "./tie";

const Ms = z.number().int();
const Account = z.union([PlayerId, z.literal("bank"), z.literal("jackpot")]);
const CommandTypeName = z.string().regex(/^[A-Za-z]{1,32}$/);

export const PlayerProfile = z.object({ id: PlayerId, seat: Seat, name: PlayerName, color: Color, tokenStyle: TokenStyle, initials: Initials });

export const BoostFace = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal("shuttle"), z.literal("bonus")]);
const Die = z.number().int().min(1).max(6);
export const Dice = z.object({ d1: Die, d2: Die, boost: BoostFace.optional() });

export const TradeStatus = z.enum(["open", "accepted", "rejected", "withdrawn", "expired", "void"]);
export const Trade = z.object({
  id: TradeId,
  revision: z.number().int().min(1),
  from: PlayerId,
  to: PlayerId,
  give: TradeOffer,
  get: TradeOffer,
  lastActor: PlayerId,
  status: TradeStatus,
  expiresAt: Ms,
});
export type Trade = z.infer<typeof Trade>;

export const Auction = z.object({
  id: AuctionId,
  lot: z.object({ kind: z.literal("property"), idx: SpaceIdx }),
  eligible: z.array(PlayerId),
  passed: z.array(PlayerId),
  high: z.object({ by: PlayerId, amount: Money }).nullable(),
  bids: z.array(z.object({ by: PlayerId, amount: Money })).max(1000),
  startedAt: Ms,
  endsAt: Ms,
  hardEndAt: Ms,
});
export type Auction = z.infer<typeof Auction>;

export const Debt = z.object({
  id: DebtId,
  debtor: PlayerId,
  creditors: z.array(z.object({ to: Account, amount: Money })).min(1).max(12),
  total: Money,
  reason: z.string().max(64),
  deadlineAt: Ms.nullable(),
  frozenRemainingMs: Ms.optional(),
  hardDeadlineAt: Ms,
});
export type Debt = z.infer<typeof Debt>;

export const GameOverReason = z.enum(["lastStanding", "rounds", "timed", "target", "vote"]);
export const Phase = z.discriminatedUnion("t", [
  z.object({ t: z.literal("lobby") }),
  z.object({ t: z.literal("awaitRoll"), player: PlayerId, opensAt: Ms }),
  z.object({ t: z.literal("cellDecision"), player: PlayerId, opensAt: Ms }),
  z.object({ t: z.literal("shuttleChoice"), player: PlayerId, options: z.array(z.number().int().min(1).max(12)).min(1).max(3) }),
  z.object({ t: z.literal("resolvingLanding"), player: PlayerId, idx: SpaceIdx }),
  z.object({ t: z.literal("buyDecision"), player: PlayerId, idx: SpaceIdx }),
  z.object({ t: z.literal("postRoll"), player: PlayerId }),
  z.object({ t: z.literal("gameOver"), winners: z.array(PlayerId), reason: GameOverReason }),
]);
export type Phase = z.infer<typeof Phase>;

export const EndVote = z.object({ yes: z.array(PlayerId), no: z.array(PlayerId), openedAt: Ms });
const BuildingReason = z.enum(["build", "sell", "shortageBreak", "liquidation", "bankruptcy"]);

const ev = <E extends string, S extends z.ZodRawShape>(e: E, shape: S) => z.object({ e: z.literal(e), ...shape });

export const GameEvent = z.discriminatedUnion("e", [
  // lobby
  ev("PlayerJoined", { player: PlayerProfile, at: Ms }),
  ev("PlayerLeftLobby", { player: PlayerId, reason: z.literal("kicked") }),
  ev("ProfileChanged", { player: PlayerProfile }),
  ev("ReadyChanged", { player: PlayerId, ready: z.boolean() }),
  ev("RulesChanged", { choice: RulesChoice, rules: HouseRules, rulesHash: z.string() }),
  ev("LobbyLocked", { locked: z.boolean() }),
  ev("HostChanged", { from: Seat, to: Seat, reason: z.enum(["transfer", "migrate", "removed", "bankrupt"]) }),
  ev("SeatTokenRotated", { seat: Seat }),
  // start and turns
  ev("GameStarted", {
    order: z.array(PlayerId).min(1).max(12),
    board: BoardDef,
    rules: HouseRules,
    rulesHash: z.string(),
    seedCommitment: z.string(),
    startedAt: Ms,
    endAt: Ms.nullable(),
  }),
  ev("DeckShuffled", { deck: DeckKind, count: z.number().int().min(0) }),
  ev("TurnStarted", { player: PlayerId, round: z.number().int().min(1), opensAt: Ms, budgetAt: Ms }),
  ev("PhaseChanged", { phase: Phase, stepId: z.number().int().min(0), deadlineAt: Ms.nullable() }),
  ev("TurnUpdated", { doubles: z.number().int().min(0), rollAgain: z.boolean(), bonusPending: z.boolean() }),
  ev("DiceRolled", { player: PlayerId, dice: Dice, isDouble: z.boolean(), throwSeed: z.number().int().min(0), purpose: z.enum(["move", "cell", "rent"]) }),
  ev("TokenMoved", { player: PlayerId, from: SpaceIdx, to: SpaceIdx, path: z.array(SpaceIdx), mode: z.enum(["walk", "jump"]) }),
  ev("SalaryPaid", { player: PlayerId, amount: Money }),
  ev("SentToCell", { player: PlayerId, reason: z.enum(["space", "card", "tripleDoubles"]) }),
  ev("CellAttempt", { player: PlayerId, attempts: z.number().int().min(0) }),
  ev("LeftCell", { player: PlayerId, via: z.enum(["fine", "pass", "doubles", "forced"]) }),
  // cards
  ev("CardDrawn", { player: PlayerId, deck: DeckKind, cardId: CardId, kept: z.boolean() }),
  ev("ReleasePassReturned", { player: PlayerId, cardId: CardId, reason: z.enum(["used", "bankrupt"]) }),
  ev("ReleasePassTransferred", { cardId: CardId, from: PlayerId, to: PlayerId }),
  // money and property
  ev("MoneyTransferred", { from: Account, to: Account, amount: Money, reason: z.string().max(64) }),
  ev("PropertyBought", { player: PlayerId, idx: SpaceIdx, price: Money }),
  ev("OwnershipTransferred", { idx: SpaceIdx, from: PlayerId.nullable(), to: PlayerId.nullable() }),
  ev("BuildingChanged", {
    idx: SpaceIdx,
    small: z.number().int().min(0).max(4),
    large: z.boolean(),
    bankSmall: z.number().int().min(0),
    bankLarge: z.number().int().min(0),
    reason: BuildingReason,
  }),
  ev("MortgageChanged", { idx: SpaceIdx, mortgaged: z.boolean(), amount: Money }),
  // auctions
  ev("AuctionStarted", { auction: Auction }),
  ev("BidPlaced", { auctionId: AuctionId, by: PlayerId, amount: Money, endsAt: Ms }),
  ev("AuctionPassed", { auctionId: AuctionId, by: PlayerId }),
  ev("AuctionUpdated", { auction: Auction }),
  ev("AuctionEnded", { auctionId: AuctionId, winner: PlayerId.nullable(), amount: Money }),
  ev("AuctionQueued", { lots: z.array(SpaceIdx) }),
  // trades
  ev("TradeUpdated", { trade: Trade }),
  ev("TradeActivity", { tradeId: TradeId, status: TradeStatus }),
  ev("TradeExecuted", { tradeId: TradeId, revision: z.number().int().min(1) }),
  // debts and mortgage transfers
  ev("DebtOpened", { debt: Debt }),
  ev("DebtUpdated", { debt: Debt }),
  ev("DebtSettled", { debtId: DebtId, outcome: z.enum(["paid", "bankrupt"]) }),
  ev("MortgageTransferOpened", { player: PlayerId, props: z.array(SpaceIdx).min(1), deadlineAt: Ms }),
  ev("MortgageTransferResolved", { player: PlayerId }),
  ev("DeadlineChanged", { ref: z.string().max(80), deadlineAt: Ms.nullable(), frozenRemainingMs: Ms.optional() }),
  // players
  ev("PlayerBankrupt", { player: PlayerId, to: z.union([PlayerId, z.literal("bank")]) }),
  ev("PlayerRemoved", { player: PlayerId, reason: z.enum(["reconnectTimeout", "kicked"]) }),
  ev("AutoAction", { player: PlayerId, action: CommandTypeName, afkStrikes: z.number().int().min(0), removeAt: Ms.nullable() }),
  ev("AfkReset", { player: PlayerId }),
  ev("ConnectionChanged", { player: PlayerId, connected: z.boolean(), at: Ms, removeAt: Ms.nullable() }),
  // table
  ev("GamePaused", { reason: z.enum(["host", "noHumans"]), at: Ms }),
  ev("GameResumed", { deltaMs: z.number().int().min(0) }),
  ev("TimersRebased", { deltaMs: z.number().int().min(1) }),
  ev("EndVoteChanged", { vote: EndVote.nullable() }),
  ev("GameEnded", { winners: z.array(PlayerId), reason: GameOverReason, netWorths: z.record(PlayerId, z.number().int()), seedReveal: z.string() }),
]);
export type GameEvent = z.infer<typeof GameEvent>;

const tradeTie: Equal<Trade, EngineTrade> = true;
const auctionTie: Equal<Auction, EngineAuction> = true;
const debtTie: Mutual<Debt, EngineDebt> = true;
const phaseTie: Equal<Phase, EnginePhase> = true;
// AutoAction.action is a plain string on the wire (a command type name), so the event tie is
// one-way: every engine event is a valid wire event; the wire may name any command type.
type WireAccepts = [EngineGameEvent] extends [GameEvent] ? true : false;
const eventsTie: WireAccepts = true;
void tradeTie;
void auctionTie;
void debtTie;
void phaseTie;
void eventsTie;
