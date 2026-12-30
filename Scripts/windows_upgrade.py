"""Plan Windows upgrade acceptance and check that both receipts belong to the build."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re

from ci_scope import api


def stable(version):
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError("Expected a stable product version")
    return tuple(map(int, version.split(".")))


def installer_name(version):
    return f"Nodal-Studio_{version}_windows-x64-unsigned-setup.exe"


def published_version(release):
    tag = release["tag_name"]
    if release["draft"] or release["prerelease"] or not tag.startswith("v"):
        raise ValueError("Expected a published stable baseline")
    stable(tag[1:])
    return tag[1:]


def has_installer(release, version):
    name = installer_name(version)
    assets = {a["name"] for a in release["assets"] if a["state"] == "uploaded" and a["size"] > 0}
    return {name, name + ".sha256"} <= assets


def versions(current, event, payload):
    target = stable(current)
    manual = event == "workflow_dispatch"
    if manual:
        inputs = payload["inputs"]
        requested = inputs["baseline_version"]
        if inputs["version"] != current or stable(requested) >= target:
            raise ValueError("Expected the checkout version and an older upgrade baseline")
    elif event != "workflow_run" or payload["workflow_run"]["path"] != ".github/workflows/windows-test.yml":
        raise ValueError("Unexpected package workflow")

    latest = api("releases/latest")
    baseline = published_version(latest)
    if stable(baseline) < target and has_installer(latest, baseline):
        if manual and requested != baseline:
            raise ValueError(f"Use the latest published Windows baseline {baseline}")
        return current, baseline
    if manual:
        # Historical rechecks and a Latest release without Windows need an explicit tag.
        release = api(f"releases/tags/v{requested}")
        if published_version(release) != requested or not has_installer(release, requested):
            raise ValueError("Missing published Windows baseline or checksum")
        return current, requested
    if stable(baseline) >= target:
        return None
    raise ValueError("Latest lacks Windows assets. Dispatch with a verified older version.")


def verify_package(directory, version, commit, baseline=None):
    def read(path):
        return json.loads((directory / path).read_text(encoding="utf-8-sig"))

    manifest = read("manifest.json")
    name = installer_name(version)
    if (manifest["sourceCommit"] != commit or manifest["sourceDirty"] is not False
            or manifest["version"] != version or manifest["installer"] != name
            or manifest["target"] != "x86_64-pc-windows-msvc" or manifest["signature"] != "NotSigned"
            or manifest["automaticUpdates"] is not False):
        raise ValueError("Unexpected Windows release provenance")
    digest = hashlib.sha256((directory / name).read_bytes()).hexdigest()
    checksum = (directory / (name + ".sha256")).read_text().strip()
    if manifest["sha256"] != digest or checksum != f"{digest}  {name}":
        raise ValueError("Unexpected installer or checksum")

    def check(folder, previous):
        receipt = read(f"{folder}/lifecycle.json")
        if (receipt["status"] != "passed" or receipt["installerSha256"] != digest
                or not re.fullmatch("[a-f0-9]{64}", receipt["installedApplicationSha256"])
                or not re.fullmatch("[a-f0-9]{64}", receipt["applicationBuildSha256"])
                or receipt["applicationBuildSha256"] != manifest["applicationSha256"]
                or receipt["upgradeFrom"] != previous or receipt["upgradeTo"] != version):
            raise ValueError(f"Invalid {folder} lifecycle receipt")
        return receipt["installedApplicationSha256"]

    installed = check("evidence", "")
    if baseline is not None and check("upgrade-evidence", baseline) != installed:
        raise ValueError("Clean installation and upgrade produced different binaries")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--verify", choices=["clean", "upgrade"])
    args = parser.parse_args()
    config = json.loads(Path("apps/desktop/src-tauri/tauri.conf.json").read_text())
    current = config["version"]
    if args.verify:
        baseline = os.environ["BASELINE_VERSION"] if args.verify == "upgrade" else None
        verify_package(Path(f"dist/releases/windows-{current}-test"), current,
                       os.environ["SOURCE_COMMIT"], baseline)
        return

    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    pair = versions(current, os.environ["GITHUB_EVENT_NAME"], event)
    if pair:
        version, baseline = pair
        print(f"Windows upgrade: {baseline} -> {version}")
        with Path(os.environ["GITHUB_OUTPUT"]).open("a") as out:
            print(f"version={version}\nbaseline={baseline}", file=out)
    else:
        print("No newer Windows release candidate. Skipping upgrade acceptance.")


if __name__ == "__main__":
    main()
