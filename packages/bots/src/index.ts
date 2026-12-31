// Bot strategies for tools/sim and tests only (product decision D2). A bot never plays a seat
// in a real game: apps/server, apps/web and the client packages may not import this package.
export * from "./types";
export { promptFor, botLegal, seedFor, makeInput } from "./core";
export { fallbackBot } from "./fallback";
export { createBot } from "./strategies";
export { PARAMS, type StrategyParams } from "./params";
