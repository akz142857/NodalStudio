"""Private macOS build intermediates and a common Cargo dependency cache key."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def dependency_key(lock, workspace, toolchain):
    # Only ignore the version line on workspace packages. Do not erase
    # registry versions, checksums, dependency edges or external path entries.
    def normalize(match):
        name, version = match.groups()
        if workspace.get(name) == version:
            return match[0].replace(f'version = "{version}"', 'version = "workspace"')
        return match[0]

    lock = re.sub(r'\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"\n(?!source = )',
                  normalize, lock)
    return hashlib.sha256(json.dumps([lock, toolchain]).encode()).hexdigest()


def cache_key():
    meta = json.loads(output("cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"))
    workspace = {p["name"]: p["version"] for p in meta["packages"] if p["id"] in meta["workspace_members"]}
    tools = [output("rustc", "-vV"), output("cargo", "-V"), platform.system(), platform.machine()]
    if sys.platform == "darwin":
        tools += [output("xcodebuild", "-version"), output("xcrun", "--show-sdk-path"),
                  output("xcrun", "--show-sdk-build-version")]
    else:
        tools.append(os.getenv("ImageVersion"))
    tools += [os.getenv(key) for key in ("RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "SDKROOT",
                                         "MACOSX_DEPLOYMENT_TARGET", "CC", "CXX", "CFLAGS", "CXXFLAGS")]
    return dependency_key(Path("Cargo.lock").read_text(), workspace, tools)


def clean_workspace(targets, env):
    # Keep the final target directory (including the bundle) out of cargo clean.
    with tempfile.TemporaryDirectory() as scratch:
        subprocess.run(["cargo", "clean", "--locked", "--offline", "--workspace", "--release",
                        "--target-dir", scratch, *[arg for t in targets for arg in ("--target", t)]],
                       check=True, env=env)


def private_directory(root):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = root.lstat()
    if root.is_symlink() or not root.is_dir() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("Expected a private release cache owned by the current user")


def run_macos(command, root):
    import fcntl
    private_directory(root)
    key = cache_key()
    directory = root / key
    # A lock covers both architecture builds, including cleanup. Never share
    # a writable Cargo directory with another release in progress.
    with os.fdopen(os.open(root / "lock", os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        private_directory(directory)
        env = dict(os.environ, CARGO_BUILD_BUILD_DIR=str(directory))
        targets = ["aarch64-apple-darwin", "x86_64-apple-darwin"]
        if any(directory.iterdir()):
            clean_workspace(targets, env)
        try:
            return subprocess.call(command, env=env)
        finally:
            if any(directory.iterdir()):
                clean_workspace(targets, env)


if __name__ == "__main__":
    if sys.argv[1:] == ["key"]:
        print(cache_key())
    elif sys.argv[1:] == ["clean-windows"]:
        clean_workspace(["x86_64-pc-windows-msvc"], os.environ)
    elif sys.argv[1:2] == ["macos"] and sys.platform == "darwin":
        sys.exit(run_macos(sys.argv[2:], Path.home() / "Library/Caches/com.claycosmos.nodalstudio.release-v1"))
    else:
        sys.exit("Expected key, clean-windows, or macos COMMAND ...")
