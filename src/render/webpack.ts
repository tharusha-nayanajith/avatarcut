import type { WebpackOverrideFn } from "@remotion/bundler";

// ESM .js suffixes in the sources resolve to TypeScript in both render engines.
export const webpackOverride: WebpackOverrideFn = (config) => ({
  ...config,
  resolve: {
    ...config.resolve,
    extensionAlias: { ...config.resolve?.extensionAlias, ".js": [".tsx", ".ts", ".js"] },
  },
});
