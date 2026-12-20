"""Check a stable GitHub release independently of its publication job."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

import github_update

ROOT = Path(__file__).resolve().parents[1]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify(directory, release, version, commit):
    tag = f"v{version}"
    notes = (ROOT / "docs/releases" / f"{tag}-release-notes.md").read_text()
    require(release["tag_name"] == tag and not release["draft"] and not release["prerelease"]
            and release["target_commitish"] == commit, "Release provenance mismatch")
    require(release["body"].replace("\r\n", "\n").strip() == notes.strip(), "Release notes differ")
    require(json.loads((ROOT / "apps/desktop/src-tauri/tauri.conf.json").read_text())["version"]
            == version, "Checkout version mismatch")
    prefix = f"Nodal-Studio_{version}_universal"
    archive, dmg = prefix + ".app.tar.gz", prefix + ".dmg"
    installer = f"Nodal-Studio_{version}_windows-x64-unsigned-setup.exe"
    names = {archive, archive + ".sig", dmg, installer, installer + ".sha256", "latest.json", "SHA256SUMS"}
    require(len(release["assets"]) == len(names) and {a["name"] for a in release["assets"]} == names,
            "Expected the complete stable release")
    hashes = {}
    for asset in release["assets"]:
        name = asset["name"]
        path = directory / name
        require(asset["state"] == "uploaded" and 0 < path.stat().st_size == asset["size"]
                <= github_update.MAX_BYTES, f"Invalid size or state for {name}")
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        hashes[name] = digest.hexdigest()
        require(asset["digest"] == "sha256:" + hashes[name], f"Bad digest for {name}")
    require((directory / "SHA256SUMS").read_text().splitlines() ==
            [f"{hashes[n]}  ./{n}" for n in [archive, dmg]], "Mac checksums differ")
    require((directory / (installer + ".sha256")).read_text().strip() ==
            f"{hashes[installer]}  {installer}", "Installer checksum differs")
    expected = github_update.manifest(directory / archive, directory / (archive + ".sig"),
                                      ROOT / "config/updater-public.key.pub", version, "universal", notes)
    feed = json.loads((directory / "latest.json").read_text())
    for key in ("version", "notes", "platforms"):
        require(feed[key] == expected[key], f"Updater {key} differs")


def main(tag):
    if not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
        return
    repo = github_update.REPOSITORY
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    # A tag push can race GitHub making the stable release visible.
    for delay in (0, 5, 15, 30, 60):
        time.sleep(delay)
        result = subprocess.run(["gh", "api", f"repos/{repo}/releases/tags/{tag}"],
                                stdout=subprocess.PIPE, text=True, timeout=30)
        if result.returncode == 0:
            release = json.loads(result.stdout)
            if not release["draft"]:
                break
    else:
        raise ValueError(f"Public release {tag} not found")
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(["gh", "release", "download", tag, "--repo", repo, "--dir", tmp],
                       check=True, timeout=480)
        verify(Path(tmp), release, tag[1:], commit)
    print(f"Verified {tag} assets, notes, signatures and architecture entries")


if __name__ == "__main__":
    main(sys.argv[1])
