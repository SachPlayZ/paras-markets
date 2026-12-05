import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["@paras/core", "@paras/db"],
  outputFileTracingRoot: fileURLToPath(new URL("../..", import.meta.url)),
};

export default config;
