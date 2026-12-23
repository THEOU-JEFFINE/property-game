import { CmdMsg, ClientId } from "@game/protocol";

/** The part of BroadcastChannel we use. */
export interface ChannelLike {
  postMessage(msg: unknown): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}
export type ChannelFactory = (name: string) => ChannelLike;

/**
 * inst is random per transport object, so a tab can tell its own messages from a
 * duplicated tab's, which starts with a copy of sessionStorage and so the same clientId.
 */
export type HandoverMsg = { t: "claim"; clientId: string; inst: string } | { t: "yield"; clientId: string; inst: string; seq: number; outbox: CmdMsg[] };

export const handoverChannelName = (gameId: string, seat: number) => `pg:seat:${gameId}:${seat}`;

interface BcGlobals {
  document?: unknown;
  BroadcastChannel?: new (name: string) => ChannelLike;
}

/**
 * BroadcastChannel in a browser page, else null. Node 26 has BroadcastChannel too, but
 * bots in one process stand for separate browsers, so tests opt in by passing `bc`.
 */
export function defaultChannelFactory(): ChannelFactory | null {
  const g = globalThis as BcGlobals;
  const BC = g.BroadcastChannel;
  if (g.document === undefined || !BC) return null;
  return (name) => new BC(name);
}

export function parseHandover(data: unknown): HandoverMsg | null {
  if (typeof data !== "object" || data === null) return null;
  const m = data as Record<string, unknown>;
  if (!ClientId.safeParse(m.clientId).success || !ClientId.safeParse(m.inst).success) return null;
  const clientId = m.clientId as string;
  const inst = m.inst as string;
  if (m.t === "claim") return { t: "claim", clientId, inst };
  if (m.t === "yield" && typeof m.seq === "number" && Array.isArray(m.outbox)) {
    const outbox: CmdMsg[] = [];
    for (const c of m.outbox) {
      const p = CmdMsg.safeParse(c);
      if (p.success) outbox.push(p.data);
    }
    return { t: "yield", clientId, inst, seq: m.seq, outbox };
  }
  return null;
}
