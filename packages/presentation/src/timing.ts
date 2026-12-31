// The timing table (plan §4, §9.3; stage3-design §4.3): animation ms per event. It feeds the
// sim's time model now and the server's pacing floor in Stage 4. Until then its numbers equal
// the engine's defaultAnimBudgetMs, pinned by a test.
import { fnv1a64, canonicalJson, type EventName, type GameEvent } from "@game/engine";
import raw from "./timing.json" with { type: "json" };

export interface EventTiming {
  /** Flat cost. */
  ms?: number;
  /** DiceRolled with purpose "rent" (utility reroll). */
  rentMs?: number;
  /** TokenMoved walk: per space on the path, capped at maxMs. */
  perStepMs?: number;
  maxMs?: number;
  /** TokenMoved jump. */
  jumpMs?: number;
}

export interface TimingTable {
  version: number;
  /** The whole batch never takes longer than this. */
  capMs: number;
  /** Events not listed cost 0. */
  events: Partial<Record<EventName, EventTiming>>;
}

const KEYS = new Set(["ms", "rentMs", "perStepMs", "maxMs", "jumpMs"]);

/** Hand check of the JSON: whole non-negative ms only. Throws on a bad table. */
export function checkTimingTable(t: unknown): TimingTable {
  const bad = (msg: string): never => {
    throw new Error(`timing table: ${msg}`);
  };
  const ms = (v: unknown, where: string): void => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) bad(`${where} must be whole ms`);
  };
  if (typeof t !== "object" || t === null) return bad("not an object");
  const o = t as Record<string, unknown>;
  ms(o.version, "version");
  ms(o.capMs, "capMs");
  if (typeof o.events !== "object" || o.events === null) return bad("events missing");
  for (const [name, e] of Object.entries(o.events)) {
    if (typeof e !== "object" || e === null) bad(`${name} is not an object`);
    for (const [k, v] of Object.entries(e as object)) {
      if (!KEYS.has(k)) bad(`${name}.${k} is not a known field`);
      ms(v, `${name}.${k}`);
    }
  }
  return t as TimingTable;
}

export const TIMING_TABLE: TimingTable = checkTimingTable(raw);

function cost(ev: GameEvent, t: TimingTable): number {
  const e = t.events[ev.e];
  if (!e) return 0;
  if (ev.e === "DiceRolled") return (ev.purpose === "rent" ? e.rentMs : e.ms) ?? e.ms ?? 0;
  if (ev.e === "TokenMoved") {
    if (ev.mode === "jump") return e.jumpMs ?? 0;
    const walk = (e.perStepMs ?? 0) * ev.path.length;
    return e.maxMs === undefined ? walk : Math.min(e.maxMs, walk);
  }
  return e.ms ?? 0;
}

/** Animation time a batch of events needs, integer ms, capped at capMs. */
export function animBudgetMs(events: readonly GameEvent[], table: TimingTable = TIMING_TABLE): number {
  const total = events.reduce((n, ev) => n + cost(ev, table), 0);
  return Math.min(table.capMs, Math.floor(total));
}

/** Short stable hash of a table, for reports and baselines. */
export const timingTableHash = (table: TimingTable = TIMING_TABLE): string => fnv1a64(canonicalJson(table));
