import { mergeConfig } from "vite";
import base from "./vite.config";

export default mergeConfig(base, { build: {
  outDir: "dist/lead-stress",
  rolldownOptions: { input: "lead-stress.html" },
} });
