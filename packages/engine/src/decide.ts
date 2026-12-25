// decide: dispatch and finalize. Core: implemented, not owned by a group.
// Groups implement the handlers; this file only routes and runs the shared post-steps.
import { activeConnected, findPlayer, inGame } from "./board";
import { ALLOWED_WHILE_BANKRUPT, ALLOWED_WHILE_PAUSED } from "./constants";
import { nextDeadlines } from "./deadlines";
import { refreshUncovered, type PlayerHandler } from "./flow";
import { RuleFailure, Tx, reject, type DecideCtx } from "./tx";
import type { Command, CommandType, Deadline, DecideInput, DecideResult, GameState, ServerSecret, SystemCommand } from "./types";

import { decideChooseShuttle, decideRoll } from "./turn/roll";
import { afterLanding, autoTurnAction, decideEndTurn } from "./turn/turn";
import { decidePayCellFine, decideUseReleasePass } from "./turn/cell";
import { decideBuy, decideDecline } from "./economy/property";
import { closeAuction, decidePassAuction, decidePlaceBid } from "./economy/auction";
import { decideBuild, decideSellBuilding } from "./economy/building";
import { decideMortgage, decideUnmortgage } from "./economy/mortgage";
import { decideDeclareBankruptcy, debtTimeout, settleDebts } from "./deals/debt";
import {
  decideAcceptTrade,
  decideCounterTrade,
  decideProposeTrade,
  decideRejectTrade,
  decideWithdrawTrade,
  expireTrade,
  voidInvalidTrades,
} from "./deals/trade";
import { decideResolveMortgageTransfer, mortgageTransferTimeout } from "./deals/mortgageTransfer";
import { checkGameEnd, decideVoteEndGame, endVoteTimeout, recheckEndVote } from "./deals/endgame";
import {
  addPlayer,
  decideHostLock,
  decideHostReissueSeat,
  decideHostSetRules,
  decideHostStart,
  decideSetProfile,
  decideSetReady,
} from "./table/lobby";
import { decideHostKick, decideHostPause, decideHostResume, decideHostTransfer, hostMigrateTimeout } from "./table/host";
import { playerConnection, removalTimeout } from "./table/connection";
import { onPlayerActed } from "./table/afk";

export type { DecideCtx } from "./tx";

/** Every player command has exactly one handler (compile error if one is missing). */
const playerHandlers: { [K in CommandType]: PlayerHandler<K> } = {
  Roll: decideRoll,
  ChooseShuttle: decideChooseShuttle,
  PayCellFine: decidePayCellFine,
  UseReleasePass: decideUseReleasePass,
  Buy: decideBuy,
  Decline: decideDecline,
  EndTurn: decideEndTurn,
  PlaceBid: decidePlaceBid,
  PassAuction: decidePassAuction,
  Build: decideBuild,
  SellBuilding: decideSellBuilding,
  Mortgage: decideMortgage,
  Unmortgage: decideUnmortgage,
  ResolveMortgageTransfer: decideResolveMortgageTransfer,
  ProposeTrade: decideProposeTrade,
  CounterTrade: decideCounterTrade,
  AcceptTrade: decideAcceptTrade,
  RejectTrade: decideRejectTrade,
  WithdrawTrade: decideWithdrawTrade,
  DeclareBankruptcy: decideDeclareBankruptcy,
  VoteEndGame: decideVoteEndGame,
  SetProfile: decideSetProfile,
  SetReady: decideSetReady,
  HostSetRules: decideHostSetRules,
  HostKick: decideHostKick,
  HostTransfer: decideHostTransfer,
  HostLock: decideHostLock,
  HostStart: decideHostStart,
  HostPause: decideHostPause,
  HostResume: decideHostResume,
  HostReissueSeat: decideHostReissueSeat,
};

export { ALLOWED_WHILE_PAUSED } from "./constants";
const isHostCommand = (t: CommandType): boolean => t.startsWith("Host");
/** Commands whose only events are hidden from non-parties when rules.privateTrades is on. */
const HIDDEN_TRADE_COMMANDS: ReadonlySet<CommandType> = new Set(["ProposeTrade", "CounterTrade", "RejectTrade", "WithdrawTrade"]);

/**
 * Pure apart from ctx.rng. Never mutates its inputs; returns the same secret object when it
 * did not change. An ok player command always has >= 1 event; a system command may have 0.
 */
export function decide(state: GameState, secret: ServerSecret, input: DecideInput, ctx: DecideCtx): DecideResult {
  const tx = new Tx(state, secret, ctx);
  try {
    // PlayerId is a plain string, so TS cannot narrow on actor; "system" is never a player id (addPlayer refuses it).
    if (input.actor === "system") runSystem(tx, input.cmd as SystemCommand);
    else {
      const cmd = input.cmd as Command;
      runPlayer(tx, input.actor, cmd);
      if (tx.events.length === 0) throw new Error(`player command ${cmd.type} produced no events`);
    }
  } catch (err) {
    if (err instanceof RuleFailure) return { ok: false, error: { code: err.code, msg: err.message } };
    throw err;
  }
  return { ok: true, events: tx.events, secret: tx.secret };
}

function runPlayer(tx: Tx, actorId: string, cmd: Command): void {
  const s = tx.state;
  const actor = findPlayer(s, actorId);
  if (!actor || actor.status === "left") reject("NOT_SEATED", "not a player in this game");
  if (s.phase.t === "gameOver") reject("ILLEGAL_PHASE", "the game is over");
  if (isHostCommand(cmd.type) && actor.seat !== s.hostSeat) reject("NOT_HOST", "host only");
  if (s.pause && !ALLOWED_WHILE_PAUSED.has(cmd.type)) reject("PAUSED", "game is paused");
  if (actor.status === "bankrupt" && !ALLOWED_WHILE_BANKRUPT.has(cmd.type)) reject("ILLEGAL_PHASE", "you are out of the game");
  (playerHandlers[cmd.type] as PlayerHandler<CommandType>)(tx, actor, cmd);
  // With privateTrades, a public AfkReset would name who sent a hidden trade command.
  if (!(s.rules.privateTrades && HIDDEN_TRADE_COMMANDS.has(cmd.type))) onPlayerActed(tx, actor.id);
  finalize(tx);
}

function runSystem(tx: Tx, cmd: SystemCommand): void {
  const s = tx.state;
  switch (cmd.type) {
    case "AddPlayer":
      addPlayer(tx, cmd);
      return;
    case "PlayerConnection":
      noReject(() => playerConnection(tx, cmd), "PlayerConnection");
      break;
    case "Timeout": {
      const d = nextDeadlines(s).find((x) => x.timerToken === cmd.timerToken);
      // Stale token, paused, or not due yet (a bid or rebase moved it): nothing.
      if (!d || tx.now < d.at) return;
      // A due deadline must always make progress, so its handler may never reject: a
      // RuleFailure here is a bug and throws (the runtime backs off and alerts).
      noReject(() => runTimeout(tx, d.kind, d.ref), `Timeout ${d.kind}`);
      break;
    }
    case "RebaseTimers":
      // While paused only hostMigrate runs; TimersRebased also moves pause.since, so the
      // later GameResumed leaves the downtime out and the total shift stays the same.
      if (!Number.isInteger(cmd.deltaMs) || cmd.deltaMs <= 0 || nextDeadlines(s).length === 0) return;
      tx.emit({ e: "TimersRebased", deltaMs: cmd.deltaMs });
      return;
    case "SuspendNoHumans":
    case "ResumeFromSuspend":
      // The engine pauses and resumes on presence by itself (syncPresencePause); these
      // runtime commands only make sure, and are no-ops when the state already agrees.
      syncPresencePause(tx);
      return;
  }
  if (tx.events.length > 0) finalize(tx);
}

function noReject(f: () => void, what: string): void {
  try {
    f();
  } catch (err) {
    if (err instanceof RuleFailure) throw new Error(`${what} rejected (${err.code}: ${err.message}); timeout paths must not reject`, { cause: err });
    throw err;
  }
}

function runTimeout(tx: Tx, kind: Deadline["kind"], ref: string): void {
  switch (kind) {
    case "turn":
      return autoTurnAction(tx);
    case "auction":
      return closeAuction(tx, ref);
    case "debt":
      return debtTimeout(tx, ref);
    case "mortgageTransfer":
      return mortgageTransferTimeout(tx, ref);
    case "trade":
      return expireTrade(tx, ref);
    case "removal":
      return removalTimeout(tx, ref);
    case "hostMigrate":
      return hostMigrateTimeout(tx);
    case "endVote":
      return endVoteTimeout(tx);
  }
}

/**
 * No active player connected in game: pause (reason noHumans) at once, so no reconnect
 * timer, debt or turn clock runs while everyone is away. A host pause becomes a noHumans
 * pause (same since). An active player back during a noHumans pause: resume. Idempotent.
 */
function syncPresencePause(tx: Tx): void {
  const s = tx.state;
  if (!inGame(s)) return;
  const someone = activeConnected(s).length > 0;
  if (!someone && s.pause?.reason !== "noHumans") tx.emit({ e: "GamePaused", reason: "noHumans", at: s.pause?.since ?? tx.now });
  else if (someone && s.pause?.reason === "noHumans") tx.emit({ e: "GameResumed", deltaMs: Math.max(0, tx.now - s.pause.since) });
}

/**
 * Shared post-steps after every accepted change, repeated until nothing new happens:
 * auto-pay debts, void trades that can no longer execute, continue a landing once the
 * stack is empty, last-player-standing check, end-vote recount. Then the presence pause
 * and giving an uncovered deadline its time.
 */
export function finalize(tx: Tx): void {
  for (let i = 0; i < 64; i++) {
    if (tx.state.phase.t === "gameOver" || tx.state.phase.t === "lobby") break;
    const n = tx.events.length;
    settleDebts(tx);
    voidInvalidTrades(tx);
    if (tx.state.pending.length === 0 && tx.state.phase.t === "resolvingLanding") afterLanding(tx);
    checkGameEnd(tx);
    recheckEndVote(tx);
    if (tx.events.length === n) break;
    if (i === 63) throw new Error("finalize did not settle");
  }
  syncPresencePause(tx);
  refreshUncovered(tx);
}
