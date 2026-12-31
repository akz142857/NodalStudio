"""Check cross-tab tiling in Chromium against disposable PTYs, including loopback SSH.

Run with Python Playwright (Chromium installed), Node/pnpm dependencies and OpenSSH.
Use e.g. `python Scripts/fixtures/terminal-continuity/check.py mixed-4` to select a
case. With no arguments, all nine cases run. This exercises the real React/xterm
components and shell processes. The test bridge replaces Tauri transport/cleanup.
"""
import fcntl
import getpass
import os
from pathlib import Path
import re
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile
import termios
import time
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
FRONTEND = HERE.parents[2] / "apps/frontend"
BUILD = """
import { build } from 'vite';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
const entry = resolve('src/__terminal_fixture.jsx');
await build({
  logLevel: 'error',
  plugins: [{ name: 'fixture', enforce: 'pre',
    resolveId(id) { if (id === entry) return entry },
    load(id) { if (id === entry) return readFileSync(process.argv[1], 'utf8') }
  }],
  build: { outDir: process.argv[2], cssCodeSplit: false,
    rollupOptions: { input: entry, output: { entryFileNames: 'start.js' } } }
});
"""


def setup(root):
    # Interactive /bin/sh emits actual process IDs and OSC 133 history markers.
    (root / "profile").write_text(r"""
PS1=$(printf '\033]133;A\007$ ')
probe() {
  printf '\033]133;C;cmd=probe%%20%s\007' "$1"
  printf 'PROBE-%s-PID-%s-END\n' "$1" "$$"
  printf '\033]133;D;0\007'
}
printf 'READY-%s-END\n' "$$"
""")
    login = root / "login"
    login.write_text(f"""#!/bin/sh
cd {root} || exit 1
exec /usr/bin/env -i HOME={root} ENV={root}/profile PATH=/usr/bin:/bin TERM=xterm-256color /bin/sh -i
""")
    login.chmod(0o700)
    for key in ("host", "client"):
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", root / key], check=True)
    (root / "known").write_text("fixture " + (root / "host.pub").read_text())
    config = root / "sshd_config"
    config.write_text(f"""HostKey {root}/host
AuthorizedKeysFile {root}/client.pub
ForceCommand {login}
UsePAM no
StrictModes no
PermitUserRC no
PasswordAuthentication no
KbdInteractiveAuthentication no
DisableForwarding yes
LogLevel ERROR
PidFile {root}/pid
""")
    sshd = shutil.which("sshd") or "/usr/sbin/sshd"
    proxy = [sshd, "-i", "-e", "-f", str(config)]
    if sys.platform == "darwin":
        helper = HERE.parent / "ssh-screenshot/check.py"
        proxy = [sys.executable, str(helper), "--darwin-proxy", sshd, str(config)]
    return ["ssh", "-tt", "-F", "/dev/null", "-oIdentitiesOnly=yes", "-oIdentityAgent=none",
            "-i", root / "client", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
            f"-oUserKnownHostsFile={root}/known", "-oGlobalKnownHostsFile=/dev/null",
            f"-oProxyCommand={shlex.join(proxy)}", "--", f"{getpass.getuser()}@fixture"]


class Session:
    def __init__(self, root, remote, ssh, index):
        self.fd, slave = os.openpty()
        self.remote = remote
        self.output = b""
        self.keys = b""
        self.expected = f"probe a{index}\rprobe b{index}\r".encode() if index >= 0 else b""
        self.closed = False
        os.set_blocking(self.fd, False)
        self.resize(90, 24)
        try:
            self.proc = subprocess.Popen(ssh if remote else [root / "login"], cwd=root,
                                         stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
                                         env={"HOME": str(root), "PATH": "/usr/bin:/bin", "TERM": "xterm-256color"})
        finally:
            os.close(slave)

    def resize(self, cols, rows):
        if not self.closed:
            fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def write(self, data):
        chunk = bytes(data)
        if not self.expected.startswith(self.keys + chunk):
            raise ValueError(f"Unexpected fixture input {chunk!r}")
        self.keys += chunk
        os.write(self.fd, chunk)

    def pump(self, page, sid):
        if self.closed:
            return
        try:
            chunk = os.read(self.fd, 65536)
        except BlockingIOError:
            return
        if not chunk:
            raise RuntimeError(f"Early exit of {sid}: {self.output[-200:]!r}")
        self.output += chunk
        page.evaluate("([sid, data]) => window.feed(sid, data)", [sid, list(chunk)])

    def close(self):
        if self.closed:
            return
        self.closed = True
        # Let the shell quit gracefully so sshd reaps the remote process.
        try:
            os.write(self.fd, b"\x15\x04")
            self.proc.wait(timeout=3)
        except (OSError, subprocess.TimeoutExpired):
            self.proc.kill()
            self.proc.wait(timeout=3)
        finally:
            os.close(self.fd)


def serve(route, bundle):
    url = urlparse(route.request.url)
    if url.hostname != "localhost":
        return route.abort()
    if url.path == "/":
        styles = sorted(bundle.rglob("*.css"))
        assert styles, "No workspace stylesheet in the production bundle"
        css = "".join(f'<link rel="stylesheet" href="/{f.relative_to(bundle)}">' for f in styles)
        return route.fulfill(content_type="text/html", body='<!doctype html><meta charset="utf-8">'
                             + css + '<div id="root" style="height:100%"></div><script type="module" src="/start.js"></script>')
    file = (bundle / url.path.lstrip("/")).resolve()
    return route.fulfill(path=file) if file.is_relative_to(bundle) and file.is_file() else route.abort()


def check(browser, root, ssh, count, mode):
    started = time.monotonic()
    page = browser.new_page(viewport={"width": 1700, "height": 1000})
    page.set_default_timeout(5000)
    sessions = {}
    errors = []

    stops = []

    def stop(sid):
        stops.append(sid)
        sessions[sid].close()

    def spawn(remote):
        sid = str(len(sessions) + 1)
        sessions[sid] = Session(root, remote, ssh, len(sessions) - int(mode == "ssh"))
        return sid

    def wait(predicate, what):
        end = time.monotonic() + 9
        while time.monotonic() < end:
            page.wait_for_timeout(15)
            for sid, session in list(sessions.items()):
                session.pump(page, sid)
            if errors:
                raise RuntimeError(str(errors[0]))
            if predicate():
                return
        raise TimeoutError(f"{what}: {[(id, s.keys, s.output[-150:]) for id, s in sessions.items()]}")

    page.route("**/*", lambda route: serve(route, root / "bundle"))
    page.on("pageerror", lambda error: errors.append(error))
    page.expose_function("startPty", spawn)
    page.expose_function("writePty", lambda sid, data: sessions[sid].write(data))
    page.expose_function("resizePty", lambda sid, cols, rows: sessions[sid].resize(cols, rows))
    page.expose_function("endPty", stop)
    history = page.locator(".terminal-command-history-label")
    boxes = page.locator(".terminal-split-pane-box:visible")
    tracked = []
    try:
        page.goto("http://localhost/")
        wait(lambda: "1" in sessions and b"-END" in sessions["1"].output, "initial shell")
        for i in range(count):
            remote = mode == "ssh" or (mode == "mixed" and i % 2 == 1)
            if remote:
                page.locator(".ops-host-row").first.hover()
                page.locator(".ops-host-new-session").first.click()
            elif i:
                page.get_by_role("button", name="New Terminal", exact=True).click()
            sid = str(i + 1 + int(mode == "ssh"))
            wait(lambda: sid in sessions and b"-END" in sessions[sid].output, "shell ready")
            if mode == "ssh" and i == 0:
                page.locator(".terminal-tab-close").first.click()
                wait(lambda: sessions["1"].closed, "starter released")
            session = sessions[sid]
            assert session.remote == remote
            pid = int(re.search(rb"READY-(\d+)-END", session.output).group(1))
            pane = boxes.first.get_attribute("data-pane-id")
            tracked.append((sid, pane, pid, session.proc.pid))
            boxes.first.locator(".terminal-xterm-host").click()
            page.keyboard.type(f"probe a{i}")
            page.keyboard.press("Enter")
            first = f"PROBE-a{i}-PID-{pid}-END".encode()
            wait(lambda: first in session.output and f"probe a{i}" in history.all_text_contents(), "first probe")
            page.keyboard.type(f"probe b{i}")
            wait(lambda: session.keys.endswith(f"probe b{i}".encode()), "partial line")
        assert len({item[2] for item in tracked}) == count
        page.evaluate("window.before = [...document.querySelectorAll('.xterm')]")
        page.get_by_role("button", name="Tile Open Terminals into Grid").click()
        wait(lambda: boxes.count() == count and page.get_by_role("tab").count() == 1, "tiled")
        wait(lambda: page.evaluate(
            "document.activeElement.closest('[data-pane-id]')?.dataset.paneId"
        ) == tracked[-1][1], "keyboard focus is still in the original active pane")
        assert page.evaluate("before.length === document.querySelectorAll('.xterm').length && before.every(node => node.isConnected)")
        # A focused textarea alone is insufficient: opening details or resizing
        # must not obscure the shell that will receive the next Return.
        for width, height in [(960, 640), (1440, 850), (1700, 1000)]:
            page.set_viewport_size({"width": width, "height": height})
            page.wait_for_function("""id => {
                const focused = document.activeElement?.closest('[data-pane-id]');
                if (focused?.dataset.paneId !== id) return false;
                const details = document.querySelector('.terminal-session-details');
                const canvas = focused.closest('.terminal-split-canvas');
                if (!details || !canvas || getComputedStyle(canvas).position !== 'relative') return false;
                const host = focused.querySelector('.terminal-xterm-host');
                const r = host.getBoundingClientRect();
                const x = r.left + r.width / 2, y = r.top + r.height / 2;
                return r.width >= 120 && r.height >= 36
                    && r.right <= details.getBoundingClientRect().left + 1
                    && host.contains(document.elementFromPoint(x, y));
            }""", arg=tracked[-1][1])
        for i, (sid, pane, pid, transport) in enumerate(tracked):
            session = sessions[sid]
            assert not session.closed and session.proc.pid == transport and session.proc.poll() is None
            assert b"PROBE-b" not in session.output
            page.locator(f'[data-pane-id="{pane}"] .terminal-xterm-host').click()
            wait(lambda: f"probe a{i}" in history.all_text_contents(), "original history")
            page.keyboard.press("Enter")
            last = f"PROBE-b{i}-PID-{pid}-END".encode()
            wait(lambda: last in session.output and f"probe b{i}" in history.all_text_contents(), "second probe")
            assert session.keys == session.expected
        assert len(sessions) == count + int(mode == "ssh")
        page.locator(".terminal-tab-close").first.click()
        wait(lambda: all(sessions[sid].closed for sid, *_ in tracked), "all released")
        page.wait_for_timeout(50)
        assert sorted(stops) == sorted(sessions), (stops, list(sessions))
        for sid, _, pid, _ in tracked:
            assert sessions[sid].proc.poll() is not None
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                continue
            raise AssertionError(f"Shell {pid} still running")
        print(f"PASS {mode} x{count} ({time.monotonic()-started:.2f}s) · same xterm, original history, pending input, released shell IDs "
              + ",".join(str(item[2]) for item in tracked), flush=True)
    finally:
        page.close()
        for session in sessions.values():
            session.close()


if __name__ == "__main__":
    cases = {f"{mode}-{size}": (size, mode) for size in (2, 4, 16) for mode in ("local", "ssh", "mixed")}
    if set(sys.argv[1:]) - cases.keys() or not __debug__:
        sys.exit(f"Use a non-optimized interpreter and choose from: {', '.join(cases)}")
    with tempfile.TemporaryDirectory(prefix="nstile", dir="/tmp") as tmp, sync_playwright() as pw:
        root = Path(tmp).resolve()
        subprocess.run(["node", "--input-type=module", "-e", BUILD, HERE / "harness.jsx", root / "bundle"],
                       cwd=FRONTEND, check=True)
        ssh = setup(root)
        browser = pw.chromium.launch(headless=True)
        try:
            for name in sys.argv[1:] or cases:
                check(browser, root, ssh, *cases[name])
        finally:
            browser.close()
