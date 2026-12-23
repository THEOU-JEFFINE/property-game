import { Client, type Room } from "@colyseus/sdk";
import { Msg, type Ack, type Batch, type Hello, type SyncReply } from "@game/protocol";

/** A test player: an SDK connection plus everything it has received, in order. */
export interface TestPlayer {
  name: string;
  room: Room;
  hello: Promise<Hello>;
  batches: Batch[];
  acks: Ack[];
  syncReplies: SyncReply[];
  /** Resolves when this player has seen a batch with seq >= n. */
  waitForSeq(n: number, timeoutMs?: number): Promise<void>;
  waitForAck(cmdId: string, timeoutMs?: number): Promise<Ack>;
}

export async function waitFor(cond: () => boolean, timeoutMs = 5000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export function wrapRoom(name: string, room: Room): TestPlayer {
  const batches: Batch[] = [];
  const acks: Ack[] = [];
  const syncReplies: SyncReply[] = [];
  let resolveHello!: (h: Hello) => void;
  const hello = new Promise<Hello>((r) => (resolveHello = r));
  room.onMessage(Msg.Hello, (h: Hello) => resolveHello(h));
  // Only keep the next expected seq; duplicates from a sync overlap are ignored.
  const keep = (b: Batch) => {
    if (b.seq === (batches.at(-1)?.seq ?? 0) + 1) batches.push(b);
  };
  room.onMessage(Msg.Batch, keep);
  room.onMessage(Msg.SyncReply, (r: SyncReply) => {
    syncReplies.push(r);
    r.batches.forEach(keep);
  });
  room.onMessage(Msg.Ack, (a: Ack) => acks.push(a));
  return {
    name,
    room,
    hello,
    batches,
    acks,
    syncReplies,
    waitForSeq: (n, t = 5000) => waitFor(() => (batches.at(-1)?.seq ?? 0) >= n, t, `${name} seq>=${n}`),
    async waitForAck(cmdId, t = 5000) {
      await waitFor(() => acks.some((a) => a.cmdId === cmdId), t, `${name} ack ${cmdId}`);
      return acks.find((a) => a.cmdId === cmdId)!;
    },
  };
}

export async function joinPlayers(endpoint: string, code: string, n: number): Promise<TestPlayer[]> {
  return Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const client = new Client(endpoint);
      const room = await client.joinById(code, { nickname: `p${i + 1}` });
      return wrapRoom(`p${i + 1}`, room);
    }),
  );
}

export async function createRoom(httpBase: string): Promise<string> {
  const res = await fetch(`${httpBase}/rooms`, { method: "POST" });
  if (res.status !== 201) throw new Error(`create room failed: ${res.status}`);
  return ((await res.json()) as { code: string }).code;
}
