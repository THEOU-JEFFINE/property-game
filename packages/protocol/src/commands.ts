import type { Command as EngineCommand, RuleErrorCode } from "@game/engine";
import { z } from "zod";

const Seat = z.number().int().min(0).max(11);
const StepId = z.number().int().min(0);
const TradeId = z.string().regex(/^T[0-9]{1,9}$/);
const Amount = z.number().int().min(0).max(1000);

/** Player commands on the wire. Must match @game/engine's Command exactly (checked below). */
export const Command = z.discriminatedUnion("type", [
  z.object({ type: z.literal("Start") }),
  z.object({ type: z.literal("Roll"), stepId: StepId }),
  z.object({ type: z.literal("EndTurn"), stepId: StepId }),
  z.object({ type: z.literal("Draw") }),
  z.object({ type: z.literal("ProposeTrade"), to: Seat, offer: Amount, ask: Amount }),
  z.object({ type: z.literal("AcceptTrade"), tradeId: TradeId, revision: z.number().int().min(1) }),
  z.object({ type: z.literal("RejectTrade"), tradeId: TradeId }),
  z.object({ type: z.literal("WithdrawTrade"), tradeId: TradeId }),
  z.object({ type: z.literal("Pause") }),
  z.object({ type: z.literal("Resume") }),
]);
export type Command = z.infer<typeof Command>;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const commandsMatch: Equal<Command, EngineCommand> = true;
void commandsMatch;

/** Every error code an ack can carry. Engine rule errors plus edge errors. */
export const ErrorCode = z.enum([
  // engine (stored in rejected_cmds, except PAUSED)
  "NOT_SEATED",
  "NOT_HOST",
  "NOT_YOUR_TURN",
  "ILLEGAL_PHASE",
  "STALE",
  "PAUSED",
  "LIMIT_REACHED",
  "INVALID_TRADE",
  "INSUFFICIENT_FUNDS",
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
 * INTERNAL), or drops it (BAD_CMD: re-sending cannot help).
 */
export const TRANSIENT_ERRORS: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["PAUSED", "RETRY_LATER", "RATE_LIMITED", "INTERNAL", "BAD_CMD"]);
/** Of the transient errors, these keep the command in the outbox for a later re-send. */
export const RETRYABLE_ERRORS: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["PAUSED", "RETRY_LATER", "RATE_LIMITED", "INTERNAL"]);

export const WireError = z.object({ code: ErrorCode, msg: z.string().max(200) });
export type WireError = z.infer<typeof WireError>;
