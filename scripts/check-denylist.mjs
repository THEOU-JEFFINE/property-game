#!/usr/bin/env node
// Fails if any tracked or new (non-ignored) file uses a term from packages/content/denylist.txt.
// Catches plain text and identifiers in any form: "Two Words", twoWords, TWO_WORDS, two-words, twowords.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const LIST = "packages/content/denylist.txt";
const terms = fs
  .readFileSync(LIST, "utf8")
  .split("\n")
  .map((l) => l.trim().toLowerCase())
  .filter((l) => l && !l.startsWith("#"));

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Words of a term may be joined by nothing or any separator; an optional plural "s".
const termRe = (t) => t.split(/\s+/).map(esc).join("[\\s_\\-./&]*") + "s?";
const re = new RegExp(`(?<![a-z0-9])(${terms.map(termRe).join("|")})(?![a-z0-9])`);

/** Split camelCase on the original casing first, then lower-case. */
export function normalize(line) {
  return line
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase();
}

export function findTerm(line) {
  // Check the plain lower-cased line (catches "twowords") and the camel-split one (catches "twoWords").
  return line.toLowerCase().match(re)?.[1] ?? normalize(line).match(re)?.[1] ?? null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => f && f !== LIST && !f.endsWith("pnpm-lock.yaml") && fs.existsSync(f));

  const hits = [];
  for (const f of files) {
    const buf = fs.readFileSync(f);
    if (buf.includes(0)) continue; // binary
    buf
      .toString("utf8")
      .split("\n")
      .forEach((line, i) => {
        const m = findTerm(line);
        if (m) hits.push(`${f}:${i + 1}: "${m}"`);
      });
  }
  if (hits.length) {
    console.error(`Denylisted terms found (see ${LIST}):\n${hits.join("\n")}`);
    process.exit(1);
  }
  console.log(`denylist: ${files.length} files clean`);
}
