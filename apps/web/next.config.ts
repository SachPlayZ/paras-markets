import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["@paras/core", "@paras/db"],
  outputFileTracingRoot: fileURLToPath(new URL("../..", import.meta.url)),
  // Paper demo replays are read from disk at arm time.
  outputFileTracingIncludes: { "/api/strategies": ["../../fixtures/replays/*.json"] },
};

export default config;
