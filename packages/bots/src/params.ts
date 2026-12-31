// Strategy parameter tables (docs/stage3-design.md §3.2). Not balance levers (decision D10).
import type { StrategyId } from "./types";

export type CellPolicy = "leaveAtOnce" | "leaveWhileUnowned" | "stay";

export interface StrategyParams {
  reserveDanger: number;
  reserveMin: number;
  /** x starting cash. */
  reserveMax: number;
  /** Buy rule: "cash" = any price I can pay; "spendable" = price within cash - reserve. */
  buy: "cash" | "spendable";
  /** Also buy with all my cash when the lot completes or blocks a group. */
  buyToCompleteWithCash: boolean;
  /** Only buy at or below this x starting cash, unless it completes a group (null: no cap). */
  buyMaxPrice: number | null;
  /** Auction cap x value; completes / blocks override when set. */
  auctionCap: number;
  auctionCapCompletes: number;
  auctionCapBlocks: number;
  /** Bids may use all cash (greedy) instead of cash - reserve. */
  bidWithAllCash: boolean;
  /** Build only when spendable minus the build cost stays at or above this. */
  buildFloor: number;
  maxLevel: number;
  /** Build off turn when spendable >= this x build cost (null: never). */
  offTurnBuild: number | null;
  proposes: "none" | "setSwaps" | "market";
  /** Accept when trade value >= this x what I give. */
  acceptMargin: number;
  /** Never hand a partner a group unless I get one too. */
  guardSets: boolean;
  givePenalty: number;
  cell: CellPolicy;
  /** Unmortgage when spendable >= this x cost (null: never). */
  unmortgageAt: number | null;
}

export const PARAMS: Record<Exclude<StrategyId, "random">, StrategyParams> = {
  greedy: {
    reserveDanger: 0.3, reserveMin: 0, reserveMax: 0.2,
    buy: "cash", buyToCompleteWithCash: true, buyMaxPrice: null,
    auctionCap: 1.15, auctionCapCompletes: 1.15, auctionCapBlocks: 1.15, bidWithAllCash: true,
    buildFloor: 0, maxLevel: 5, offTurnBuild: 2,
    proposes: "none", acceptMargin: 0, guardSets: false, givePenalty: 0.5,
    cell: "leaveAtOnce", unmortgageAt: 2,
  },
  setCompleter: {
    reserveDanger: 0.6, reserveMin: 50, reserveMax: 0.3,
    buy: "spendable", buyToCompleteWithCash: true, buyMaxPrice: null,
    auctionCap: 1.0, auctionCapCompletes: 1.6, auctionCapBlocks: 1.3, bidWithAllCash: false,
    buildFloor: 50, maxLevel: 5, offTurnBuild: null,
    proposes: "setSwaps", acceptMargin: 0, guardSets: true, givePenalty: 2.0,
    cell: "leaveWhileUnowned", unmortgageAt: 1.5,
  },
  trader: {
    reserveDanger: 0.6, reserveMin: 100, reserveMax: 0.3,
    buy: "spendable", buyToCompleteWithCash: false, buyMaxPrice: null,
    auctionCap: 1.0, auctionCapCompletes: 1.0, auctionCapBlocks: 1.0, bidWithAllCash: false,
    buildFloor: 100, maxLevel: 5, offTurnBuild: null,
    proposes: "market", acceptMargin: 0.05, guardSets: false, givePenalty: 1.0,
    cell: "leaveWhileUnowned", unmortgageAt: 1.5,
  },
  conservative: {
    reserveDanger: 1.2, reserveMin: 200, reserveMax: 0.5,
    buy: "spendable", buyToCompleteWithCash: false, buyMaxPrice: 200 / 1500,
    auctionCap: 0.75, auctionCapCompletes: 0.75, auctionCapBlocks: 0.75, bidWithAllCash: false,
    buildFloor: 300, maxLevel: 3, offTurnBuild: null,
    proposes: "none", acceptMargin: 0.25, guardSets: true, givePenalty: 3.0,
    cell: "stay", unmortgageAt: 3,
  },
};

/** Random bot weights (§3.6). */
export const RANDOM_WEIGHTS = {
  turn: 20,
  Build: 5,
  PlaceBid: 2,
  PassAuction: 1,
  AcceptTrade: 1,
  RejectTrade: 1,
  otherTrade: 0.2,
  asset: 0.3,
  offTurnNull: 0.9,
  buy: 0.5,
  accept: 0.3,
} as const;
