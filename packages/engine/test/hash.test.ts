// canonicalJson, fnv1a64 and stateHash (the hash every viewer compares, plan §5.4).
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalJson, fnv1a64, stateHash } from "../src";

/** Reference FNV-1a 64 with BigInt over UTF-8 bytes (well-formed strings only). */
function refFnv(s: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of utf8(s)) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h.toString(16).padStart(16, "0");
}

/** UTF-8 by code point (the engine tsconfig has no DOM or Node types, so no TextEncoder). */
function utf8(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

describe("canonicalJson", () => {
  it.each([
    { v: null, out: "null" },
    { v: 0, out: "0" },
    { v: -12.5, out: "-12.5" },
    { v: "a\"b", out: '"a\\"b"' },
    { v: true, out: "true" },
    { v: [1, undefined, "x"], out: '[1,null,"x"]' },
    { v: { b: 1, a: { d: [], c: undefined } }, out: '{"a":{"d":[]},"b":1}' },
  ])("$out", ({ v, out }) => {
    expect(canonicalJson(v)).toBe(out);
  });

  it("sorts keys by UTF-16 code unit, at every depth", () => {
    // Uppercase before lowercase, "10" before "9" (string order, not number order), non-ASCII last.
    expect(canonicalJson({ b: 1, a: 2, B: 3, "9": 4, "10": 5, "é": 6, z: 7 })).toBe('{"10":5,"9":4,"B":3,"a":2,"b":1,"z":7,"é":6}');
    expect(canonicalJson({ z: { y: { x: [{ b: 2, a: 1 }], w: null } }, a: [] })).toBe('{"a":[],"z":{"y":{"w":null,"x":[{"a":1,"b":2}]}}}');
  });

  it("keeps arrays in order and nests arrays and objects", () => {
    expect(canonicalJson([[3, 2], [1], [], [{}]])).toBe("[[3,2],[1],[],[{}]]");
    expect(canonicalJson({ a: [{ c: [true, false, null] }] })).toBe('{"a":[{"c":[true,false,null]}]}');
  });

  it.each([
    { v: -0, out: "0" },
    { v: 1e21, out: "1e+21" },
    { v: 1.5e-7, out: "1.5e-7" },
    { v: 0.1 + 0.2, out: "0.30000000000000004" },
    { v: Number.MAX_SAFE_INTEGER, out: "9007199254740991" },
    { v: -2147483648, out: "-2147483648" },
  ])("number $v as $out", ({ v, out }) => {
    expect(canonicalJson(v)).toBe(out);
  });

  it("escapes unicode and control characters like JSON.stringify, in keys and values", () => {
    const v = { "naïve ✓": "tab\tline\nquote\" \u{1F3B2} \u0001", "\u2028": "\u2029" };
    expect(canonicalJson(v)).toBe('{"naïve ✓":"tab\\tline\\nquote\\" \u{1F3B2} \\u0001","\u2028":"\u2029"}');
    expect(JSON.parse(canonicalJson(v))).toEqual(v);
  });

  it("key order does not matter", () => {
    expect(canonicalJson({ x: 1, y: [{ q: 2, p: 3 }] })).toBe(canonicalJson({ y: [{ p: 3, q: 2 }], x: 1 }));
  });

  it.each([NaN, Infinity, -Infinity])("throws on %s", (n) => {
    expect(() => canonicalJson({ n })).toThrow(/non-finite/);
  });

  it.each([undefined, () => 1, 1n, Symbol("s")])("throws on an unsupported value: %s", (v) => {
    expect(() => canonicalJson(v)).toThrow(/unsupported/);
  });

  it("matches JSON.stringify on JSON values with sorted keys", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        const sorted = JSON.parse(canonicalJson(v));
        expect(sorted).toEqual(JSON.parse(JSON.stringify(v)));
      }),
      { numRuns: 200, seed: 7 },
    );
  });
});

describe("fnv1a64", () => {
  it.each([
    { s: "", h: "cbf29ce484222325" },
    { s: "a", h: "af63dc4c8601ec8c" },
    { s: "b", h: "af63df4c8601f1a5" },
    { s: "c", h: "af63de4c8601eff2" },
    { s: "foo", h: "dcb27518fed9d577" },
    { s: "foobar", h: "85944171f73967e8" },
    { s: "chongo was here!\n", h: "46810940eff5f915" },
  ])("published FNV-1a 64 vector $s", ({ s, h }) => {
    expect(fnv1a64(s)).toBe(h);
  });

  // Computed with an independent byte-level implementation (Python, over str.encode("utf-8")).
  it.each([
    { s: "é", h: "0ac21707b7181e01" },
    { s: "€", h: "5646581b8855166b" },
    { s: "\u{1F3B2}", h: "ff4a99387542e618" },
    { s: '{"a":1}', h: "9c3e82dd6fcae8b1" },
  ])("UTF-8 reference vector $s", ({ s, h }) => {
    expect(fnv1a64(s)).toBe(h);
  });

  it.each(["é", "€ 100", "\u{1F3B2} dice", "mixed ascii, é, € and \u{1F600}"])("encodes UTF-8: %s", (s) => {
    expect(fnv1a64(s)).toBe(refFnv(s));
  });

  it("matches the BigInt reference on random strings", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), (s) => {
        expect(fnv1a64(s)).toBe(refFnv(s));
      }),
      { numRuns: 300, seed: 11 },
    );
  });

  it("lone surrogates hash deterministically and differ from each other", () => {
    const hi = fnv1a64("x\ud800");
    const hiThen = fnv1a64("\ud800x");
    const lo = fnv1a64("\udc00");
    expect(fnv1a64("x\ud800")).toBe(hi);
    expect(new Set([hi, hiThen, lo]).size).toBe(3);
  });
});

describe("stateHash", () => {
  it("is the FNV of the canonical JSON, so key order never changes it", () => {
    const a = { seq: 3, players: [{ id: "p0", cash: 10 }] };
    expect(stateHash(a)).toBe(fnv1a64(canonicalJson(a)));
    expect(stateHash({ players: [{ cash: 10, id: "p0" }], seq: 3 })).toBe(stateHash(a));
    expect(stateHash({ ...a, seq: 4 })).not.toBe(stateHash(a));
  });
});
