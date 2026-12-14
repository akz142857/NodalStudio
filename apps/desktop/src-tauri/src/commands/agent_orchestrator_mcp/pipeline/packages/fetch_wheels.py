"""Stage pinned wheels using macOS system TLS, then run isolated, offline pip."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlsplit

from pip._vendor.packaging.tags import sys_tags
from pip._vendor.packaging.utils import parse_wheel_filename


def fetch(url, limit):
    # No curl configuration files, redirects, credentials or alternate protocols.
    return subprocess.check_output([
        "/usr/bin/curl", "-q", "--fail", "--silent", "--show-error",
        "--proto", "=https", "--max-time", "45", "--max-filesize", str(limit),
        "--retry", "1", "--", url
    ], timeout=95)


def platform_wheel(filename):
    try:
        return bool(parse_wheel_filename(filename)[-1] & supported)
    except ValueError:
        return False


def stage(pin):
    fields = pin.split()
    name, version = fields[0].split("==")
    hashes = {part.split(":")[-1].lower() for part in fields[1:]}
    if any(digest in hashes for digest in cached):
        return
    release = json.loads(fetch(f"https://pypi.org/pypi/{name}/{version}/json", 4_194_304))
    for item in release["urls"]:
        if item["packagetype"] != "bdist_wheel" or item["digests"]["sha256"] not in hashes:
            continue
        filename = item["filename"]
        if not re.fullmatch(r"[a-zA-Z0-9_.+!-]+[.]whl", filename) or not platform_wheel(filename):
            continue
        url = item["url"]
        if urlsplit(url).netloc != "files.pythonhosted.org" or not url.startswith("https://files.pythonhosted.org/packages/"):
            raise ValueError("Unexpected wheel origin")
        content = fetch(url, 134_217_728)
        if hashlib.sha256(content).hexdigest() != item["digests"]["sha256"]:
            raise ValueError("Wheel digest mismatch")
        Path(filename).write_bytes(content)
        return
    raise ValueError(f"No compatible pinned wheel for {name}")


supported = set(sys_tags())
cached = {hashlib.sha256(path.read_bytes()).hexdigest()
          for path in Path(".").glob("*.whl") if platform_wheel(path.name)}
for requirement in Path("requirements.txt").read_text().splitlines():
    stage(requirement)
sys.exit(subprocess.call([sys.executable, "-I", "-m", "pip", *sys.argv[1:], "--no-index"]))
