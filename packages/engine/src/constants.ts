import type { CommandType } from "./types";

/** Bumped when evolve or event shapes change. Stage 1 toy engine was 1. */
export const ENGINE_VERSION = 2;

export const MAX_PLAYERS = 12;
export const MIN_PLAYERS = 2;
/** ev carries a hash every this many seqs, and on every TurnStarted. */
export const HASH_EVERY = 25;
/** An uncovered deadline (interrupt or turn) gets at least this much time. */
export const RESUME_MIN_MS = 5_000;
/** Host disconnected this long: host moves to the lowest connected seat. */
export const HOST_MIGRATE_MS = 60_000;
/** An end vote that has not passed closes after this long. */
export const END_VOTE_MS = 60_000;
/** Open trades a player may have as proposer. */
export const MAX_OPEN_TRADES = 5;
/** Pacing floor cap (plan §6.6). */
export const ANIM_BUDGET_CAP_MS = 4_000;
export const LARGE_LEVEL = 5;
export const MAX_SMALL = 4;
/** Boost die faces, index = rng.int(6). */
export const BOOST_FACES = [1, 2, 3, "shuttle", "bonus", "bonus"] as const;
/** Default lobby colours and token shapes, assigned first free by seat. */
export const DEFAULT_COLORS = [
  "#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231", "#911eb4",
  "#42d4f4", "#f032e6", "#bfef45", "#fabed4", "#469990", "#9a6324",
] as const;
export const DEFAULT_TOKENS = [
  "circle", "square", "triangle", "diamond", "star", "hexagon",
  "cross", "heart", "moon", "bolt", "drop", "leaf",
] as const;

/**
 * Commands accepted while paused; everything else gets PAUSED (transient). HostPause is here
 * so a second pause gets a durable ILLEGAL_PHASE instead of a PAUSED the client retries.
 */
export const ALLOWED_WHILE_PAUSED: ReadonlySet<CommandType> = new Set<CommandType>(["HostResume", "HostPause", "HostTransfer", "HostReissueSeat"]);
/** The only commands a bankrupt player (who may still be host) can send. */
export const ALLOWED_WHILE_BANKRUPT: ReadonlySet<CommandType> = new Set<CommandType>(["HostTransfer", "HostReissueSeat"]);
/** End vote needs at least this many voters (active, connected) to pass. */
export const END_VOTE_MIN_VOTERS = 2;
