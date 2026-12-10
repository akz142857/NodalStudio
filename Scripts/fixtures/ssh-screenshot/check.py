"""Exercise terminal SSH file reads and screenshot uploads against an isolated OpenSSH server."""
import getpass
import os
from pathlib import Path
import shlex
import shutil
import struct
import subprocess
import tempfile
import time
import zlib

REPO = Path(__file__).resolve().parents[3]


def executable(path, script):
    path.write_text("#!/bin/sh\nset -eu\n" + script)
    path.chmod(0o700)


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
    sshd = shutil.which("sshd") or "/usr/sbin/sshd"
    for key in ("host", "client"):
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", root / key], check=True)
    (root / "known").write_text("fixture " + (root / "host.pub").read_text())
    shell = shutil.which("tcsh") or "/bin/sh"
    # Force a long stdout banner and pass the exact app command through the login shell.
    executable(root / "login", f"""
export PATH={shlex.quote(str(root))}:/usr/bin:/bin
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
UsePAM no
StrictModes no
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowAgentForwarding no
AllowTcpForwarding no
LogLevel ERROR
PidFile {root}/pid
""")
    master = subprocess.Popen([
        "ssh", "-F", "/dev/null", "-oIdentitiesOnly=yes", "-oIdentityAgent=none",
        "-i", root / "client", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
        f"-oUserKnownHostsFile={root}/known", "-oGlobalKnownHostsFile=/dev/null",
        f"-oProxyCommand={shlex.quote(sshd)} -i -e -f {shlex.quote(str(config))}",
        "-S", root / "master", "-oControlMaster=auto", "-oControlPersist=no",
        "-N", "--", f"{getpass.getuser()}@fixture",
    ])
    try:
        for _ in range(200):
            if (root / "master").exists():
                break
            if master.poll() is not None:
                raise RuntimeError("SSH authentication failed")
            time.sleep(0.05)
        else:
            raise TimeoutError("SSH master did not start")
        print(f"OpenSSH authenticated. Remote login shell: {shell}. Banner: 20001 bytes.", flush=True)
        subprocess.run([
            "cargo", "test", "--locked", "-p", "nodalstudio-desktop", "--lib",
            "--", "--ignored", "--exact", "--test-threads=1",
            "terminal::remote_files::tests::reads_paths_over_an_existing_ssh_connection",
            "terminal::screenshot::tests::real_ssh_upload_and_offline_cleanup",
        ], cwd=REPO, env={**os.environ, "NODAL_TEST_SCREENSHOT_FIXTURE": str(root)}, check=True)
    finally:
        (root / "resume").touch()
        master.terminate()
        master.wait(timeout=5)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="nsimg", dir="/tmp") as directory:
        run(Path(directory))
