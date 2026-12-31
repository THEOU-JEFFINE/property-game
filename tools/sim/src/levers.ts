// Tuning levers (stage3-design §8.2): board levers build a variant board, rules levers become
// RulesOverrides. Plain JSON, so a candidate can be sent to a worker process.
import { BOARD_BUILDERS, BOARDS, PRESETS, contentPort, makeContentPort } from "@game/content";
import type { ContentPort, RulesOverrides } from "@game/engine";

export interface Levers {
  rentScale?: number;
  buildRentScale?: number;
  buildCostScale?: number;
  startingCash?: number;
  salary?: number;
  stock?: { small: number; large: number };
  boostDie?: boolean;
  unimprovedSetMultiplier?: number;
}

const BOARD_KEYS = ["rentScale", "buildRentScale", "buildCostScale"] as const;

/** Content port and overrides for a preset under these levers. No levers: the real content. */
export function applyLevers(preset: string, levers: Levers | undefined): { content: ContentPort; overrides: RulesOverrides | undefined } {
  if (!levers || Object.keys(levers).length === 0) return { content: contentPort, overrides: undefined };
  const p = PRESETS.find((x) => x.id === preset);
  if (!p) throw new Error(`unknown preset ${preset}`);
  let content = contentPort;
  if (BOARD_KEYS.some((k) => levers[k] !== undefined)) {
    const build = BOARD_BUILDERS[p.board];
    if (!build) throw new Error(`no builder for board ${p.board}`);
    const variant = build({ rentScale: levers.rentScale, buildRentScale: levers.buildRentScale, buildCostScale: levers.buildCostScale });
    content = makeContentPort(BOARDS.map((b) => (b.id === variant.id ? variant : b)));
  }
  const o: RulesOverrides = {};
  if (levers.startingCash !== undefined) o.startingCash = levers.startingCash;
  if (levers.salary !== undefined) o.salary = levers.salary;
  if (levers.stock !== undefined) o.stock = { ...levers.stock };
  if (levers.boostDie !== undefined) o.boostDie = levers.boostDie;
  if (levers.unimprovedSetMultiplier !== undefined) o.unimprovedSetMultiplier = levers.unimprovedSetMultiplier;
  return { content, overrides: Object.keys(o).length > 0 ? o : undefined };
}
