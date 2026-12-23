import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { anchoredPattern, isOriginAllowed, loadConfig, resolveSecretKey } from "../src/config";
import { TEST_SECRET_KEY, tempDataDir } from "./harness";

describe("config", () => {
  it("anchors the preview-origin pattern", () => {
    const re = anchoredPattern("https://property-game-[a-z0-9-]+-team\\.vercel\\.app");
    expect(re.test("https://property-game-abc123-team.vercel.app")).toBe(true);
    expect(re.test("https://property-game-abc123-team.vercel.app.evil.com")).toBe(false);
    expect(re.test("https://evil.com/?https://property-game-abc-team.vercel.app")).toBe(false);
  });

  it("refuses to start in production without an origin allowlist", () => {
    expect(() => loadConfig({}, { NODE_ENV: "production", GAME_SECRET_KEY: TEST_SECRET_KEY })).toThrow(/ALLOWED_ORIGINS/);
    expect(() => loadConfig({}, { NODE_ENV: "production", GAME_SECRET_KEY: TEST_SECRET_KEY, ALLOWED_ORIGINS: "https://game.example" })).not.toThrow();
  });

  it("refuses to start in production without GAME_SECRET_KEY, and rejects a short key", () => {
    expect(() => loadConfig({}, { NODE_ENV: "production", ALLOWED_ORIGINS: "https://game.example" })).toThrow(/GAME_SECRET_KEY/);
    expect(() => loadConfig({}, { GAME_SECRET_KEY: Buffer.alloc(16).toString("base64") })).toThrow(/32 bytes/);
    expect(loadConfig({}, { GAME_SECRET_KEY: TEST_SECRET_KEY }).gameSecretKey!.length).toBe(32);
  });

  it("outside production, creates <dataDir>/secret.key once (0600) and reuses it", () => {
    const dataDir = tempDataDir();
    const cfg = loadConfig({ dataDir }, {});
    const warnings: string[] = [];
    const k1 = resolveSecretKey(cfg, (m) => warnings.push(m));
    const k2 = resolveSecretKey(cfg, (m) => warnings.push(m));
    expect(k1.equals(k2)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(fs.statSync(path.join(dataDir, "secret.key")).mode & 0o777).toBe(0o600);
  });

  it("reads REST_LIMIT_SCALE and TURN_MS, and rejects bad values", () => {
    expect(loadConfig({}, {})).toMatchObject({ restLimitScale: 1, turnMs: 30_000 });
    expect(loadConfig({}, { REST_LIMIT_SCALE: "10", TURN_MS: "2000" })).toMatchObject({ restLimitScale: 10, turnMs: 2000 });
    expect(() => loadConfig({}, { REST_LIMIT_SCALE: "0.5" })).toThrow(/REST_LIMIT_SCALE/);
    expect(() => loadConfig({}, { TURN_MS: "abc" })).toThrow(/TURN_MS/);
  });

  it("checks exact origins", () => {
    const cfg = loadConfig({}, { ALLOWED_ORIGINS: "https://game.example" });
    expect(isOriginAllowed(cfg, "https://game.example")).toBe(true);
    expect(isOriginAllowed(cfg, "https://game.example.evil")).toBe(false);
    expect(isOriginAllowed(cfg, undefined)).toBe(false);
  });
});
