// pnpm --filter @game/sim balance:merge -- --dir shards/ [--baseline baseline/nightly.json
//   [--subset-baseline]] [--write-baseline] [--out report.json] [--md report.md] [--summary]
// Merges balance shard files (found under --dir, or given as --in, repeatable) into one report.
// A merged run equals a single run. Exit 1 when a shard is missing or doubled, on failed games,
// on a failed gate or on drift.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "@game/engine";
import { baselinePath, has, many, meta, str, warnIfDirty, writeFile } from "./cli-util";
import { finish, type ShardFile } from "./outputs";
import { buildReport, reportJson, stripMeta } from "./report";

function findShards(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...findShards(p));
    else if (/^shard-\d+\.json$/.test(name)) out.push(p);
  }
  return out;
}

const t0 = Date.now();
const dir = str("dir");
const files = [...many("in"), ...(dir ? findShards(dir) : [])];
if (files.length === 0) throw new Error("no shard files (use --dir or --in)");
const shards = files.map((f) => JSON.parse(readFileSync(f, "utf8")) as ShardFile);
const problems: string[] = [];
const spec = shards[0]!.spec;
const n = shards[0]!.shards;
for (const [i, s] of shards.entries()) {
  if (canonicalJson(s.spec) !== canonicalJson(spec)) problems.push(`${files[i]}: different spec`);
  if (s.shards !== n) problems.push(`${files[i]}: says ${s.shards} shards, not ${n}`);
}
for (let i = 0; i < n; i++) {
  const c = shards.filter((s) => s.shard === i).length;
  if (c !== 1) problems.push(`shard ${i} of ${n}: ${c} files`);
}
const records = shards.flatMap((s) => s.records);
const cpuMs = shards.reduce((a, s) => a + s.cpuMs, 0);
const built = buildReport(spec, records, meta(cpuMs, t0));
problems.push(...built.problems);
if (has("write-baseline")) {
  if (problems.length > 0) console.error("not writing the baseline: the merge has problems");
  else {
    warnIfDirty(baselinePath(spec.id));
    writeFile(baselinePath(spec.id), reportJson(stripMeta(built.report)));
    console.error(`wrote ${baselinePath(spec.id)}`);
  }
}
console.error(`merged ${files.length} shard files, ${records.length} games`);
process.exitCode = finish(built.report, problems);
