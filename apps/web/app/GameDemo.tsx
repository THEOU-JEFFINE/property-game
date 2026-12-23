"use client";

// Stage 1 debug page for the toy engine: create or join a room, roll, end the turn, and
// watch the sync layer (status, seq, state hash). Not the real game UI.
import { legalActions, projectFor, stateHash, type Command } from "@game/engine";
import {
  ColyseusTransport,
  NoRoomError,
  OutboxFullError,
  RestClient,
  RestError,
  buildRecoveryLink,
  defaultStorage,
  type ConnectOptions,
  type TransportSnapshot,
} from "@game/sync-client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:2567";
const RT = process.env.NEXT_PUBLIC_RT_URL ?? "ws://localhost:2567";

function describe(e: unknown): string {
  if (e instanceof NoRoomError) return "No room with that code.";
  if (e instanceof RestError && e.code === "GAME_STARTED") return "That game has already started.";
  if (e instanceof RestError && e.code === "ROOM_FULL") return "That room is full.";
  if (e instanceof RestError && e.status === 401) return "This seat link is no longer valid.";
  return e instanceof Error ? e.message : String(e);
}

/** Puts the room in the URL so a reload reconnects to the same seat. */
function rememberRoom(code: string) {
  window.history.replaceState(null, "", `/?room=${code}`);
}

export function GameDemo() {
  const [transport, setTransport] = useState<ColyseusTransport | null>(null);
  const [nickname, setNickname] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open(o: Omit<ConnectOptions, "api" | "rt">) {
    setError(null);
    setBusy(true);
    try {
      const t = await ColyseusTransport.connect({ api: API, rt: RT, strictHash: process.env.NODE_ENV !== "production", ...o });
      rememberRoom(t.code);
      setTransport(t);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  // ?room=CODE: reconnect with the seat token stored for this code, or watch. Once per
  // page: StrictMode runs effects twice in dev, and two transports on one seat fight.
  const autoOpened = useRef(false);
  useEffect(() => {
    if (autoOpened.current) return;
    autoOpened.current = true;
    const room = new URLSearchParams(window.location.search).get("room");
    if (room) void open({ code: room.toUpperCase() });
  }, []);

  useEffect(() => () => void transport?.close(), [transport]);

  if (transport) return <Table t={transport} />;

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

/** Re-renders every 250 ms for countdowns. */
function useTick(ms = 250) {
  const [, set] = useState(0);
  useEffect(() => {
    const id = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
}

function Table({ t }: { t: ColyseusTransport }) {
  const subscribe = useCallback((cb: () => void) => t.subscribe(cb), [t]);
  const getSnapshot = useCallback(() => t.getSnapshot(), [t]);
  const snap: TransportSnapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [error, setError] = useState<string | null>(null);
  useTick();
  const { state, you, status, seq } = snap;
  if (!state || !you) return <p data-testid="status">{status}</p>;

  const seat = you.kind === "player" ? you.seat : null;
  const legal = seat === null ? [] : legalActions(state, seat);
  const can = (type: Command["type"]) => legal.find((c) => c.type === type);
  const send = (cmd: Command | undefined) => {
    if (!cmd) return;
    setError(null);
    try {
      void t.send(cmd).ack.then((a) => !a.ok && setError(`${cmd.type}: ${a.error.code}`)).catch(() => undefined);
    } catch (e) {
      setError(e instanceof OutboxFullError ? e.message : String(e));
    }
  };
  // Same for every viewer (hands removed); the per-viewer hash is shown below it.
  const publicHash = stateHash(projectFor(state, "spectator"));
  const counter = state.seats.reduce((n, s) => n + s.score, 0);
  const leftMs = state.timer ? Math.max(0, state.timer.dueAt - t.serverNow()) : null;
  const token = seat !== null ? defaultStorage().getSeatToken(t.gameId ?? "") : null;

  return (
    <section data-testid="game" data-state-hash={publicHash} data-seq={seq}>
      <p>
        Room <strong data-testid="room-code">{t.code}</strong> · <span data-testid="status">{status}</span> · seq <span data-testid="seq">{seq}</span>
      </p>
      <p data-testid="you">{seat === null ? "Watching" : `Seat ${seat}${you.kind === "player" && you.isHost ? " (host)" : ""}`}</p>
      {status === "superseded" && (
        <p role="alert">
          This seat is open in another tab or device.{" "}
          <button data-testid="play-here" onClick={() => void t.takeover().catch((e) => setError(String(e)))}>
            Play here
          </button>
        </p>
      )}
      <p>
        Phase <span data-testid="phase">{state.phase}</span>
        {state.phase === "playing" && (
          <>
            {" "}
            · round <span data-testid="round">{state.round}</span> · turn: seat <span data-testid="active-seat">{state.activeSeat}</span>
            {leftMs !== null && (
              <>
                {" "}
                · <span data-testid="timer">{Math.ceil(leftMs / 1000)}</span> s left
              </>
            )}
            {state.pause && <> · paused ({state.pause.reason})</>}
          </>
        )}
      </p>
      <p>
        Counter <strong data-testid="counter">{counter}</strong>
        {state.lastRoll && (
          <>
            {" "}
            · last roll <span data-testid="last-roll">{state.lastRoll.dice.join(" + ")}</span>
          </>
        )}
      </p>
      <ul data-testid="seats">
        {state.seats.map((s) => (
          <li key={s.seat} data-testid={`seat-${s.seat}`}>
            {s.seat}: {s.name} · score {s.score} · cards {s.handSize} · {s.connected ? "online" : "away"}
            {s.seat === state.activeSeat && state.phase === "playing" ? " ◀" : ""}
          </li>
        ))}
      </ul>
      {seat !== null && (
        <p>
          <button data-testid="start" disabled={!can("Start")} onClick={() => send(can("Start"))}>
            Start
          </button>{" "}
          <button data-testid="roll" disabled={!can("Roll")} onClick={() => send(can("Roll"))}>
            Roll
          </button>{" "}
          <button data-testid="end-turn" disabled={!can("EndTurn")} onClick={() => send(can("EndTurn"))}>
            End turn
          </button>{" "}
          <button data-testid="draw" disabled={!can("Draw")} onClick={() => send(can("Draw"))}>
            Draw
          </button>
          {state.hands[String(seat)]?.length ? <span data-testid="hand"> · my cards {state.hands[String(seat)]!.join(", ")}</span> : null}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <p style={{ fontSize: 12, color: "#666" }}>
        state hash <code>{publicHash}</code> · my view <code data-testid="viewer-hash">{t.localHash()}</code>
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
