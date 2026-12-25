"use client";

// Online mode: create, join or watch a room through ColyseusTransport (replaces the Stage 1
// GameDemo). ?room=CODE reconnects with the stored seat token, or watches.
import { ColyseusTransport, GameEndedError, NoRoomError, RestClient, RestError, buildRecoveryLink, defaultStorage, type ConnectOptions } from "@game/sync-client";
import type { GameResultRes } from "@game/protocol";
import { useEffect, useRef, useState } from "react";
import { GamePanels, PlayerControls, publicHash, useEventLog, useSnapshot, useTick } from "./GameView";

const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:2567";
const RT = process.env.NEXT_PUBLIC_RT_URL ?? "ws://localhost:2567";

function describe(e: unknown): string {
  if (e instanceof NoRoomError) return "No room with that code.";
  if (e instanceof RestError && e.code === "GAME_STARTED") return "That game has already started.";
  if (e instanceof RestError && e.code === "ROOM_FULL") return "That room is full.";
  if (e instanceof RestError && e.code === "ROOM_LOCKED") return "The host has locked that room.";
  if (e instanceof RestError && e.status === 401) return "This seat link is no longer valid.";
  return e instanceof Error ? e.message : String(e);
}

/** Puts the room in the URL so a reload reconnects to the same seat. */
function rememberRoom(code: string) {
  const url = new URL(window.location.href);
  url.search = `?room=${code}`;
  window.history.replaceState(null, "", url.pathname + url.search);
}

export function Online() {
  const [transport, setTransport] = useState<ColyseusTransport | null>(null);
  const [nickname, setNickname] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<GameResultRes | null>(null);

  async function open(o: Omit<ConnectOptions, "api" | "rt">) {
    setError(null);
    setBusy(true);
    try {
      const t = await ColyseusTransport.connect({ api: API, rt: RT, strictHash: process.env.NODE_ENV !== "production", ...o });
      rememberRoom(t.code);
      setTransport(t);
    } catch (e) {
      // A finished game is not live any more: show its outcome (read-only).
      if (e instanceof GameEndedError) {
        const r = await new RestClient(API).result(e.roomCode).catch(() => null);
        if (r) return setResult(r);
      }
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  // Once per page: StrictMode runs effects twice in dev, and two transports on one seat fight.
  const autoOpened = useRef(false);
  useEffect(() => {
    if (autoOpened.current) return;
    autoOpened.current = true;
    const room = new URLSearchParams(window.location.search).get("room");
    if (room) void open({ code: room.toUpperCase() });
  }, []);

  useEffect(() => () => void transport?.close(), [transport]);

  if (transport) return <OnlineTable t={transport} />;
  if (result) return <GameResult r={result} />;

  const rest = new RestClient(API);
  const name = nickname.trim() || "guest";
  const run = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <p>
        <label>
          Nickname <input value={nickname} maxLength={24} onChange={(e) => setNickname(e.target.value)} data-testid="nickname" />
        </label>
      </p>
      <p>
        <button
          disabled={busy}
          data-testid="create"
          onClick={run(async () => {
            const r = await rest.createRoom({ nickname: name });
            await open({ code: r.code, seatToken: r.seatToken, gameId: r.gameId });
          })}
        >
          Create room
        </button>
      </p>
      <p>
        <input placeholder="ROOM CODE" value={code} maxLength={6} onChange={(e) => setCode(e.target.value.toUpperCase())} data-testid="code-input" />{" "}
        <button
          disabled={busy || code.length !== 6}
          data-testid="join"
          onClick={run(async () => {
            const r = await rest.joinSeat(code, { nickname: name });
            await open({ code, seatToken: r.seatToken, gameId: r.gameId });
          })}
        >
          Join
        </button>{" "}
        <button disabled={busy || code.length !== 6} data-testid="watch" onClick={run(() => open({ code, spectate: true }))}>
          Watch
        </button>
      </p>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function GameResult({ r }: { r: GameResultRes }) {
  return (
    <section data-testid="game-result">
      <p>
        Room <strong>{r.code}</strong> has ended ({r.reason}) after {r.rounds} rounds, {Math.round(r.durationS / 60)} min.
      </p>
      <table>
        <tbody>
          {[...r.players]
            .sort((a, b) => b.netWorth - a.netWorth)
            .map((p) => (
              <tr key={p.playerId}>
                <td>{p.winner ? "winner" : ""}</td>
                <td>{p.name}</td>
                <td>{p.netWorth}</td>
              </tr>
            ))}
        </tbody>
      </table>
      <p style={{ fontSize: 12 }}>
        Seed reveal <code>{r.seedReveal}</code> · commitment <code>{r.seedCommitment}</code>
      </p>
    </section>
  );
}

function OnlineTable({ t }: { t: ColyseusTransport }) {
  const { state, you, status, seq } = useSnapshot(t);
  const log = useEventLog(t);
  const [error, setError] = useState<string | null>(null);
  useTick();
  if (!state || !you) return <p data-testid="status">{status}</p>;
  const now = t.serverNow();
  const token = you.kind === "player" ? defaultStorage().getSeatToken(t.gameId ?? "") : null;
  const youText = you.kind === "player" ? `Seat ${you.seat}${state.players.find((p) => p.id === you.playerId)?.seat === state.hostSeat ? " (host)" : ""}` : "Watching";

  return (
    <section data-testid="game" data-state-hash={publicHash(state)} data-seq={seq}>
      <p>
        Room <strong data-testid="room-code">{t.code}</strong> · <span data-testid="status">{status}</span> · seq <span data-testid="seq">{seq}</span>
      </p>
      <p data-testid="you">{youText}</p>
      {status === "superseded" && (
        <p role="alert">
          This seat is open in another tab or device.{" "}
          <button data-testid="play-here" onClick={() => void t.takeover().catch((e: unknown) => setError(String(e)))}>
            Play here
          </button>
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {you.kind === "player" && <PlayerControls t={t} state={state} playerId={you.playerId} now={now} />}
      <GamePanels state={state} now={now} log={log} />
      <p style={{ fontSize: 12, color: "#666" }}>
        state hash <code>{publicHash(state)}</code> · my view <code data-testid="viewer-hash">{t.localHash()}</code>
        {t.hashMismatches > 0 && <> · hash mismatches {t.hashMismatches}</>}
      </p>
      {token && (
        <p style={{ fontSize: 12 }}>
          Seat link (keep it private): <code data-testid="recovery-link">{buildRecoveryLink(window.location.origin, t.code, token)}</code>
        </p>
      )}
    </section>
  );
}
