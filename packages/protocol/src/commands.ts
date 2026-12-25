import type {
  Command as EngineCommand,
  RuleErrorCode,
  SystemCommand as EngineSystemCommand,
  TradeOffer as EngineTradeOffer,
} from "@game/engine";
import { z } from "zod";
import { CardId, Money, SpaceIdx } from "./board";
import { PresetName, RulesOverrides } from "./rules";
import { type Equal, type Mutual } from "./tie";

/** Server-made player ids (UUIDs) and test ids. Never "system". */
export const PlayerId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .refine((s) => s !== "system", "reserved");
export const Seat = z.number().int().min(0).max(11);
const StepId = z.number().int().min(0);
export const TradeId = z.string().regex(/^T[0-9]{1,9}$/);
export const AuctionId = z.string().regex(/^A[0-9]{1,9}$/);
export const DebtId = z.string().regex(/^D[0-9]{1,9}$/);
const Revision = z.number().int().min(1);
const Size = z.enum(["small", "large"]);
/** "#rrggbb" lower case. */
export const Color = z.string().regex(/^#[0-9a-f]{6}$/);
export const TokenStyle = z.string().regex(/^[a-z0-9-]{1,24}$/);
export const Initials = z.string().regex(/^[A-Z0-9]{1,3}$/);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
/** Same rule as the REST Nickname. */
export const PlayerName = z
  .string()
  .trim()
  .min(1)
  .max(24)
  .refine((s) => !CONTROL.test(s), { message: "no control characters" });

export const TradeOffer = z.object({
  cash: Money,
  properties: z.array(SpaceIdx).max(30),
  releasePasses: z.array(CardId).max(4),
});
export type TradeOffer = z.infer<typeof TradeOffer>;
const offerTie: Equal<TradeOffer, EngineTradeOffer> = true;
void offerTie;

/** Player commands on the wire. Must match @game/engine's Command (checked below). */
export const Command = z.discriminatedUnion("type", [
  z.object({ type: z.literal("Roll"), stepId: StepId }),
  z.object({ type: z.literal("ChooseShuttle"), stepId: StepId, steps: z.number().int().min(1).max(12) }),
  z.object({ type: z.literal("PayCellFine"), stepId: StepId }),
  z.object({ type: z.literal("UseReleasePass"), stepId: StepId }),
  z.object({ type: z.literal("Buy"), stepId: StepId }),
  z.object({ type: z.literal("Decline"), stepId: StepId }),
  z.object({ type: z.literal("EndTurn"), stepId: StepId }),
  z.object({ type: z.literal("PlaceBid"), auctionId: AuctionId, amount: Money }),
  z.object({ type: z.literal("PassAuction"), auctionId: AuctionId }),
  z.object({ type: z.literal("Build"), idx: SpaceIdx, size: Size }),
  z.object({ type: z.literal("SellBuilding"), idx: SpaceIdx, size: Size }),
  z.object({ type: z.literal("Mortgage"), idx: SpaceIdx }),
  z.object({ type: z.literal("Unmortgage"), idx: SpaceIdx }),
  z.object({
    type: z.literal("ResolveMortgageTransfer"),
    choices: z.array(z.object({ idx: SpaceIdx, payOffNow: z.boolean() })).max(30),
  }),
  z.object({ type: z.literal("ProposeTrade"), to: PlayerId, give: TradeOffer, get: TradeOffer }),
  z.object({ type: z.literal("CounterTrade"), tradeId: TradeId, revision: Revision, give: TradeOffer, get: TradeOffer }),
  z.object({ type: z.literal("AcceptTrade"), tradeId: TradeId, revision: Revision }),
  z.object({ type: z.literal("RejectTrade"), tradeId: TradeId }),
  z.object({ type: z.literal("WithdrawTrade"), tradeId: TradeId }),
  z.object({ type: z.literal("DeclareBankruptcy"), debtId: DebtId.optional() }),
  z.object({ type: z.literal("VoteEndGame"), yes: z.boolean() }),
  z.object({
    type: z.literal("SetProfile"),
    name: PlayerName.optional(),
    color: Color.optional(),
    tokenStyle: TokenStyle.optional(),
    initials: Initials.optional(),
  }),
  z.object({ type: z.literal("SetReady"), ready: z.boolean() }),
  z.object({ type: z.literal("HostSetRules"), preset: PresetName, overrides: RulesOverrides.optional() }),
  z.object({ type: z.literal("HostKick"), player: PlayerId }),
  z.object({ type: z.literal("HostTransfer"), to: PlayerId }),
  z.object({ type: z.literal("HostLock"), locked: z.boolean() }),
  z.object({ type: z.literal("HostStart") }),
  z.object({ type: z.literal("HostPause") }),
  z.object({ type: z.literal("HostResume") }),
  z.object({ type: z.literal("HostReissueSeat"), seat: Seat }),
]);
export type Command = z.infer<typeof Command>;

/** Runtime-only commands. Never accepted from a socket; this schema parses journal rows and tests. */
export const SystemCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("AddPlayer"), playerId: PlayerId, name: PlayerName }),
  z.object({ type: z.literal("Timeout"), timerToken: z.string().min(1).max(128) }),
  z.object({ type: z.literal("PlayerConnection"), player: PlayerId, connected: z.boolean() }),
  z.object({ type: z.literal("RebaseTimers"), deltaMs: z.number().int().min(1) }),
  z.object({ type: z.literal("SuspendNoHumans") }),
  z.object({ type: z.literal("ResumeFromSuspend") }),
]);
export type SystemCommand = z.infer<typeof SystemCommand>;

// Command has nested RulesOverrides whose zod shape is only mutually assignable, so the
// tie for Command is Mutual; SystemCommand is exact.
const commandsMatch: Mutual<Command, EngineCommand> = true;
const systemMatch: Equal<SystemCommand, EngineSystemCommand> = true;
void commandsMatch;
void systemMatch;

/** Every error code an ack can carry. Engine rule errors plus edge errors. */
export const ErrorCode = z.enum([
  // engine (stored in rejected_cmds, except PAUSED)
  "NOT_SEATED",
  "NOT_HOST",
  "NOT_YOUR_TURN",
  "ILLEGAL_PHASE",
  "NOT_YET",
  "STALE",
  "PAUSED",
  "INVALID",
  "LIMIT_REACHED",
  "LOCKED",
  "INSUFFICIENT_FUNDS",
  "UNEVEN_BUILD",
  "NO_STOCK",
  "ASSET_LOCKED",
  "OUTBID",
  "AUCTION_CLOSED",
  "INVALID_TRADE",
  // edge (never stored)
  "BAD_CMD",
  "RATE_LIMITED",
  "RETRY_LATER",
  "INTERNAL",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

type EngineCodesCovered = Exclude<RuleErrorCode, ErrorCode> extends never ? true : false;
const engineCodesCovered: EngineCodesCovered = true;
void engineCodesCovered;

/**
 * Transient errors: not written to rejected_cmds. The client keeps the command in its
 * outbox and re-sends it later with the same cmdId (RETRY_LATER, PAUSED, RATE_LIMITED,
 * INTERNAL), or drops it (BAD_CMD: re-sending cannot help; NOT_YET: too early, the same
 * cmdId may be sent again once it is time, so the answer must not be stored).
 */
export const TRANSIENT_ERRORS: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["PAUSED", "RETRY_LATER", "RATE_LIMITED", "INTERNAL", "BAD_CMD", "NOT_YET"]);
/** Of the transient errors, these keep the command in the outbox for a later re-send. */
export const RETRYABLE_ERRORS: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["PAUSED", "RETRY_LATER", "RATE_LIMITED", "INTERNAL"]);

export const WireError = z.object({ code: ErrorCode, msg: z.string().max(200) });
export type WireError = z.infer<typeof WireError>;
