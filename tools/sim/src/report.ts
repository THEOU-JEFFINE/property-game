// SimReport: JSON (deterministic except meta) and markdown (stage3-design §6).
import { PARAMS } from "@game/bots";
import { BOARDS, PRESETS, contentPort } from "@game/content";
import { ENGINE_VERSION, canonicalJson, fnv1a64, rulesHashOf } from "@game/engine";
import { timingTableHash } from "@game/presentation";
import { cellReport, type CellReport } from "./metrics";
import type { GameRecord } from "./runner";
import { cellId, sortCells, type Spec } from "./specs";
import { timeModelHash } from "./time-model";

export interface GateCheck {
  cell: string;
  metric: string;
  limit: string;
  value: number;
  pass: boolean;
  /** 95% interval of the value, where the report has one. */
  ci?: [number, number];
  /** A known miss: shown, but does not fail the run (seat spread until ADR 0005 question 1 is decided). */
  warn?: boolean;
}

export interface DriftRow {
  cell: string;
  metric: string;
  base: number;
  value: number;
  allowed: number;
  /** false for a failing row; info-only rows always pass. */
  pass: boolean;
  /** Info-only rows are shown but never fail the check. */
  info?: boolean;
}

export interface Fingerprint {
  engineVersion: number;
  /** Preset id -> rulesHashOf(resolved rules) at the low end of its player range. */
  rulesHash: Record<string, string>;
  /** Board id -> BoardDef.version. */
  boards: Record<string, number>;
  timingTableHash: string;
  timeModelHash: string;
  /** Hash of the strategy parameter tables. */
  botsHash: string;
}

export interface Meta {
  generatedAt: string;
  /** HEAD, with "-dirty" when the working tree had uncommitted changes. */
  gitSha: string | null;
  cpuMs: number;
  wallMs: number;
  node: string;
}

export interface SimReport {
  schema: 1;
  spec: string;
  fingerprint: Fingerprint;
  cells: CellReport[];
  gate: GateCheck[];
  drift: DriftRow[] | null;
  meta: Meta;
}

export function fingerprint(): Fingerprint {
  const rulesHash: Record<string, string> = {};
  for (const p of [...PRESETS].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const r = contentPort.resolveRules({ preset: p.id }, p.players[0]);
    rulesHash[p.id] = r.ok ? rulesHashOf(r.rules) : `error: ${r.msg}`;
  }
  const boards: Record<string, number> = {};
  for (const b of [...BOARDS].sort((a, b) => (a.id < b.id ? -1 : 1))) boards[b.id] = b.version;
  return { engineVersion: ENGINE_VERSION, rulesHash, boards, timingTableHash: timingTableHash(), timeModelHash: timeModelHash(), botsHash: fnv1a64(canonicalJson(PARAMS)) };
}

/** Balance gate (stage3-design §8.1, gate column) for one cell. */
export function gateChecks(cell: CellReport): GateCheck[] {
  const id = cellId(cell);
  const set = cell.firstSetRound;
  return [
    { cell: id, metric: "median minutes", limit: "<= 120", value: cell.minutes.p50, pass: cell.minutes.p50 <= 120 },
    { cell: id, metric: "p90 minutes", limit: "< 180", value: cell.minutes.p90, pass: cell.minutes.p90 < 180 },
    { cell: id, metric: "stalemate rate", limit: "< 0.02", value: cell.stalemateRate, pass: cell.stalemateRate < 0.02 },
    { cell: id, metric: "median first-set round", limit: "4-8", value: set.p50, pass: set.n > 0 && set.p50 >= 4 && set.p50 <= 8,
      // Known miss since the Stage 3 review fixes (sets now come early through trades); ADR 0005 open question 2.
      warn: set.n > 0 },
    { cell: id, metric: "seat spread pp", limit: "< 5", value: cell.seat.spreadPp, pass: cell.seat.spreadPp < 5, ci: cell.seat.spreadCi, warn: true },
  ];
}

/** Gate rows that fail the run: a failed row that is not a known miss. */
export const gateFailures = (gate: readonly GateCheck[]): GateCheck[] => gate.filter((g) => !g.pass && !g.warn);

/** Records grouped by cell, checked against the spec: every cell has exactly its seeds. */
export function groupRecords(spec: Spec, records: readonly GameRecord[]): { byCell: Map<string, GameRecord[]>; problems: string[] } {
  const byCell = new Map<string, GameRecord[]>();
  for (const c of spec.cells) byCell.set(cellId(c), []);
  const problems: string[] = [];
  for (const r of records) {
    const list = byCell.get(cellId(r));
    if (!list) problems.push(`record for ${cellId(r)} seed ${r.seed} is not in spec ${spec.id}`);
    else list.push(r);
  }
  for (const c of spec.cells) {
    const list = byCell.get(cellId(c))!;
    const seeds = new Set(list.map((r) => r.seed));
    if (list.length !== c.games || seeds.size !== c.games) problems.push(`${cellId(c)}: ${seeds.size} distinct games of ${c.games} (a shard is missing or doubled)`);
    for (let i = 0; i < c.games; i++) if (!seeds.has((c.seed + i) >>> 0)) {
      problems.push(`${cellId(c)}: seed ${c.seed + i} missing`);
      break;
    }
  }
  return { byCell, problems };
}

/** Builds the report from every record of the spec. meta is filled by the caller. */
export function buildReport(spec: Spec, records: readonly GameRecord[], meta: Meta): { report: SimReport; problems: string[] } {
  const { byCell, problems } = groupRecords(spec, records);
  const cells = sortCells(spec.cells)
    .map((c) => byCell.get(cellId(c))!)
    .filter((l) => l.length > 0)
    .map((l) => cellReport(l));
  const gate = cells.filter((c) => spec.gate.includes(cellId(c))).flatMap(gateChecks);
  for (const g of spec.gate) if (!cells.some((c) => cellId(c) === g)) problems.push(`gate cell ${g} has no games`);
  return { report: { schema: 1, spec: spec.id, fingerprint: fingerprint(), cells, gate, drift: null, meta }, problems };
}

/** Run problems that fail any run: failures, dead ends, off-contract commands, reject rate over 1%. */
export function opsProblems(report: SimReport, maxRejectRate = 0.01): string[] {
  const out: string[] = [];
  for (const c of report.cells) {
    const id = cellId(c);
    if (c.ops.failures > 0) out.push(`${id}: ${c.ops.failures} failed games (${c.ops.deadEnds} dead ends)`);
    if (c.ops.offContract > 0) out.push(`${id}: ${c.ops.offContract} bot commands outside the contract`);
    if (c.ops.rejectRate > maxRejectRate) out.push(`${id}: bot reject rate ${(c.ops.rejectRate * 100).toFixed(2)}% is over ${maxRejectRate * 100}%`);
    // Bots that model attentive humans should not be removed as AFK (stage3-design: zero removals).
    if (c.ops.afkRemovals > 0) out.push(`${id}: ${c.ops.afkRemovals} AFK removals (${c.ops.afkStrikes} strikes)`);
  }
  return out;
}

/** The report without meta, as written to baselines and compared in tests. */
export function stripMeta(r: SimReport): Omit<SimReport, "meta"> {
  const { meta: _m, ...rest } = r;
  return rest;
}

export const reportJson = (r: SimReport | Omit<SimReport, "meta">): string => `${JSON.stringify(r, null, 2)}\n`;

// ---------- markdown ----------

const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;
const row = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;
const table = (head: string[], rows: (string | number)[][]) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");

export function reportMarkdown(r: SimReport): string {
  const out: string[] = [];
  const gateOk = gateFailures(r.gate).length === 0;
  const gateWarn = r.gate.some((g) => !g.pass && g.warn);
  const driftOk = r.drift === null ? null : r.drift.every((d) => d.pass);
  const games = r.cells.reduce((n, c) => n + c.games, 0);
  out.push(`# Balance report: ${r.spec}`);
  out.push("");
  out.push(`- Games: ${games} in ${r.cells.length} cells`);
  out.push(`- Gate: ${r.gate.length === 0 ? "not checked" : gateOk ? (gateWarn ? "PASS with a known miss (warn)" : "PASS") : "FAIL"}`);
  out.push(`- Drift: ${driftOk === null ? "not checked" : driftOk ? "PASS" : "FAIL"}`);
  const f = r.fingerprint;
  out.push(
    `- Fingerprint: engine v${f.engineVersion}; boards ${Object.entries(f.boards)
      .map(([k, v]) => `${k} v${v}`)
      .join(", ")}; timing ${f.timingTableHash}; time model ${f.timeModelHash}; bots ${f.botsHash}`,
  );
  out.push(`- Rules hashes: ${Object.entries(f.rulesHash).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  if (r.meta.gitSha) out.push(`- Commit: ${r.meta.gitSha}${r.meta.gitSha.endsWith("-dirty") ? " (uncommitted changes on top of this commit)" : ""}`);
  out.push(`- CPU ${Math.round(r.meta.cpuMs / 1000)} s, wall ${Math.round(r.meta.wallMs / 1000)} s`);

  out.push("", "## Gate", "");
  out.push(
    r.gate.length === 0
      ? "No gate cells in this spec."
      : table(["cell", "metric", "limit", "value", "95% CI", "pass"], r.gate.map((g) => [g.cell, g.metric, g.limit, g.value, g.ci ? `${g.ci[0]}-${g.ci[1]}` : "", g.pass ? "yes" : g.warn ? "**no** (warn: known miss)" : "**NO**"])),
  );

  const presets = [...new Set(r.cells.map((c) => c.preset))];
  for (const p of presets) {
    out.push("", `## Preset ${p}`, "");
    const rows = r.cells
      .filter((c) => c.preset === p)
      .map((c) => [
        c.players,
        c.mix,
        c.games,
        c.minutes.p50,
        c.minutes.p90,
        c.rounds.p50,
        c.roundsWithin90.p50,
        c.turnSec.p50,
        c.firstSetRound.p50,
        pct(c.firstSetRound.never / c.games),
        pct(c.stalemateRate, 2),
        c.seat.spreadPp,
        `${c.seat.spreadCi[0]}-${c.seat.spreadCi[1]}`,
        c.seat.thirdsPp,
        pct(c.turnBudgetTimeoutShare),
        pct(c.ops.rejectRate, 2),
      ]);
    out.push(
      table(
        ["players", "mix", "games", "min p50", "min p90", "rounds p50", "rounds in 90 min", "turn s", "first set", "no set", "stalemate", "seat spread pp", "spread 95% CI", "first-last third pp", "turns timed out", "rejects"],
        rows,
      ),
    );
  }

  const gateCell = r.cells.find((c) => r.gate.some((g) => g.cell === cellId(c))) ?? r.cells.find((c) => c.players === 12 && c.mix === "table") ?? r.cells[0];
  if (gateCell) {
    out.push("", `## Bankruptcy curve: ${cellId(gateCell)}`, "");
    out.push(table(["k", "share", "minute p50", "round p50"], gateCell.bankruptcy.map((b) => [b.k, pct(b.share), b.minuteP50, b.roundP50])));
    const hourly = gateCell.activeShareAt.filter((a) => a.minute % 60 === 0);
    out.push("", "Games still running: " + hourly.map((a) => `${a.minute} min ${pct(a.running, 1)}`).join(", "));
    out.push("", "Active seats in running games (share of all seats): " + hourly.map((a) => `${a.minute} min ${pct(a.share, 1)}`).join(", "));
    out.push(
      "",
      "Gini (p50) by round, over all seats (out players hold 0): " +
        gateCell.giniCash.map((g, i) => `r${g.round} cash ${g.p50} / net worth ${gateCell.giniNetWorth[i]!.p50} (${g.n} games)`).join("; "),
    );
    const s = gateCell.seat;
    out.push(
      "",
      `Seat: win rate by turn position ${s.winRate.map((w) => pct(w)).join(", ")}. Spread ${s.spreadPp} pp (95% CI ${s.spreadCi[0]}-${s.spreadCi[1]}, P(< 5) ${pct(s.pSpreadUnder5, 0)}); first-third minus last-third ${s.thirdsPp} pp (95% CI ${s.thirdsCi[0]}-${s.thirdsCi[1]}).`,
    );
    const cuts = Object.entries(gateCell.turnCut.by).sort((a, b) => b[1] - a[1]);
    out.push(
      "",
      `Turn clock: ${pct(gateCell.turnBudgetTimeoutShare, 2)} of turns ended by the budget timer; ${pct(gateCell.turnCut.share, 2)} of turns had a planned command cut by the clock` +
        (cuts.length ? ` (${cuts.map(([k, v]) => `${k} ${v}`).join(", ")}).` : "."),
    );
    out.push("", `AFK: ${gateCell.ops.afkStrikes} strikes, ${gateCell.ops.afkRemovals} removals; auto actions ${Object.entries(gateCell.ops.autoActions).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}.`);
  }

  const mixed = r.cells.filter((c) => Object.keys(c.strategy).length > 1);
  out.push("", "## Strategy win rates (mixed cells)", "");
  out.push(
    mixed.length === 0
      ? "No mixed cells."
      : table(
          ["cell", "strategy", "seats", "wins", "win rate", "fair share"],
          mixed.flatMap((c) => Object.entries(c.strategy).map(([s, v]) => [cellId(c), s, v.seats, v.wins, pct(v.winRate), pct(1 / c.players)])),
        ),
  );

  out.push("", "## Drift", "");
  out.push(
    r.drift === null
      ? "Not checked."
      : r.drift.length === 0
        ? "No rows."
        : table(["cell", "metric", "baseline", "now", "allowed", "pass"], r.drift.map((d) => [d.cell, d.metric, d.base, d.value, d.info ? "info" : `±${d.allowed}`, d.pass ? "yes" : "**NO**"])),
  );
  out.push("");
  return out.join("\n");
}

/** Stable cell order and nothing else: a merged report equals a single-run report. */
export const canonicalReport = (r: SimReport): string => canonicalJson(stripMeta(r));
