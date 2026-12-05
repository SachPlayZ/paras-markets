import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["@paras/core", "@paras/db"],
};

export default config;
