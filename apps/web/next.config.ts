import type { NextConfig } from "next";

const config: NextConfig = {
  // Workspace packages ship TypeScript source.
  transpilePackages: ["@game/protocol", "@game/sync-client", "@game/engine"],
  reactStrictMode: true,
};
export default config;
