"use client";

// Hot-seat mode: 2-12 names on one screen through LocalTransport (the engine runs in this
// tab; content is injected). The table is saved to localStorage after every change, so a
// reload offers to carry on.
import { contentPort } from "@game/content";
import { LocalTransport, isLocalSave, type GameTransport, type LocalSave } from "@game/sync-client";
import { useEffect, useMemo, useState } from "react";
import { GamePanels, PlayerControls, publicHash, useEventLog, useSnapshot, useTick } from "./GameView";

const SAVE_KEY = "hotseat:save";

function loadSave(): LocalSave | null {
  try {
    const x: unknown = JSON.parse(localStorage.getItem(SAVE_KEY) ?? "null");
    return isLocalSave(x) ? x : null;
  } catch {
    return null;
  }
}

export function HotSeat() {
  const [names, setNames] = useState("Ana, Ben, Cai");
  const [seed, setSeed] = useState("");
  const [local, setLocal] = useState<LocalTransport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<LocalSave | null>(null);

  useEffect(() => setSaved(loadSave()), []);
  useEffect(() => () => local?.close(), [local]);
  useEffect(() => {
    if (!local) return;
    // Save after every accepted change (the spectator view sees each one).
    const spec = local.spectator();
    const write = () => {
      try {
        localStorage.setItem(SAVE_KEY, JSON.stringify(local.save()));
      } catch {
        // Storage full or blocked: the game goes on unsaved.
      }
    };
    write();
    const off = spec.onState(write);
    return () => {
      off();
      void spec.close();
    };
  }, [local]);

  if (local)
    return (
      <HotSeatTable
        local={local}
        onQuit={() => {
          localStorage.removeItem(SAVE_KEY);
          setSaved(null);
          setLocal(null);
        }}
      />
    );

  const list = names
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  return (
    <section>
      <p>
        <label>
          Names (2-12, comma separated) <input value={names} onChange={(e) => setNames(e.target.value)} size={50} data-testid="hotseat-names" />
        </label>
      </p>
      <p>
        <label>
          Seed (optional) <input value={seed} onChange={(e) => setSeed(e.target.value)} size={10} data-testid="hotseat-seed" />
        </label>
      </p>
      <button
        data-testid="hotseat-start"
        disabled={list.length < 2 || list.length > 12}
        onClick={() => {
          setError(null);
          try {
            const n = Number(seed);
            setLocal(LocalTransport.create({ content: contentPort, names: list, ...(seed && Number.isInteger(n) ? { seed: n } : {}) }));
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          }
        }}
      >
        Open hot-seat table
      </button>
      {saved && (
        <p>
          <button
            data-testid="hotseat-resume"
            onClick={() => {
              setError(null);
              try {
                setLocal(LocalTransport.restore({ content: contentPort }, saved));
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
              }
            }}
          >
            Resume saved table ({saved.state.players.filter((p) => p.status !== "left").map((p) => p.name).join(", ")}, seq {saved.seq})
          </button>
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function HotSeatTable({ local, onQuit }: { local: LocalTransport; onQuit: () => void }) {
  // One transport per seat plus a spectator for the shared panels, made once.
  const spec = useMemo(() => local.spectator(), [local]);
  const [seats, setSeats] = useState<Array<{ id: string; t: GameTransport }>>(() => local.players.map((id) => ({ id, t: local.seat(id) })));
  const { state, seq } = useSnapshot(spec);
  const log = useEventLog(spec);
  useTick();
  if (!state) return null;
  const now = local.serverNow();

  return (
    <section data-testid="game" data-state-hash={publicHash(state)} data-seq={seq}>
      <p>
        Hot-seat · seed {local.seed} · seq <span data-testid="seq">{seq}</span> · <span data-testid="status">live</span>{" "}
        <button
          onClick={() => {
            local.close();
            onQuit();
          }}
        >
          Quit
        </button>{" "}
        {state.phase.t === "lobby" && state.players.length < 12 && (
          <button
            onClick={() => {
              const id = local.addPlayer(`Player ${state.players.length + 1}`);
              setSeats((old) => [...old, { id, t: local.seat(id) }]);
            }}
          >
            Add player
          </button>
        )}
      </p>
      {seats
        .filter((s) => state.players.some((p) => p.id === s.id))
        .map((s) => (
          <SeatControls key={s.id} t={s.t} playerId={s.id} now={now} local={local} />
        ))}
      <GamePanels state={state} now={now} log={log} />
    </section>
  );
}

function SeatControls({ t, playerId, now, local }: { t: GameTransport; playerId: string; now: number; local: LocalTransport }) {
  const { state } = useSnapshot(t);
  if (!state) return null;
  const me = state.players.find((p) => p.id === playerId);
  return (
    <div>
      <PlayerControls t={t} state={state} playerId={playerId} now={now} />
      {me && state.phase.t !== "lobby" && (
        <button style={{ fontSize: 11 }} onClick={() => local.setConnected(playerId, !me.conn.connected)}>
          {me.conn.connected ? "Leave seat (disconnect)" : "Sit back (reconnect)"}
        </button>
      )}
    </div>
  );
}
