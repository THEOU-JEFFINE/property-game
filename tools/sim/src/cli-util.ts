// Small helpers shared by the balance, merge, drift and tune commands.
import { execSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Meta } from "./report";

export const argv = process.argv.slice(2);

export const has = (name: string): boolean => argv.includes(`--${name}`);

export function str(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`--${name} needs a value`);
  return v;
}

export function int(name: string, def: number): number {
  const v = str(name);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} needs a whole number`);
  return n;
}

export const list = (name: string): string[] | undefined => str(name)?.split(",").map((s) => s.trim()).filter(Boolean);

/** All values of a repeatable flag (--in a --in b), or the positional args after the flags. */
export function many(name: string): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => a === `--${name}` && argv[i + 1] && out.push(argv[i + 1]!));
  return out;
}

export function writeFile(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

/** Appends to the GitHub job summary when running in Actions. */
export function stepSummary(md: string): void {
  const f = process.env.GITHUB_STEP_SUMMARY;
  if (f) appendFileSync(f, `${md}\n`);
}

const git = (args: string): string => execSync(`git ${args}`, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();

/** True when the working tree has uncommitted changes (null outside git). */
export function gitDirty(): boolean | null {
  try {
    return git("status --porcelain").length > 0;
  } catch {
    return null;
  }
}

/** HEAD, with "-dirty" appended when the tree has uncommitted changes: that code is not at HEAD. */
export function gitSha(): string | null {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    const sha = git("rev-parse HEAD");
    if (!sha) return null;
    return gitDirty() ? `${sha}-dirty` : sha;
  } catch {
    return null;
  }
}

/** Baselines are committed: say so when one is written from code that is not committed. */
export function warnIfDirty(what: string): void {
  if (gitDirty()) console.error(`WARN: writing ${what} from a dirty tree; its meta says -dirty. Commit the code with it.`);
}

export function meta(cpuMs: number, startedMs: number): Meta {
  return { generatedAt: new Date().toISOString(), gitSha: gitSha(), cpuMs, wallMs: Date.now() - startedMs, node: process.version };
}

/** tools/sim/baseline/<spec>.json */
export const baselinePath = (spec: string): string => fileURLToPath(new URL(`../baseline/${spec}.json`, import.meta.url));

export function progressLogger(total: number, parallel: number): (proc: number, done: number) => void {
  const done = Array.from({ length: parallel }, () => 0);
  const t0 = Date.now();
  return (proc, n) => {
    done[proc] = n;
    const sum = done.reduce((a, b) => a + b, 0);
    console.error(`${sum}/${total} games, ${Math.round((Date.now() - t0) / 1000)} s`);
  };
}
