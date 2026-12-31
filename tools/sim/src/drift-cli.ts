// pnpm --filter @game/sim drift [-- --update] [--parallel 4]
// The CI drift gate (stage3-design §9.4): the ci spec against baseline/ci.json. Writes the
// markdown to the GitHub job summary. Exit 1 on drift, failed games, dead ends or bot rejects
// over 1%. --update rewrites the baseline instead (a deliberate commit: say why).
import { existsSync } from "node:fs";
import { baselinePath, has, int, meta, progressLogger, stepSummary, warnIfDirty, writeFile } from "./cli-util";
import { finish } from "./outputs";
import { buildReport, reportJson, reportMarkdown, stripMeta } from "./report";
import { runJobs } from "./run-jobs";
import { allJobs, ciSpec } from "./specs";

const t0 = Date.now();
const spec = ciSpec();
const parallel = Math.max(1, int("parallel", 4));
const jobs = allJobs(spec);
console.error(`drift: spec ci, ${jobs.length} games, ${parallel} processes`);
const { records, cpuMs } = await runJobs(spec, jobs, { parallel, onProgress: progressLogger(jobs.length, parallel), every: 50 });
const { report, problems } = buildReport(spec, records, meta(cpuMs, t0));
const base = baselinePath("ci");
if (has("update")) {
  if (problems.length > 0) {
    for (const p of problems) console.error(`PROBLEM: ${p}`);
    process.exitCode = 1;
  } else {
    warnIfDirty(base);
    writeFile(base, reportJson(stripMeta(report)));
    console.error(`wrote ${base}`);
    console.log(reportMarkdown(report));
  }
} else {
  if (!existsSync(base)) problems.push(`no baseline at ${base}: run with --update and commit it`);
  const code = finish(report, problems, existsSync(base) ? base : undefined);
  stepSummary(reportMarkdown(report));
  console.error(`drift ${code === 0 ? "PASS" : "FAIL"} (${Math.round(cpuMs / 1000)} CPU-s, ${Math.round((Date.now() - t0) / 1000)} s)`);
  process.exitCode = code;
}
