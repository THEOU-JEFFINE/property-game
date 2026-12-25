"use client";

// Unstyled debug view of one game (docs/stage2-design.md §10.6): board, players, interrupts,
// trades, deadlines, every legal command as a button plus forms for the parameterised ones,
// and an event log. Used by the hot-seat and the online modes. Never runs decide.
import { PLACEHOLDER_THEME, PRESETS } from "@game/content";
import {
  legalActions,
  netWorth,
  nextDeadlines,
  projectFor,
  stateHash,
  type Command,
  type GameEvent,
  type GameState,
  type PlayerId,
  type RulesOverrides,
  type TradeOffer,
} from "@game/engine";
import type { AckMsg } from "@game/protocol";
import type { GameTransport, TransportSnapshot } from "@game/sync-client";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

/** Re-renders every 250 ms for countdowns. */
export function useTick(ms = 250) {
  const [, set] = useState(0);
  useEffect(() => {
    const id = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
}

export function useSnapshot(t: GameTransport): TransportSnapshot {
  const subscribe = useCallback((cb: () => void) => t.subscribe(cb), [t]);
  const getSnapshot = useCallback(() => t.getSnapshot(), [t]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Last 200 events, one line each, as this transport applied them. */
export function useEventLog(t: GameTransport): string[] {
  const [lines, setLines] = useState<string[]>([]);
  useEffect(
    () =>
      t.onState((_s, info) => {
        const add = info.events ? info.events.map((e) => `${info.seq} ${eventLine(e)}`) : [`${info.seq} (snapshot)`];
        setLines((old) => [...old, ...add].slice(-200));
      }),
    [t],
  );
  return lines;
}

function eventLine(e: GameEvent): string {
  const { e: name, ...rest } = e;
  const body = JSON.stringify(rest);
  return `${name} ${body.length > 160 ? `${body.slice(0, 157)}...` : body}`;
}

export const secs = (ms: number) => `${Math.max(0, Math.ceil(ms / 1000))}`;
export const publicHash = (s: GameState) => stateHash(projectFor(s, "spectator"));

function nameOf(s: GameState, id: PlayerId | null | undefined): string {
  if (!id) return "-";
  return s.players.find((p) => p.id === id)?.name ?? id.slice(0, 6);
}

function spaceName(s: GameState, idx: number): string {
  return (s.board && PLACEHOLDER_THEME.boards[s.board.id]?.spaces[idx]) ?? `Space ${idx}`;
}

// ---------- shared game panels ----------

export function GameHeader({ state, now }: { state: GameState; now: number }) {
  const ph = state.phase;
  const opens = ph.t === "awaitRoll" || ph.t === "cellDecision" ? ph.opensAt : null;
  return (
    <div>
      <p>
        Phase <span data-testid="phase">{ph.t}</span>
        {"player" in ph && <> · turn: <span data-testid="turn-player">{nameOf(state, ph.player)}</span></>}
        {state.phase.t !== "lobby" && <> · round <span data-testid="round">{state.turn.round}</span></>}
        {opens !== null && opens > now && <> · roll opens in {secs(opens - now)} s</>}
        {state.turn.deadlineAt !== null && state.phase.t !== "lobby" && (
          <>
            {" "}
            · <span data-testid="timer">{secs(state.turn.deadlineAt - now)}</span> s left
          </>
        )}
        {state.lastDice && (
          <>
            {" "}
            · dice <span data-testid="last-roll">{`${state.lastDice.d1} + ${state.lastDice.d2}${state.lastDice.boost !== undefined ? ` + ${state.lastDice.boost}` : ""}`}</span>
          </>
        )}
      </p>
      {ph.t === "gameOver" && (
        <p data-testid="game-over">
          Game over ({ph.reason}). Winners: {ph.winners.map((w) => nameOf(state, w)).join(", ") || "none"}
        </p>
      )}
      {state.pause && (
        <p role="status" data-testid="paused" style={{ background: "#eee", padding: 4 }}>
          PAUSED ({state.pause.reason}) for {secs(now - state.pause.since)} s
        </p>
      )}
      {state.endVote && (
        <p data-testid="end-vote">
          End vote: yes {state.endVote.yes.map((p) => nameOf(state, p)).join(", ") || "-"} · no {state.endVote.no.map((p) => nameOf(state, p)).join(", ") || "-"}
        </p>
      )}
      <p style={{ fontSize: 12 }}>
        Rules: {state.rulesChoice.preset} · board {state.rules.board} · cash {state.rules.startingCash} · roll {state.rules.timers.rollMs / 1000} s · bank stock {state.bank.small}/{state.bank.large}
        {state.rules.jackpot !== "off" && <> · jackpot {state.bank.jackpot}</>}
        {state.locked && " · locked"}
      </p>
    </div>
  );
}

export function BoardList({ state }: { state: GameState }) {
  if (!state.board) return <p>No board yet (lobby).</p>;
  return (
    <table data-testid="board" style={{ fontSize: 12, borderCollapse: "collapse" }}>
      <thead>
        <tr>
          <th>#</th>
          <th>space</th>
          <th>kind</th>
          <th>price</th>
          <th>owner</th>
          <th>build</th>
          <th>flags</th>
          <th>tokens</th>
        </tr>
      </thead>
      <tbody>
        {state.board.spaces.map((sp) => {
          const prop = state.properties[sp.idx];
          const owner = prop?.owner ? state.players.find((p) => p.id === prop.owner) : undefined;
          const here = state.players.filter((p) => p.position === sp.idx && p.status === "active");
          return (
            <tr key={sp.idx} data-testid={`space-${sp.idx}`}>
              <td>{sp.idx}</td>
              <td>{spaceName(state, sp.idx)}</td>
              <td>{sp.kind === "street" ? `street ${sp.group}` : sp.kind}</td>
              <td>{"price" in sp ? sp.price : sp.kind === "tax" ? `tax ${sp.amount}` : ""}</td>
              <td style={{ color: owner?.color }}>{owner ? owner.initials : ""}</td>
              <td>{prop ? (prop.large ? "L" : prop.small > 0 ? `${prop.small}s` : "") : ""}</td>
              <td>
                {prop?.mortgaged ? "mortgaged " : ""}
                {prop?.lockedBy ? `locked(${prop.lockedBy.kind})` : ""}
              </td>
              <td>
                {here.map((p) => (
                  <span key={p.id} style={{ color: p.color }}>
                    {p.initials}{" "}
                  </span>
                ))}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function PlayersTable({ state, now }: { state: GameState; now: number }) {
  return (
    <table data-testid="players" style={{ fontSize: 12, borderCollapse: "collapse" }}>
      <thead>
        <tr>
          <th>seat</th>
          <th>name</th>
          <th>cash</th>
          <th>pos</th>
          <th>status</th>
          <th>conn</th>
          <th>strikes</th>
          <th>removal</th>
          <th>cell</th>
          <th>passes</th>
          <th>owns</th>
          <th>worth</th>
        </tr>
      </thead>
      <tbody>
        {state.players.map((p) => {
          const owns = Object.entries(state.properties)
            .filter(([, pr]) => pr.owner === p.id)
            .map(([idx]) => idx);
          return (
            <tr key={p.id} data-testid={`seat-${p.seat}`}>
              <td>
                {p.seat}
                {p.seat === state.hostSeat ? " (host)" : ""}
                {state.phase.t !== "lobby" && state.turn.player === p.id ? " <" : ""}
              </td>
              <td style={{ color: p.color }}>
                {p.name} [{p.initials}]{state.phase.t === "lobby" ? (p.ready ? " ready" : " not ready") : ""}
              </td>
              <td data-testid={`cash-${p.seat}`}>{p.cash}</td>
              <td>{p.position}</td>
              <td>{p.status}</td>
              <td>{p.conn.connected ? "online" : "away"}</td>
              <td>{p.conn.afkStrikes}</td>
              <td>{p.conn.removeAt !== null ? `${secs(p.conn.removeAt - now)} s` : ""}</td>
              <td>{p.cell.detained ? `held (${p.cell.attempts})` : ""}</td>
              <td>{p.releasePasses.length}</td>
              <td>{owns.join(" ")}</td>
              <td>{netWorth(state, p.id)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function InterruptsPanel({ state, now }: { state: GameState; now: number }) {
  return (
    <div data-testid="interrupts">
      <h4>Interrupts (top last)</h4>
      {state.pending.length === 0 && <p>none</p>}
      <ol>
        {state.pending.map((it, i) => {
          if (it.kind === "auction") {
            const a = it.auction;
            return (
              <li key={i} data-testid="auction">
                Auction {a.id}: {spaceName(state, a.lot.idx)} · high {a.high ? `${a.high.amount} by ${nameOf(state, a.high.by)}` : "none"} · ends in{" "}
                <span data-testid="auction-left">{secs(a.endsAt - now)}</span> s (cap {secs(a.hardEndAt - now)} s) · passed {a.passed.map((p) => nameOf(state, p)).join(", ") || "-"}
              </li>
            );
          }
          if (it.kind === "debt") {
            const d = it.debt;
            return (
              <li key={i} data-testid="debt">
                Debt {d.id}: {nameOf(state, d.debtor)} owes {d.creditors.map((c) => `${c.amount} to ${c.to === "bank" ? "bank" : nameOf(state, c.to)}`).join(", ")} ({d.reason}) ·{" "}
                {d.deadlineAt === null ? `frozen (${secs(d.frozenRemainingMs ?? 0)} s left)` : `${secs(d.deadlineAt - now)} s left`}
              </li>
            );
          }
          return (
            <li key={i} data-testid="mortgage-transfer">
              Mortgage transfer for {nameOf(state, it.player)}: {it.props.map((p) => spaceName(state, p)).join(", ")} · {secs(it.deadlineAt - now)} s left
            </li>
          );
        })}
      </ol>
      {state.auctionQueue.length > 0 && <p>Auction queue: {state.auctionQueue.join(", ")}</p>}
    </div>
  );
}

const offerText = (s: GameState, o: TradeOffer) =>
  [o.cash ? `${o.cash} cash` : "", ...o.properties.map((p) => spaceName(s, p)), ...o.releasePasses.map((c) => `pass ${c}`)].filter(Boolean).join(", ") || "nothing";

export function TradesPanel({ state, now }: { state: GameState; now: number }) {
  const trades = Object.values(state.trades);
  return (
    <div data-testid="trades">
      <h4>Open trades</h4>
      {trades.length === 0 && <p>none</p>}
      <ul>
        {trades.map((t) => (
          <li key={t.id}>
            {t.id} r{t.revision}: {nameOf(state, t.from)} gives {offerText(state, t.give)} for {offerText(state, t.get)} from {nameOf(state, t.to)} · last {nameOf(state, t.lastActor)} ·{" "}
            {secs(t.expiresAt - now)} s
          </li>
        ))}
      </ul>
    </div>
  );
}

export function DeadlinesPanel({ state, now }: { state: GameState; now: number }) {
  return (
    <div data-testid="deadlines">
      <h4>Deadlines</h4>
      <ul style={{ fontSize: 12 }}>
        {nextDeadlines(state).map((d) => (
          <li key={d.timerToken}>
            {d.kind} {d.ref}: {secs(d.at - now)} s
          </li>
        ))}
      </ul>
    </div>
  );
}

export function EventLog({ lines }: { lines: string[] }) {
  return (
    <details open>
      <summary>Event log ({lines.length})</summary>
      <pre data-testid="event-log" style={{ fontSize: 11, maxHeight: 240, overflow: "auto" }}>
        {lines.slice().reverse().join("\n")}
      </pre>
    </details>
  );
}

// ---------- one player's controls ----------

const LABEL_SKIP = new Set(["type", "stepId"]);
function cmdLabel(s: GameState, c: Command): string {
  const parts = Object.entries(c)
    .filter(([k]) => !LABEL_SKIP.has(k))
    .map(([k, v]) => {
      if (k === "idx" && typeof v === "number") return spaceName(s, v);
      if ((k === "to" || k === "player") && typeof v === "string") return nameOf(s, v);
      return typeof v === "object" ? `${k}=${JSON.stringify(v)}` : `${k}=${String(v)}`;
    });
  return parts.length ? `${c.type} (${parts.join(", ")})` : c.type;
}

const parseIdx = (text: string) =>
  text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isInteger(n));
const offer = (cash: string, props: string, passes: string): TradeOffer => ({
  cash: Math.max(0, Math.floor(Number(cash) || 0)),
  properties: parseIdx(props),
  releasePasses: passes.split(/[\s,]+/).filter(Boolean),
});

/**
 * Every legal command for one player as a button, plus forms. `send` reports the ack
 * (and a reissued seat token for the host).
 */
export function PlayerControls({ t, state, playerId, now }: { t: GameTransport; state: GameState; playerId: PlayerId; now: number }) {
  const [msg, setMsg] = useState<string | null>(null);
  const me = state.players.find((p) => p.id === playerId);
  const legal = legalActions(state, playerId, now);
  const send = (cmd: Command) => {
    setMsg(null);
    try {
      void t.send(cmd).ack.then(
        (a: AckMsg) => {
          if (!a.ok) setMsg(`${cmd.type}: ${a.error.code} ${a.error.msg}`);
          else if (a.seatToken) setMsg(`New seat token (give it to the player, shown once): ${a.seatToken}`);
        },
        (e: unknown) => setMsg(String(e)),
      );
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
  };

  // Form state.
  const [bid, setBid] = useState("");
  const [tradeTo, setTradeTo] = useState("");
  const [giveCash, setGiveCash] = useState("0");
  const [giveProps, setGiveProps] = useState("");
  const [givePasses, setGivePasses] = useState("");
  const [getCash, setGetCash] = useState("0");
  const [getProps, setGetProps] = useState("");
  const [getPasses, setGetPasses] = useState("");
  const [counterId, setCounterId] = useState("");
  const [steps, setSteps] = useState("");
  const [preset, setPreset] = useState("auto");
  const [overrides, setOverrides] = useState("{}");
  const [profile, setProfile] = useState({ name: "", color: "", initials: "", tokenStyle: "" });
  const [payOff, setPayOff] = useState<Record<number, boolean>>({});

  if (!me) return <p>Not seated.</p>;
  const top = state.pending.at(-1);
  const auction = top?.kind === "auction" ? top.auction : null;
  const mt = state.pending.find((i) => i.kind === "mortgageTransfer" && i.player === playerId);
  const others = state.players.filter((p) => p.id !== playerId && p.status === "active");
  const myTrades = Object.values(state.trades).filter((x) => x.from === playerId || x.to === playerId);
  const give = offer(giveCash, giveProps, givePasses);
  const get = offer(getCash, getProps, getPasses);

  return (
    <div data-testid={`controls-${me.seat}`} style={{ border: "1px solid #ccc", padding: 6, margin: "6px 0" }}>
      <strong style={{ color: me.color }}>
        {me.name} (seat {me.seat})
      </strong>{" "}
      cash {me.cash}
      <div data-testid="legal">
        {legal.length === 0 && <em> no legal commands</em>}
        {legal.map((c, i) => (
          <button key={i} data-testid={`cmd-${c.type}`} onClick={() => send(c)} style={{ margin: 2 }}>
            {cmdLabel(state, c)}
          </button>
        ))}
      </div>
      {msg && <p role="alert">{msg}</p>}
      <details>
        <summary>Forms</summary>
        {auction && (
          <p>
            Bid on {spaceName(state, auction.lot.idx)}: <input value={bid} onChange={(e) => setBid(e.target.value)} size={6} />{" "}
            <button onClick={() => send({ type: "PlaceBid", auctionId: auction.id, amount: Math.floor(Number(bid) || 0) })}>PlaceBid</button>{" "}
            <button onClick={() => send({ type: "PassAuction", auctionId: auction.id })}>PassAuction</button>
          </p>
        )}
        {state.phase.t === "shuttleChoice" && state.phase.player === playerId && (
          <p>
            Shuttle steps ({state.phase.options.join(", ")}): <input value={steps} onChange={(e) => setSteps(e.target.value)} size={3} />{" "}
            <button onClick={() => send({ type: "ChooseShuttle", stepId: state.stepId, steps: Number(steps) })}>ChooseShuttle</button>
          </p>
        )}
        {mt && mt.kind === "mortgageTransfer" && (
          <p>
            Mortgage transfer:{" "}
            {mt.props.map((idx) => (
              <label key={idx}>
                <input type="checkbox" checked={payOff[idx] ?? false} onChange={(e) => setPayOff({ ...payOff, [idx]: e.target.checked })} /> pay off {spaceName(state, idx)}{" "}
              </label>
            ))}
            <button onClick={() => send({ type: "ResolveMortgageTransfer", choices: mt.props.map((idx) => ({ idx, payOffNow: payOff[idx] ?? false })) })}>ResolveMortgageTransfer</button>
          </p>
        )}
        <fieldset>
          <legend>Trade</legend>
          to{" "}
          <select value={tradeTo} onChange={(e) => setTradeTo(e.target.value)}>
            <option value="">-</option>
            {others.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <br />
          give cash <input value={giveCash} onChange={(e) => setGiveCash(e.target.value)} size={5} /> props <input value={giveProps} onChange={(e) => setGiveProps(e.target.value)} size={10} /> passes{" "}
          <input value={givePasses} onChange={(e) => setGivePasses(e.target.value)} size={6} />
          <br />
          get cash <input value={getCash} onChange={(e) => setGetCash(e.target.value)} size={5} /> props <input value={getProps} onChange={(e) => setGetProps(e.target.value)} size={10} /> passes{" "}
          <input value={getPasses} onChange={(e) => setGetPasses(e.target.value)} size={6} />
          <br />
          <button disabled={!tradeTo} onClick={() => send({ type: "ProposeTrade", to: tradeTo, give, get })}>
            ProposeTrade
          </button>{" "}
          counter{" "}
          <select value={counterId} onChange={(e) => setCounterId(e.target.value)}>
            <option value="">-</option>
            {myTrades.map((x) => (
              <option key={x.id} value={x.id}>
                {x.id} r{x.revision}
              </option>
            ))}
          </select>{" "}
          <button
            disabled={!counterId || !state.trades[counterId]}
            onClick={() => {
              const tr = state.trades[counterId]!;
              // Give/get are from the original proposer's side.
              send({ type: "CounterTrade", tradeId: tr.id, revision: tr.revision, give, get });
            }}
          >
            CounterTrade
          </button>
        </fieldset>
        {me.seat === state.hostSeat && state.phase.t === "lobby" && (
          <fieldset>
            <legend>HostSetRules</legend>
            <select value={preset} onChange={(e) => setPreset(e.target.value)}>
              <option value="auto">auto</option>
              {PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            <br />
            <textarea value={overrides} onChange={(e) => setOverrides(e.target.value)} rows={3} cols={40} />
            <br />
            <button
              onClick={() => {
                let o: RulesOverrides;
                try {
                  o = JSON.parse(overrides) as RulesOverrides;
                } catch {
                  return setMsg("overrides: not JSON");
                }
                send({ type: "HostSetRules", preset, overrides: o });
              }}
            >
              HostSetRules
            </button>
          </fieldset>
        )}
        <fieldset>
          <legend>SetProfile</legend>
          {(["name", "color", "initials", "tokenStyle"] as const).map((k) => (
            <label key={k}>
              {k} <input value={profile[k]} onChange={(e) => setProfile({ ...profile, [k]: e.target.value })} size={8} />{" "}
            </label>
          ))}
          <button
            onClick={() => {
              const cmd: Extract<Command, { type: "SetProfile" }> = { type: "SetProfile" };
              for (const k of ["name", "color", "initials", "tokenStyle"] as const) if (profile[k]) cmd[k] = profile[k];
              send(cmd);
            }}
          >
            SetProfile
          </button>
        </fieldset>
      </details>
    </div>
  );
}

/** Every shared panel for one state. */
export function GamePanels({ state, now, log }: { state: GameState; now: number; log: string[] }) {
  return (
    <>
      <GameHeader state={state} now={now} />
      <PlayersTable state={state} now={now} />
      <InterruptsPanel state={state} now={now} />
      <TradesPanel state={state} now={now} />
      <DeadlinesPanel state={state} now={now} />
      <BoardList state={state} />
      <EventLog lines={log} />
    </>
  );
}
