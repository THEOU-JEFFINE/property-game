// Worker process for run-jobs.ts: node --import tsx worker.ts <in.json> <out.json>.
// Progress lines go to stderr as "progress <done>/<total>".
import { readFileSync, writeFileSync } from "node:fs";
import { runJobsHere, type WorkerInput, type WorkerOutput } from "./run-jobs";

const [inFile, outFile] = process.argv.slice(2);
if (!inFile || !outFile) throw new Error("usage: worker.ts <in.json> <out.json>");
const input = JSON.parse(readFileSync(inFile, "utf8")) as WorkerInput;
const c0 = process.cpuUsage();
const records = runJobsHere(input.spec, input.jobs, {
  strict: input.strict,
  check: input.check,
  every: input.every,
  onProgress: (_p, done, total) => process.stderr.write(`progress ${done}/${total}\n`),
});
const c = process.cpuUsage(c0);
const out: WorkerOutput = { records, cpuMs: Math.round((c.user + c.system) / 1000) };
writeFileSync(outFile, JSON.stringify(out));
