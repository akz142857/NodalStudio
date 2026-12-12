// Run from the repository root. This preview uses synthetic records and an isolated browser profile.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve("apps/frontend");
const require = createRequire(resolve(root, "package.json"));
const { build } = await import(pathToFileURL(require.resolve("vite")));
const preview = resolve(root, "tmp-review-preview.tsx");
const dir = mkdtempSync(resolve(tmpdir(), "nodal-layout-"));
try {
  await build({
    root,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [{
      name: "local-preview",
      resolveId(id) { if (id === preview) return id; },
      load(id) { if (id === preview) return readFileSync(new URL("layout.tsx", import.meta.url), "utf8"); },
    }],
    build: {
      outDir: dir, emptyOutDir: false,
      lib: { entry: preview, formats: ["iife"], name: "Preview", fileName: () => "preview.js", cssFileName: "preview" },
    },
  });
  const file = resolve(dir, "index.html");
  writeFileSync(file, '<!doctype html><html><head><meta charset="utf-8"><title>incomplete</title><link rel="stylesheet" href="./preview.css"></head><body><div id="root"></div><script src="./preview.js"></script></body></html>');
  const output = execFileSync(process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
    "--headless", "--user-data-dir=" + resolve(dir, "profile"), "--disable-background-networking", "--disable-sync",
    "--disable-extensions", "--no-first-run", "--no-default-browser-check", "--dump-dom", pathToFileURL(file).href,
  ], { encoding: "utf8", timeout: 30000 });
  const result = JSON.parse(output.match(/<title>(.+?)<\/title>/)?.[1] ?? "null");
  console.log(JSON.stringify(result));
  if (result?.count !== 84 || result.issues.length) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
