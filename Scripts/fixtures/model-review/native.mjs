// Opt-in macOS acceptance. No production entry point imports this file.
import { randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

const root = resolve("apps/frontend");
const { createServer } = await import(pathToFileURL(join(root, "node_modules/vite/dist/node/index.js")));
const port = 16589;
const origin = "http://127.0.0.1:" + port;
const token = randomUUID();
const perf = process.argv.includes("--perf");
const tables = 1000;
const binary = resolve(process.argv[2]);
const compiled = readFileSync(binary);
if (!compiled.includes("com.claycosmos.nodalstudio.modelqa") || !compiled.includes("127.0.0.1:" + port)) {
  throw new Error("Build with the isolated acceptance identifier and devUrl first");
}
const home = mkdtempSync(join(tmpdir(), "nodal-review-"));
const containers = [];
const fixtures = new Map();
const docker = (args, input, env = {}) => execFileSync("docker", args, {
  input, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 45000,
}).trim();
async function database(kind) {
  const pg = kind === "postgreSql";
  const username = "fixture", database = "model_review_qa", password = randomUUID();
  const service = pg ? "5432" : "3306";
  const env = pg ? { POSTGRES_DB: database, POSTGRES_USER: "fixture_owner", POSTGRES_PASSWORD: randomUUID() }
    : { MYSQL_DATABASE: database, MYSQL_USER: username, MYSQL_PASSWORD: password, MYSQL_ROOT_PASSWORD: randomUUID() };
  const id = docker(["run", "--pull=never", "--rm", "-d", "-p", "127.0.0.1::" + service,
    ...Object.keys(env).flatMap(k => ["-e", k]), pg ? "postgres:17-alpine" : "mysql:8.4"], undefined, env);
  containers.push(id);
  const mappedPort = Number(docker(["port", id, service]).split(":").at(-1));
  const sql = input => pg
    ? docker(["exec", "-i", "-e", "PGPASSWORD", id, "psql", "-h", "127.0.0.1", "-v", "ON_ERROR_STOP=1", "-U", env.POSTGRES_USER, "-d", database], input, { PGPASSWORD: env.POSTGRES_PASSWORD })
    : docker(["exec", "-i", "-e", "MYSQL_PWD", id, "mysql", "--protocol=tcp", "-u", "root", database], input, { MYSQL_PWD: env.MYSQL_ROOT_PASSWORD });
  for (let n = 0; n < 90; n++) {
    try { sql("SELECT 1;"); break; } catch (error) { if (n === 89) throw error; await delay(500); }
  }
  // Only the fixture owner runs DDL. The desktop receives a SELECT-only role.
  if (pg) {
    sql("CREATE ROLE fixture LOGIN PASSWORD '" + password + "'; " +
      "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO fixture; " +
      "ALTER ROLE fixture SET default_transaction_read_only = on;");
  } else {
    sql("REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'fixture'@'%'; " +
      "GRANT SELECT ON model_review_qa.* TO 'fixture'@'%';");
  }
  return { input: { username, database, password, port: mappedPort }, sql };
}
async function prepare(kind) {
  const path = join(home, "model.sqlite");
  const { input, sql } = kind === "sqlite" ? {
    input: { username: "", database: "", password: "", port: 0, sqlite: { path } },
    sql(statement) {
      const db = new DatabaseSync(path);
      try { db.exec("BEGIN;" + statement + "COMMIT;"); } finally { db.close(); }
    },
  } : await database(kind);
  const orders = (value, owner) => "CREATE TABLE orders (id INTEGER PRIMARY KEY, owner_id INTEGER, total INTEGER DEFAULT "
    + value + ", CONSTRAINT fk_owner FOREIGN KEY (owner_id) REFERENCES " + owner + "(id));";
  const bulk = value => Array.from({length: tables}, (_, i) => "CREATE TABLE bench_" + i
    + " (id INTEGER PRIMARY KEY, " + ["a","b","c","d"].map(k => k + " INTEGER DEFAULT " + value).join(",") + ");").join("\n");
  sql(perf ? bulk(0) : "CREATE TABLE users (id INTEGER PRIMARY KEY); CREATE TABLE partners (id INTEGER PRIMARY KEY);" + orders(0, "users"));
  const replaceOrders = value => "DROP TABLE orders;" + orders(value, "partners") +
    "ALTER TABLE orders ADD COLUMN priority INTEGER;";
  const delta = perf ? Array.from({length: tables}, (_,i) => "DROP TABLE bench_" + i + ";").join("") + bulk(1)
    : replaceOrders(1);
  const steps = [delta, replaceOrders(2) + "ALTER TABLE orders ADD COLUMN plan_code VARCHAR(24);"];
  fixtures.set(kind, {
    config: { host: "127.0.0.1", displayName: kind + " fixture", databaseType: kind, sslMode: kind === "mySql" ? "require" : "disable",
      environment: "development", readOnlyLock: true, ...input },
    advance() {
      if (!steps.length) throw new Error("Unexpected fixture transition");
      sql(steps.shift());
    },
  });
}
let app, server, timeout;
try {
  for (const kind of perf ? ["sqlite"] : ["sqlite", "postgreSql", "mySql"]) await prepare(kind);
  console.log("Fixtures ready");
  const entry = join(root, "src", "native-check.js");
  const script = readFileSync(new URL("./webview.js", import.meta.url), "utf8");
  let initialized = false;
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  server = await createServer({
    root, logLevel: "error", server: { host: "127.0.0.1", port, strictPort: true, watch: null, hmr: false, cors: false },
    plugins: [{
      name: "native-model-review", enforce: "pre",
      resolveId(id) { if (id === "/src/native-check.js") return entry; },
      load(id) { if (id === entry) return "const endpoint = '/" + token + "';\n" + script; },
      transformIndexHtml: { order: "pre", handler(html) { return html.replace("/src/main.tsx", "/src/native-check.js"); } },
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (req.url !== "/" + token) return next();
          if (req.method !== "POST" || req.headers.origin !== origin || req.headers.host !== "127.0.0.1:" + port) {
            res.writeHead(403).end(); return;
          }
          try {
            let body = "";
            for await (const part of req) { body += part; if (body.length > 4096) throw new Error("Invalid event"); }
            const event = JSON.parse(body);
            let reply = {};
            if (event.type === "init" && !initialized) {
              initialized = true;
              reply = { perf, tables, inputs: Array.from(fixtures.values(), f => f.config) };
            } else if (event.type === "advance") fixtures.get(event.kind).advance();
            else {
              console.log(JSON.stringify(event));
              if (event.type === "pass" || event.type === "fail") finish(event.type === "pass");
            }
            res.setHeader("Cache-Control", "no-store");
            res.end(JSON.stringify(reply));
          } catch (err) {
            console.error(err.message);
            res.writeHead(500).end();
          }
        });
      },
    }],
  });
  await server.listen();
  app = spawn(binary, [], { cwd: home, stdio: "inherit", env: perf ? { ...process.env, HOME: home, CFFIXED_USER_HOME: home } : process.env });
  app.on("exit", code => { console.log("Desktop exited", code); finish(false); });
  timeout = setTimeout(() => { console.error("WebView timed out"); finish(false); }, 240_000);
  process.exitCode = await done ? 0 : 1;
} finally {
  clearTimeout(timeout);
  if (app?.exitCode === null && app.signalCode === null) {
    const stopped = new Promise(resolve => app.once("exit", resolve));
    app.kill();
    await stopped;
  }
  await server?.close();
  rmSync(home, { recursive: true, force: true });
  for (const id of containers) {
    try { docker(["stop", "--time", "2", id]); }
    catch { console.error("Failed to stop fixture", id); process.exitCode = 1; }
  }
}
