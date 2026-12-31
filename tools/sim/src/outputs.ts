// Report outputs shared by balance, merge and drift: drift check, files, summary, exit code.
import { existsSync, readFileSync } from "node:fs";
import { has, str, stepSummary, writeFile } from "./cli-util";
import { compareDrift, driftPasses } from "./drift";
import { gateFailures, opsProblems, reportJson, reportMarkdown, type SimReport } from "./report";
import type { GameRecord } from "./runner";
import type { Spec } from "./specs";

/** What one nightly shard writes; balance:merge builds the report from all of them. */
export interface ShardFile {
  spec: Spec;
  shard: number;
  shards: number;
  cpuMs: number;
  records: GameRecord[];
}

/** Drift (when --baseline), outputs and the exit code. Shared with merge. */
export function finish(report: SimReport, problems: string[], baseline: string | undefined = str("baseline")): number {
  const base = baseline;
  if (base) {
    if (!existsSync(base)) problems.push(`baseline ${base} does not exist`);
    else report.drift = compareDrift(report, JSON.parse(readFileSync(base, "utf8")) as SimReport, { subset: has("subset-baseline") });
  }
  problems.push(...opsProblems(report));
  const failed = gateFailures(report.gate);
  if (failed.length > 0) problems.push(`balance gate failed: ${failed.map((g) => `${g.metric} ${g.value} (${g.limit})`).join(", ")}`);
  for (const g of report.gate) if (!g.pass && g.warn) console.error(`WARN: known gate miss ${g.cell} ${g.metric} ${g.value} (${g.limit})`);
  if (report.drift && !driftPasses(report.drift)) problems.push(`drift: ${report.drift.filter((d) => !d.pass).map((d) => `${d.cell} ${d.metric} ${d.base} -> ${d.value}`).join(", ")}`);
  const md = reportMarkdown(report);
  const out = str("out");
  if (out) writeFile(out, reportJson(report));
  const mdOut = str("md");
  if (mdOut) writeFile(mdOut, md);
  if (has("summary")) stepSummary(md);
  if (!out && !mdOut) console.log(md);
  for (const p of problems) console.error(`PROBLEM: ${p}`);
  return problems.length > 0 ? 1 : 0;
}

