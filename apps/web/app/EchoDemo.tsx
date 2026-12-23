"use client";

import type { Batch } from "@game/protocol";
import { ColyseusTransport, NoRoomError, OutboxFullError, type TransportStatus } from "@game/sync-client";
import { useEffect, useRef, useState } from "react";

const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:2567";
const RT = process.env.NEXT_PUBLIC_RT_URL ?? "ws://localhost:2567";

export function EchoDemo() {
  const [code, setCode] = useState("");
  const [nickname, setNickname] = useState("");
  const [status, setStatus] = useState<TransportStatus | "idle">("idle");
  const [log, setLog] = useState<Batch[]>([]);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const transport = useRef<ColyseusTransport | null>(null);

  useEffect(() => () => void transport.current?.close(), []);

  async function join(roomCode: string) {
    setError(null);
    try {
      const t = await ColyseusTransport.join({
        api: API,
        rt: RT,
        code: roomCode,
        nickname: nickname || "guest",
        onGiveUp: (unacked) => setError(`Lost connection. ${unacked.length} message(s) were not delivered.`),
      });
      transport.current = t;
      t.onStatus(setStatus);
      t.onBatch((b) => setLog((l) => [...l, b]));
      setCode(roomCode);
    } catch (e) {
      setError(e instanceof NoRoomError ? "No room with that code." : e instanceof Error ? e.message : String(e));
    }
  }

  async function create() {
    setError(null);
    const res = await fetch(`${API}/rooms`, { method: "POST" });
    if (!res.ok) return setError(`Could not create a room (${res.status})`);
    const { code: newCode } = (await res.json()) as { code: string };
    await join(newCode);
  }

  if (!transport.current) {
    return (
      <section>
        <label>
          Nickname <input value={nickname} onChange={(e) => setNickname(e.target.value)} data-testid="nickname" />
        </label>
        <p>
          <button onClick={create} data-testid="create">Create room</button>
        </p>
        <p>
          <input
            placeholder="ROOM CODE"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            data-testid="code-input"
          />{" "}
          <button onClick={() => join(code)} data-testid="join">Join</button>
        </p>
        {error && <p role="alert">{error}</p>}
      </section>
    );
  }

  return (
    <section>
      <p>
        Room <strong data-testid="room-code">{code}</strong> · <span data-testid="status">{status}</span>
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim()) return;
          try {
            transport.current?.send({ kind: "echo", text: text.trim() });
            setText("");
          } catch (err) {
            setError(err instanceof OutboxFullError ? err.message : String(err));
          }
        }}
      >
        <input value={text} onChange={(e) => setText(e.target.value)} maxLength={200} data-testid="message" />{" "}
        <button type="submit" data-testid="send">Send</button>
      </form>
      {error && <p role="alert">{error}</p>}
      <ol data-testid="log">
        {log.map((b) => (
          <li key={b.seq}>
            #{b.seq} {b.events[0]?.by}: {b.events[0]?.text}
          </li>
        ))}
      </ol>
    </section>
  );
}
