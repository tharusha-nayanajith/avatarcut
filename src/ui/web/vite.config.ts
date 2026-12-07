import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// Lives next to the web app so vitest, which reads the repo-root vite config, is not affected.
const here = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: here,
  base: "/",
  oxc: { jsx: { runtime: "automatic" } },
  build: { outDir: fileURLToPath(new URL("../../../out/ui", import.meta.url)), emptyOutDir: true },
  server: {
    port: 5178,
    proxy: {
      "/api": { target: "http://127.0.0.1:4178", changeOrigin: true },
      "/media": { target: "http://127.0.0.1:4178", changeOrigin: true },
    },
  },
});
