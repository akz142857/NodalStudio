"""Select full CI unless GitHub proves an equivalent successful run.

Use GitHub-owned run metadata, never a PR's uploaded files or cache. A PR
actually tests refs/pull/N/merge, not its head. Bind that merge's *two*
parents and tree to the protected branch before accepting the result.
"""
import argparse
import json
import os
import re
import subprocess
from datetime import datetime, timezone, timedelta
from pathlib import Path

JOBS = {"acceptance-runner", "frontend", "rust", "rust-checks", "rust-tests", "windows-fs", "desktop-build",
        "postgres-integration", "mysql-integration", "cloud-integration"}
WINDOWS_JOBS = {"windows-scope", "frontend", "windows-rust", "windows-package", "windows"}
SHA = r"[0-9a-f]{40}"
MAX_AGE = timedelta(hours=24)


def api(path):
    return json.loads(subprocess.check_output(
        ["gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"],
        timeout=20, text=True,
    ))


def eligible(run, repo, event, head, now, workflow):
    if type(run["id"]) is not int or run["id"] <= 0 or not isinstance(run["created_at"], str):
        return False
    age = now - datetime.fromisoformat(run["created_at"].replace("Z", "+00:00"))
    return (timedelta(0) <= age <= MAX_AGE
            and run["event"] == event and run["head_sha"] == head
            and run["repository"]["full_name"] == repo
            and run["head_repository"]["full_name"] == repo
            and run["path"] == f".github/workflows/{workflow}"
            and run["status"] == "completed" and run["conclusion"] == "success")


def complete(run_id, main, expected):
    page = api(f"actions/runs/{run_id}/jobs?filter=latest&per_page=100")
    jobs = page["jobs"]
    if page["total_count"] != len(jobs):
        return False
    if len(jobs) != len(expected) or {job["name"] for job in jobs} != expected:
        return False
    if any(job["status"] != "completed" or job["run_id"] != run_id for job in jobs):
        return False
    if all(job["conclusion"] == "success" for job in jobs):
        return True
    # Only a main push can itself have reused a verified PR. A green
    # workflow with skipped tests alone is never evidence.
    if not main or expected != JOBS:
        return False
    acceptance = next(job for job in jobs if job["name"] == "acceptance-runner")
    return (acceptance["conclusion"] == "success"
            and all(j["conclusion"] == "skipped" for j in jobs if j != acceptance)
            and any(s["name"] == "Record verified CI run" and s["conclusion"] == "success"
                    for s in acceptance["steps"]))


def proof(repo, commit, tag, now, windows):
    workflow = "windows-test.yml" if windows else "ci.yml"
    prefix = "Windows" if windows else "CI"
    if tag:
        event, head = "push", commit
    else:
        parents = subprocess.check_output(
            ["git", "show", "-s", "--format=%P", "HEAD"], text=True).split()
        if len(parents) != 2:
            return None
        base, head = parents
        event = "pull_request"
        # A change to the verification policy must itself pass full main CI.
        if subprocess.run(["git", "diff", "--quiet", base, commit, "--",
                           ".github", "Scripts/ci_scope.py"]).returncode:
            return None
        tree = subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], text=True).strip()
    runs = api(f"actions/workflows/{workflow}/runs?event={event}&head_sha={head}&per_page=10")
    for run in runs["workflow_runs"]:
        title = run["display_title"]
        if tag:
            if title != f"CI push refs/heads/main {commit}" or run["head_branch"] != "main":
                continue
        else:
            match = re.fullmatch(rf"{prefix} pull_request refs/pull/([0-9]+)/merge ({SHA})", title)
            if not match:
                continue
        if not eligible(run, repo, event, head, now, workflow):
            return None
        if not tag:
            merged = api(f"git/commits/{match[2]}")
            if (merged["sha"] != match[2] or merged["tree"]["sha"] != tree
                    or [p["sha"] for p in merged["parents"]] != [base, head]):
                return None
        expected = WINDOWS_JOBS if windows else JOBS
        return run["id"] if complete(run["id"], tag, expected) else None
    return None


def scope(event, ref, sha, repo, *, windows=False):
    if event != "push":
        return "full", ""
    if windows and ref != "refs/heads/main":
        return "full", ""
    if ref.startswith("refs/heads/") and ref != "refs/heads/main":
        return "quick", ""
    tag = re.fullmatch(r"refs/tags/v(\d+\.\d+\.\d+)", ref)
    if not tag and ref != "refs/heads/main":
        return "full", ""
    try:
        if subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip() != sha:
            return "full", ""
        evidence = proof(repo, sha, bool(tag), datetime.now(timezone.utc), windows)
        if evidence:
            return "reuse", str(evidence)
    except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError) as exc:
        print(f"Could not establish CI provenance ({type(exc).__name__}). Running full suite.")
    return "full", ""


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--windows", action="store_true")
    mode, evidence = scope(os.environ["GITHUB_EVENT_NAME"], os.environ["GITHUB_REF"],
                           os.environ["GITHUB_SHA"], os.environ["GITHUB_REPOSITORY"],
                           windows=parser.parse_args().windows)
    print(f"CI mode: {mode}. Prior run: {evidence or 'none'}")
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as f:
        print(f"mode={mode}\nevidence={evidence}", file=f)
