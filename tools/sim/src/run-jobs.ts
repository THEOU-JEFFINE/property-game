// Runs jobs of a spec, in this process or split over worker processes. Records come back in job
// order, so the result does not depend on how the work was split.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runGame, type GameRecord } from "./runner";
import type { Job, Spec } from "./specs";

export interface JobOpts {
  /** Worker processes (1 = this process). */
  parallel?: number | undefined;
  strict?: boolean | undefined;
  check?: boolean | undefined;
  /** Called every `every` games per process with games done so far in that process. */
  onProgress?: ((proc: number, done: number, total: number) => void) | undefined;
  every?: number | undefined;
}

export interface WorkerInput {
  spec: Spec;
  jobs: Job[];
  strict: boolean;
  check: boolean;
  every: number;
}

export interface WorkerOutput {
  records: GameRecord[];
  cpuMs: number;
}

/** Plays the given jobs here. */
export function runJobsHere(spec: Spec, jobs: readonly Job[], o: Omit<JobOpts, "parallel"> = {}, proc = 0): GameRecord[] {
  const out: GameRecord[] = [];
  const every = o.every ?? 500;
  for (const j of jobs) {
    const c = spec.cells[j.cell]!;
    out.push(runGame({ preset: c.preset, players: c.players, mix: c.mix, seed: j.seed, levers: c.levers, timeScale: c.timeScale, strict: o.strict, check: o.check }));
    if (o.onProgress && out.length % every === 0) o.onProgress(proc, out.length, jobs.length);
  }
  return out;
}

const WORKER = fileURLToPath(new URL("./worker.ts", import.meta.url));

function runWorker(input: WorkerInput, dir: string, i: number, onLine: (s: string) => void): Promise<WorkerOutput> {
  const inFile = join(dir, `in-${i}.json`);
  const outFile = join(dir, `out-${i}.json`);
  writeFileSync(inFile, JSON.stringify(input));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", WORKER, inFile, outFile], { stdio: ["ignore", "inherit", "pipe"] });
    let err = "";
    child.stderr.on("data", (b: Buffer) => {
      const s = String(b);
      err += s;
      for (const line of s.split("\n")) if (line.trim()) onLine(line);
    });
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`worker ${i} exited with ${code}: ${err.slice(-2000)}`));
      try {
        resolve(JSON.parse(readFileSync(outFile, "utf8")) as WorkerOutput);
      } catch (e) {
        reject(new Error(`worker ${i} wrote no output: ${String(e)}`));
      }
    });
  });
}

/** Plays the jobs over `parallel` processes (round robin), records in job order. */
export async function runJobs(spec: Spec, jobs: readonly Job[], o: JobOpts = {}): Promise<{ records: GameRecord[]; cpuMs: number }> {
  const parallel = Math.max(1, Math.min(o.parallel ?? 1, jobs.length || 1));
  if (parallel === 1) {
    const c0 = process.cpuUsage();
    const records = runJobsHere(spec, jobs, o);
    const c = process.cpuUsage(c0);
    return { records, cpuMs: Math.round((c.user + c.system) / 1000) };
  }
  const parts: Job[][] = Array.from({ length: parallel }, () => []);
  jobs.forEach((j, k) => parts[k % parallel]!.push(j));
  const dir = mkdtempSync(join(tmpdir(), "sim-"));
  try {
    const outs = await Promise.all(
      parts.map((p, i) =>
        runWorker({ spec, jobs: p, strict: !!o.strict, check: !!o.check, every: o.every ?? 500 }, dir, i, (line) => {
          const m = /^progress (\d+)\/(\d+)$/.exec(line);
          if (m) o.onProgress?.(i, Number(m[1]), Number(m[2]));
          else process.stderr.write(`worker ${i}: ${line}\n`);
        }),
      ),
    );
    // Undo the round robin: job k is record floor(k / parallel) of part k % parallel.
    const records = jobs.map((_, k) => outs[k % parallel]!.records[Math.floor(k / parallel)]!);
    return { records, cpuMs: outs.reduce((n, x) => n + x.cpuMs, 0) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
