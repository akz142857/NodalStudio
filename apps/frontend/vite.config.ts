import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@nodalstudio/agent-renderer/core": resolve(__dirname, "../../packages/agent-renderer/src/core.ts"),
      "@nodalstudio/agent-renderer/styles.css": resolve(__dirname, "../../packages/agent-renderer/src/agent-renderer.css"),
      "@nodalstudio/agent-renderer/tokens.css": resolve(__dirname, "../../packages/agent-renderer/src/tokens-default.css"),
      "@nodalstudio/agent-renderer": resolve(__dirname, "../../packages/agent-renderer/src/index.ts"),
      react: resolve(__dirname, "node_modules/react"),
      "react-dom": resolve(__dirname, "node_modules/react-dom"),
    },
  },
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
  test: {
    environment: "jsdom",
    setupFiles: "./src/test/setup.ts",
    testTimeout: 15_000,
  },
});
