import { describe, expect, it } from "vitest";
import { anchoredPattern, isOriginAllowed, loadConfig } from "../src/config";

describe("config", () => {
  it("anchors the preview-origin pattern", () => {
    const re = anchoredPattern("https://property-game-[a-z0-9-]+-team\\.vercel\\.app");
    expect(re.test("https://property-game-abc123-team.vercel.app")).toBe(true);
    expect(re.test("https://property-game-abc123-team.vercel.app.evil.com")).toBe(false);
    expect(re.test("https://evil.com/?https://property-game-abc-team.vercel.app")).toBe(false);
  });

  it("refuses to start in production without an origin allowlist", () => {
    expect(() => loadConfig({}, { NODE_ENV: "production" })).toThrow(/ALLOWED_ORIGINS/);
    expect(() => loadConfig({}, { NODE_ENV: "production", ALLOWED_ORIGINS: "https://game.example" })).not.toThrow();
  });

  it("checks exact origins", () => {
    const cfg = loadConfig({}, { ALLOWED_ORIGINS: "https://game.example" });
    expect(isOriginAllowed(cfg, "https://game.example")).toBe(true);
    expect(isOriginAllowed(cfg, "https://game.example.evil")).toBe(false);
    expect(isOriginAllowed(cfg, undefined)).toBe(false);
  });
});
