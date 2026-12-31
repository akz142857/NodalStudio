"""Exercise terminal SSH file reads, transfers and screenshot uploads against OpenSSH."""
import getpass
import os
from pathlib import Path
import shlex
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import zlib

REPO = Path(__file__).resolve().parents[3]


def executable(path, script):
    path.write_text("#!/bin/sh\nset -eu\n" + script)
    path.chmod(0o700)


def darwin_proxy(sshd, config):
    """Give macOS sshd -i a real peer address for its audit session."""
    # Close the ephemeral listener before starting sshd. Only the connected
    # pair owned by this fixture may carry the test session.
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        client = socket.create_connection(listener.getsockname())
        server, peer = listener.accept()
        if peer != client.getsockname():
            raise RuntimeError("Unexpected peer in local SSH fixture")
    with client, subprocess.Popen([sshd, "-i", "-e", "-f", config], stdin=server, stdout=server) as daemon:
        server.close()

        def forward_input():
            try:
                while data := os.read(0, 65536):
                    client.sendall(data)
                client.shutdown(socket.SHUT_WR)
            except OSError:
                # The master can close its connection during teardown.
                return

        threading.Thread(target=forward_input, daemon=True).start()
        try:
            while data := client.recv(65536):
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
        finally:
            client.close()
            if daemon.poll() is None:
                daemon.terminate()
        return daemon.wait(timeout=5)


def write_large_png(path):
    """A valid uncompressed grayscale PNG larger than the SSH channel window."""
    def chunk(kind, payload):
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload))

    width, height = 3072, 4096
    header = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    rows = bytes((width + 1) * height)
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) +
                     chunk(b"IDAT", zlib.compress(rows, level=0)) + chunk(b"IEND", b""))


def run(root):
    write_large_png(root / "large.png")
    worktree = root / "remote worktree '远程'"
    worktree.mkdir()
    (worktree / "README.md").write_text("# SSH worktree\n")
    changed = root / "terminal-changed-directory"
    sshd = shutil.which("sshd") or "/usr/sbin/sshd"
    for key in ("host", "client"):
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", root / key], check=True)
    (root / "known").write_text("fixture " + (root / "host.pub").read_text())
    shell = shutil.which("tcsh") or "/bin/sh"
    sftp_server = next(path for path in (
        shutil.which("sftp-server"), "/usr/libexec/sftp-server", "/usr/lib/openssh/sftp-server", "/usr/lib/ssh/sftp-server",
    ) if path and os.access(path, os.X_OK))
    # Force a long stdout banner and pass the exact app command through the login shell.
    executable(root / "login", f"""
export PATH={shlex.quote(str(root))}:/usr/bin:/bin
if test -n "${{SSH_TTY:-}}"; then
    export NODAL_FIXTURE_WORKTREE={shlex.quote(str(worktree))}
    export NODAL_FIXTURE_CHANGED={shlex.quote(str(changed))}
    touch {shlex.quote(str(root / "terminal-ready"))}
    exec /bin/sh -i
fi
if test "$SSH_ORIGINAL_COMMAND" = {shlex.quote(sftp_server)}; then
    exec {shlex.quote(sftp_server)}
fi
printf '%20000s\\n' banner
exec {shlex.quote(shell)} -c "$SSH_ORIGINAL_COMMAND"
""")
    # Only throttle the second upload. The real receiver still counts bytes and cleans up.
    executable(root / "cat", f"""
fixture={shlex.quote(str(root))}
if test -f "$fixture/slow"; then
    dd bs=64 count=1 2>/dev/null
    touch "$fixture/reading"
    n=0
    while test ! -f "$fixture/resume"; do
        n=$((n+1))
        test "$n" -lt 300 || exit 1
        sleep 0.1
    done
fi
exec /bin/cat "$@"
""")
    config = root / "sshd_config"
    config.write_text(f"""HostKey {root}/host
AuthorizedKeysFile {root}/client.pub
ForceCommand {root}/login
Subsystem sftp {sftp_server}
UsePAM no
StrictModes no
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowAgentForwarding no
AllowTcpForwarding local
PermitOpen 127.0.0.1:*
LogLevel ERROR
PidFile {root}/pid
""")
    proxy = [sshd, "-i", "-e", "-f", str(config)]
    if sys.platform == "darwin":
        proxy = [sys.executable, str(Path(__file__).resolve()), "--darwin-proxy", sshd, str(config)]
    ssh = [
        "ssh", "-F", "/dev/null", "-oIdentitiesOnly=yes", "-oIdentityAgent=none",
        "-i", root / "client", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
        f"-oUserKnownHostsFile={root}/known", "-oGlobalKnownHostsFile=/dev/null",
        f"-oProxyCommand={shlex.join(proxy)}",
        "-oControlMaster=auto", "-oControlPersist=no",
    ]
    target = f"{getpass.getuser()}@fixture"
    master = subprocess.Popen([
        *ssh, "-S", root / "master", "-tt", "--", target,
    ], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)
    command_only = None
    try:
        command_only = subprocess.Popen([*ssh, "-S", root / "command-only", "-N", "--", target])
        for _ in range(200):
            if all((root / name).exists() for name in ("master", "command-only", "terminal-ready")):
                break
            if master.poll() is not None or command_only.poll() is not None:
                raise RuntimeError("SSH authentication failed")
            time.sleep(0.05)
        else:
            raise TimeoutError("SSH master did not start")
        master.stdin.write(b'cd "$NODAL_FIXTURE_WORKTREE" && touch "$NODAL_FIXTURE_CHANGED"\n')
        master.stdin.flush()
        for _ in range(120):
            if changed.exists():
                break
            time.sleep(0.05)
        else:
            raise TimeoutError("The SSH terminal did not enter the worktree")
        print(f"OpenSSH authenticated. Remote login shell: {shell}. Banner: 20001 bytes.", flush=True)
        subprocess.run([
            "cargo", "test", "--locked", "-p", "nodalstudio-desktop", "--lib",
            "--", "--ignored", "--exact", "--test-threads=1",
            "terminal::session_forwards::tests::reuses_authenticated_master_and_cancels_only_its_own_listener",
            "terminal::remote_files::tests::reads_paths_over_an_existing_ssh_connection",
            "terminal::remote_transfer::copy::tests::transfers_files_and_folders_over_the_terminal_connection",
            "terminal::screenshot::tests::real_ssh_upload_and_offline_cleanup",
        ], cwd=REPO, env={**os.environ, "NODAL_TEST_SCREENSHOT_FIXTURE": str(root)}, check=True)
    finally:
        (root / "resume").touch()
        if command_only is not None:
            command_only.terminate()
        master.terminate()
        master.wait(timeout=5)
        if command_only is not None:
            command_only.wait(timeout=5)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--darwin-proxy"]:
        sys.exit(darwin_proxy(*sys.argv[2:]))
    with tempfile.TemporaryDirectory(prefix="nsimg", dir="/tmp") as directory:
        run(Path(directory))
