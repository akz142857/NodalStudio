import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import windows_upgrade as upgrade


class UpgradeTests(unittest.TestCase):
    def setUp(self):
        self.event = {"workflow_run": {"path": ".github/workflows/windows-test.yml"}}
        installer = "Nodal-Studio_1.9.9_windows-x64-unsigned-setup.exe"
        self.latest = dict(tag_name="v1.9.9", draft=False, prerelease=False,
                           assets=[dict(name=installer + suffix, size=300, state="uploaded")
                                   for suffix in ("", ".sha256")])

    def automatic(self, current="1.9.10"):
        with patch.object(upgrade, "api", return_value=self.latest) as api:
            result = upgrade.versions(current, "workflow_run", self.event)
            api.assert_called_once_with("releases/latest")
            return result

    def test_automatic_uses_latest_only_for_newer_versions(self):
        self.assertEqual(self.automatic(), ("1.9.10", "1.9.9"))
        self.assertIsNone(self.automatic("1.9.9"))
        self.assertIsNone(self.automatic("1.9.8"))

    def test_invalid_or_incomplete_baselines_fail(self):
        for field in (dict(draft=True), dict(prerelease=True), dict(tag_name="1.9.9"),
                      dict(tag_name="v1.9.9-beta"), dict(assets=self.latest["assets"][:1])):
            with self.subTest(field=field), patch.dict(self.latest, field), self.assertRaises(ValueError):
                self.automatic()
        for field in (dict(size=0), dict(state="pending")):
            with patch.dict(self.latest["assets"][0], field), self.assertRaises(ValueError):
                self.automatic()
        self.event["workflow_run"]["path"] = ".github/workflows/other.yml"
        with self.assertRaises(ValueError):
            self.automatic()

    def test_manual_dispatch_requires_previous_windows_release_and_checkout_version(self):
        def manual(version="1.9.10", baseline="1.9.9"):
            return upgrade.versions("1.9.10", "workflow_dispatch",
                                    {"inputs": dict(version=version, baseline_version=baseline)})
        with patch.object(upgrade, "api", return_value=self.latest):
            self.assertEqual(manual(), ("1.9.10", "1.9.9"))
            with self.assertRaisesRegex(ValueError, "latest published"):
                manual(baseline="1.9.7")
        missing = dict(self.latest, tag_name="v1.9.10", assets=[])
        with patch.object(upgrade, "api", side_effect=[missing, self.latest]) as api:
            self.assertEqual(manual(), ("1.9.10", "1.9.9"))
            api.assert_called_with("releases/tags/v1.9.9")
        with patch.object(upgrade, "api", side_effect=[missing, dict(self.latest, draft=True)]):
            with self.assertRaises(ValueError):
                manual()
        with self.assertRaises(ValueError):
            manual(version="1.9.11")
        for invalid in ("1.9.10", "2.0.0", "1.9.0\nversion=2", "1.8"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                manual(baseline=invalid)


class PackageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.sha = "a" * 40
        self.name = "Nodal-Studio_1.9.10_windows-x64-unsigned-setup.exe"
        self.installer = self.root / self.name
        self.installer.write_bytes(b"test installer")
        digest = hashlib.sha256(self.installer.read_bytes()).hexdigest()
        (self.root / (self.name + ".sha256")).write_text(f"{digest}  {self.name}\n")
        self.manifest = dict(version="1.9.10", sourceCommit=self.sha, sourceDirty=False,
                             installer=self.name, sha256=digest, applicationSha256="b" * 64,
                             target="x86_64-pc-windows-msvc", signature="NotSigned", automaticUpdates=False)
        self.clean = dict(status="passed", upgradeFrom="", upgradeTo="1.9.10", installerSha256=digest,
                          applicationBuildSha256="b" * 64, installedApplicationSha256="c" * 64)
        self.upgraded = dict(self.clean, upgradeFrom="1.9.9")

    def verify(self, after=True):
        for path, data in [("manifest.json", self.manifest), ("evidence/lifecycle.json", self.clean),
                           ("upgrade-evidence/lifecycle.json", self.upgraded)]:
            if not after and data is self.upgraded:
                continue
            dest = self.root / path
            dest.parent.mkdir(exist_ok=True)
            dest.write_text(json.dumps(data), encoding="utf-8-sig")
        upgrade.verify_package(self.root, "1.9.10", self.sha, "1.9.9" if after else None)

    def test_both_phases_require_the_same_installer_and_installed_binary(self):
        self.verify(after=False)
        self.verify()
        for record, change in [
            (self.manifest, dict(sourceCommit="d" * 40)), (self.manifest, dict(sourceDirty=True)),
            (self.manifest, dict(installer="other.exe")), (self.manifest, dict(automaticUpdates=True)),
            (self.clean, dict(upgradeFrom="1.9.9")), (self.clean, dict(installerSha256="e" * 64)),
            (self.upgraded, dict(upgradeFrom="1.9.8")), (self.upgraded, dict(upgradeTo="1.9.11")),
            (self.upgraded, dict(applicationBuildSha256="d" * 64)),
            (self.upgraded, dict(installedApplicationSha256="f" * 64)),
            (self.upgraded, dict(status="failed")),
        ]:
            with self.subTest(change=change), patch.dict(record, change), self.assertRaises(ValueError):
                self.verify()

    def test_payload_and_sidecar_are_checked_before_installing(self):
        self.installer.write_bytes(b"different installer")
        with self.assertRaises(ValueError):
            self.verify(after=False)
        self.installer.write_bytes(b"test installer")
        (self.root / (self.name + ".sha256")).write_text("incorrect")
        with self.assertRaises(ValueError):
            self.verify(after=False)
