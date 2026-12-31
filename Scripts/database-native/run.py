"""macOS desktop QA. Uses a fresh local profile, real SQLite and production JS."""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[2]
ID = "com.claycosmos.nodalstudio.database-qa"
PORT = 16847
ORIGIN = f"http://127.0.0.1:{PORT}"


def build(folder):
    config = dict(identifier=ID, productName="Nodal Database QA", build=dict(devUrl=ORIGIN))
    env = dict(os.environ, TAURI_CONFIG=json.dumps(config, separators=(",", ":")))
    subprocess.run(["cargo", "build", "--locked", "-p", "nodalstudio-desktop", "--example",
                    "database_workbench_qa"], cwd=ROOT, env=env, check=True)
    target = Path(env.get("CARGO_TARGET_DIR", ROOT / "target"))
    return shutil.copy2(target / "debug/examples/database_workbench_qa", folder / "host")


def rss():
    # Keep only process IDs and resident KiB. WebKit renderers belong to launchd.
    rows = subprocess.check_output(["ps", "-axo", "pid=,rss=,comm="], text=True)
    web = {}
    all_rss = {}
    for line in rows.splitlines():
        fields = line.split(None, 2)
        if len(fields) != 3:
            continue
        pid, size, name = fields
        all_rss[int(pid)] = int(size)
        if name.split("/")[-1] == "com.apple.WebKit.WebContent":
            web[int(pid)] = int(size)
    return all_rss, web


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dist", type=Path, default=ROOT / "apps/frontend/dist")
    parser.add_argument("--cycles", type=int, default=300)
    parser.add_argument("--pace", type=int, default=300, help="idle milliseconds between tabs")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--network-engine", choices=("postgres", "mysql"))
    parser.add_argument("--network-port", type=int)
    parser.add_argument("--delayed-commit", action="store_true")
    args = parser.parse_args()
    if args.network_engine and not 1024 <= (args.network_port or 0) <= 65535:
        parser.error("Network mode requires a disposable container port")
    if sys.platform != "darwin" or not 1 <= args.cycles <= 10000 or not 0 <= args.pace <= 5000:
        parser.error("macOS required, 1–10000 cycles and 0–5000 ms pacing")
    dist = args.dist.resolve(strict=True)
    html = (dist / "index.html").read_text()
    entry = re.search(r'<script type="module"[^>]*src="(/assets/[^"]+\.js)"></script>', html)
    if not entry:
        parser.error("Build the production frontend first")
    with tempfile.TemporaryDirectory(prefix="nodal-native-") as tmp:
        root = Path(tmp)
        fixture = root / "orders.sqlite"
        with sqlite3.connect(fixture) as db:
            db.execute("CREATE TABLE orders(id INTEGER PRIMARY KEY, note TEXT NOT NULL)")
            db.executemany("INSERT INTO orders VALUES (?,?)", [(i, "seed-%04d" % i) for i in range(1, 101)])
        db.close()
        key = secrets.token_urlsafe(30)
        params = dict(path=str(fixture), cycles=args.cycles, pace=args.pace, key=key, entry=entry[1])
        driver_name = "driver.js"
        if args.network_engine:
            driver_name = "network.js"
            params.update(networkEngine=args.network_engine, networkPort=args.network_port, delayedCommit=args.delayed_commit,
                          networkPassword=os.environ["NODAL_QA_NETWORK_PASSWORD"])
        driver = "\n".join([
            "const qa = " + json.dumps(params) + ";",
            Path(__file__).with_name("common.js").read_text(),
            Path(__file__).with_name(driver_name).read_text(),
        ])
        page = html.replace(entry[0], '<script type="module" src="/driver.js"></script>')
        events, samples = [], []
        done = threading.Event()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.headers.get("Host") != ORIGIN[7:]:
                    return self.send_error(403)
                if self.path in ("/", "/index.html"):
                    data, mime = page.encode(), "text/html"
                elif self.path == "/driver.js":
                    data, mime = driver.encode(), "text/javascript"
                elif re.fullmatch(r"/assets/[\w.-]+", self.path):
                    path = dist / self.path[1:]
                    if not path.is_file() or path.is_symlink():
                        return self.send_error(404)
                    mime = {".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2",
                            ".webp": "image/webp", ".wasm": "application/wasm"}.get(path.suffix, "application/octet-stream")
                    data = path.read_bytes()
                else:
                    return self.send_error(404)
                self.send_response(200)
                self.send_header("Content-Type", mime)
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                if (self.path != "/event" or self.headers.get("Origin") != ORIGIN
                        or self.headers.get("X-Run") != key):
                    return self.send_error(403)
                size = int(self.headers.get("Content-Length", "0"))
                if not 1 <= size <= 8192:
                    return self.send_error(400)
                event = json.loads(self.rfile.read(size))
                events.append(dict(event, t=round(time.monotonic() - start, 3)))
                if event["stage"] != "cycle" or event["n"] % 25 == 0:
                    print(events[-1], flush=True)
                self.send_response(204)
                self.end_headers()
                if event["stage"] in ("done", "error"):
                    done.set()

        class Server(ThreadingHTTPServer):
            # Module preloads and the first status event can arrive in one burst.
            request_queue_size = 64

        with Server(("127.0.0.1", PORT), Handler) as server:
            host = build(root)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            _, existing = rss()
            env = dict(os.environ, HOME=tmp, CFFIXED_USER_HOME=tmp, NODAL_DATABASE_QA="1")
            start = time.monotonic()
            child = subprocess.Popen([host], cwd=root, env=env)
            print("Started isolated host", child.pid, flush=True)
            # Other WebKit windows may open or close concurrently. Keep the
            # tentative RSS series in memory until lifetime checks identify one
            # renderer. Do not discard early measurements on ambiguous startup.
            candidates = None
            tentative = []
            renderer = None
            try:
                while not done.wait(0.5):
                    if child.poll() is not None:
                        raise RuntimeError(f"Desktop exited {child.returncode}")
                    elapsed = round(time.monotonic() - start, 3)
                    if elapsed - (events[-1]["t"] if events else 0) > 45:
                        raise TimeoutError("No new native event in 45 seconds")
                    mem, web = rss()
                    fresh = web.keys() - existing.keys()
                    if events and events[0]["t"] <= elapsed:
                        candidates = fresh if candidates is None else candidates & fresh
                    tentative.append({pid: web[pid] for pid in fresh})
                    samples.append(dict(t=elapsed, host=mem.get(child.pid), web=None))
            finally:
                child.terminate()
                try:
                    child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
                server.shutdown()
                if candidates and not args.network_engine:
                    for _ in range(50):
                        exited = candidates - rss()[1].keys()
                        if exited:
                            if len(exited) == 1:
                                renderer = next(iter(exited))
                            break
                        time.sleep(.1)
                    if renderer is not None:
                        for sample, sizes in zip(samples, tentative):
                            sample["web"] = sizes.get(renderer)
                args.output.write_text(json.dumps(dict(events=events, samplesKiB=samples), indent=1))
            if not events or events[-1]["stage"] != "done":
                raise RuntimeError("Desktop workflow did not finish")
            if args.network_engine:
                # network.py independently checks the server after this host exits.
                return
            if [e["n"] for e in events if e["stage"] == "cycle"] != list(range(1, args.cycles + 1)):
                raise RuntimeError("Missing query cycle")
            with sqlite3.connect(fixture) as db:
                expected = [(1, "qa-committed-ui")] + [(i, "seed-%04d" % i) for i in range(2, 101)]
                if db.execute("SELECT id, note FROM orders ORDER BY id").fetchall() != expected:
                    raise RuntimeError("Unexpected committed rows")
            db.close()
            if renderer is None or not samples[-1]["web"]:
                raise RuntimeError("No unambiguous WebContent process")
            first = next(sample for sample in samples if sample["web"])
            if first["t"] > next(e["t"] for e in events if e["stage"] == "cycle") + 1:
                raise RuntimeError("Missing WebContent samples during warm-up")
            print("Verified file contents and WebContent lifetime", flush=True)


if __name__ == "__main__":
    run()
