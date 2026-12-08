#!/usr/bin/env python3
"""Exercise native Codex history and exec/resume with an isolated profile and a loopback model.

Run explicitly: python3 Scripts/verify_native_codex.py [--benchmark]
Requires a local Codex CLI supporting thread/turns/list. No third-party Python dependencies.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time
import uuid


def millis(start):
    return round((time.perf_counter() - start) * 1000, 1)


class ResponsesFixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/responses":
            self.send_error(404)
            return
        self.rfile.read(int(self.headers["Content-Length"]))
        self.server.calls += 1
        n = self.server.calls
        text = f"fixture answer {n}"
        msg = {"id": f"msg_{n}", "type": "message", "role": "assistant", "status": "completed",
               "content": [{"type": "output_text", "text": text, "annotations": []}]}
        response = {"id": f"resp_{n}", "object": "response", "created_at": int(time.time()),
                    "status": "completed", "model": "fixture", "output": [msg],
                    "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}}
        events = [
            {"type": "response.created", "response": dict(response, status="in_progress", output=[])},
            {"type": "response.output_item.added", "output_index": 0, "item": dict(msg, status="in_progress", content=[])},
            {"type": "response.output_text.delta", "item_id": msg["id"], "output_index": 0, "content_index": 0, "delta": text},
            {"type": "response.output_item.done", "output_index": 0, "item": msg},
            {"type": "response.completed", "response": response},
        ]
        data = "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def setup(root, port):
    profile = root / "profile"
    cwd = root / "worktree" / "apps" / "frontend"
    profile.mkdir(parents=True)
    cwd.mkdir(parents=True)
    (profile / "config.toml").write_text(
        'model="fixture"\nmodel_provider="loopback"\ncheck_for_update_on_startup=false\n'
        '[analytics]\nenabled=false\n[model_providers.loopback]\nname="Fixture"\n'
        f'base_url="http://127.0.0.1:{port}/v1"\nwire_api="responses"\n'
        'supports_websockets=false\nrequires_openai_auth=false\n', encoding="utf-8")
    # Inherit only process-start essentials. No user profile, API keys or proxy credentials.
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT") if k in os.environ}
    env.update(HOME=str(root), USERPROFILE=str(root), CODEX_HOME=str(profile), NO_PROXY="127.0.0.1,localhost",
               HTTP_PROXY="http://127.0.0.1:9", HTTPS_PROXY="http://127.0.0.1:9", ALL_PROXY="http://127.0.0.1:9")
    return profile, cwd, env


@contextmanager
def process(command, cwd, env):
    with subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, encoding="utf-8", bufsize=1) as child:
        lines = queue.Queue()

        def collect():
            try:
                for line in child.stdout:
                    lines.put(line)
            finally:
                lines.put(None)

        thread = threading.Thread(target=collect, daemon=True)
        thread.start()

        def receive():
            line = lines.get(timeout=25)
            return json.loads(line) if line else None

        try:
            yield child, receive
        finally:
            if child.poll() is None:
                child.kill()
            child.wait(timeout=10)
            thread.join(timeout=5)


@contextmanager
def reader(executable, profile, env):
    with process([executable, "app-server", "--listen", "stdio://"], profile, env) as (child, receive):
        request_id = 0

        def send(message):
            child.stdin.write(json.dumps(message) + "\n")
            child.stdin.flush()

        def rpc(method, params):
            nonlocal request_id
            request_id += 1
            send({"id": request_id, "method": method, "params": params})
            while (reply := receive()) is not None:
                if reply.get("id") == request_id:
                    if "error" in reply:
                        raise RuntimeError(f"{method}: {reply['error']}")
                    return reply["result"]
            raise RuntimeError("Codex App Server closed its output")

        rpc("initialize", {"clientInfo": {"name": "nodal_verify", "version": "1", "title": "Nodal Studio test"},
                           "capabilities": {"experimentalApi": True}})
        send({"method": "initialized"})
        yield rpc


def list_page(rpc):
    return rpc("thread/list", {"limit": 50, "sortKey": "updated_at", "sortDirection": "desc", "modelProviders": [],
                               "sourceKinds": ["cli", "vscode", "exec", "appServer"]})["data"]


def history(rpc, ident):
    meta = rpc("thread/read", {"threadId": ident, "includeTurns": False})["thread"]
    assert meta["id"] == ident and not meta["turns"]
    page = rpc("thread/turns/list", {"threadId": ident, "limit": 12, "sortDirection": "desc", "itemsView": "summary"})
    return list(reversed(page["data"]))


def send(executable, cwd, env, prompt, ident=None):
    cmd = [executable, "exec"] + (["resume"] if ident else []) + ["--skip-git-repo-check", "--json"]
    cmd += ([ident] if ident else []) + [prompt]
    start = time.perf_counter()
    with process(cmd, cwd, env) as (child, receive):
        child.stdin.close()
        first = receive()
        latency = millis(start)
        assert first and first["type"] == "thread.started", first
        while receive() is not None:
            pass
        assert child.wait(timeout=10) == 0
        return first["thread_id"], latency


def roundtrip(executable, root, api):
    profile, cwd, env = setup(root, api.server_port)
    ident = None
    expected = []
    for index in range(1, 4):
        prompt = f"fixture question {index}"
        actual, _ = send(executable, cwd, env, prompt, ident)
        assert ident is None or actual == ident
        ident = actual
        expected.extend([prompt, f"fixture answer {index}"])
        snapshots = []
        for _ in range(2):
            with reader(executable, profile, env) as rpc:
                rows = list_page(rpc)
                assert len(rows) == 1 and rows[0]["id"] == ident and Path(rows[0]["cwd"]).resolve() == cwd
                snapshots.append(history(rpc, ident))
        assert snapshots[0] == snapshots[1]
        messages = [item for turn in snapshots[0] for item in turn["items"]]
        observed = [item["text"] if item["type"] == "agentMessage" else item["content"][0]["text"]
                    for item in messages if item["type"] in ("userMessage", "agentMessage")]
        assert observed == expected and api.calls == index
    print("Passed three real exec/resume turns, six chronological history reads and zero additional model requests.")


def seed(profile, cwd, count, turns):
    now = datetime.now(timezone.utc)
    directory = profile / "sessions" / now.strftime("%Y/%m/%d")
    directory.mkdir(parents=True, exist_ok=True)
    timestamp = now.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    for _ in range(count):
        ident = str(uuid.uuid4())
        file = directory / f"rollout-{now.strftime('%Y-%m-%dT%H-%M-%S')}-{ident}.jsonl"
        with file.open("w", encoding="utf-8") as out:
            def emit(kind, payload):
                out.write(json.dumps({"timestamp": timestamp, "type": kind, "payload": payload}) + "\n")
            emit("session_meta", {"id": ident, "cwd": str(cwd), "timestamp": timestamp, "originator": "codex_cli_rs",
                                  "cli_version": "0.173.0", "source": "cli", "model_provider": "loopback"})
            for number in range(turns):
                turn = str(uuid.uuid4())
                emit("event_msg", {"type": "task_started", "turn_id": turn, "collaboration_mode_kind": "default"})
                emit("turn_context", {"turn_id": turn, "cwd": str(cwd), "approval_policy": "never",
                                      "sandbox_policy": {"type": "read-only"}, "model": "fixture", "summary": "auto"})
                emit("event_msg", {"type": "user_message", "message": f"question {number}", "images": [],
                                   "local_images": [], "text_elements": []})
                emit("event_msg", {"type": "agent_message", "message": f"answer {number}", "phase": "final_answer"})
                emit("event_msg", {"type": "task_complete", "turn_id": turn, "last_agent_message": f"answer {number}"})


def benchmark(executable, root, api):
    for name, rows, turns in [("empty", 0, 0), ("1000-summaries", 1000, 1), ("long-200-turns", 1, 200)]:
        profile, cwd, env = setup(root / name, api.server_port)
        seed(profile, cwd, rows, turns)
        start = time.perf_counter()
        with reader(executable, profile, env) as rpc:
            summaries = list_page(rpc)
            first_list = millis(start)
        assert len(summaries) == min(rows, 50)
        ident = summaries[0]["id"] if summaries else None
        calls = api.calls
        _, first_event = send(executable, cwd, env, "benchmark", ident)
        start = time.perf_counter()
        with reader(executable, profile, env) as rpc:
            if not ident:
                ident = list_page(rpc)[0]["id"]
            assert history(rpc, ident)
            first_history = millis(start)
        assert api.calls == calls + 1
        print(f"{name}: cold discovery {first_list} ms, cold history {first_history} ms, send to first CLI event {first_event} ms")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--benchmark", action="store_true")
    args = parser.parse_args()
    executable = shutil.which("codex")
    if not executable:
        parser.error("Codex was not found on PATH")
    with tempfile.TemporaryDirectory(prefix="nodal-codex-check-") as scratch, ThreadingHTTPServer(("127.0.0.1", 0), ResponsesFixture) as api:
        api.calls = 0
        threading.Thread(target=api.serve_forever, daemon=True).start()
        try:
            root = Path(scratch).resolve()
            roundtrip(executable, root / "roundtrip", api)
            if args.benchmark:
                benchmark(executable, root / "bench", api)
        finally:
            api.shutdown()


if __name__ == "__main__":
    main()
