import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import verify_release_assets as assets


class AssetTests(unittest.TestCase):
    def test_reject_wrong_release_or_tampered_assets(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(assets, 'ROOT', Path(tmp)), \
                patch.object(assets.github_update, 'manifest') as manifest:
            base = Path(tmp)
            (base / 'docs/releases').mkdir(parents=True)
            (base / 'docs/releases/v1.2.3-release-notes.md').write_text('Notes')
            (base / 'apps/desktop/src-tauri').mkdir(parents=True)
            (base / 'apps/desktop/src-tauri/tauri.conf.json').write_text('{"version":"1.2.3"}')
            prefix = 'Nodal-Studio_1.2.3_universal'
            archive, dmg = prefix + '.app.tar.gz', prefix + '.dmg'
            exe = 'Nodal-Studio_1.2.3_windows-x64-unsigned-setup.exe'
            manifest.return_value = dict(version='1.2.3', notes='Notes', platforms={'darwin-aarch64': {}})
            checksum = hashlib.sha256(b'payload').hexdigest()
            files = {n: 'payload' for n in [archive, archive + '.sig', dmg, exe]}
            files['SHA256SUMS'] = ''.join(f'{checksum}  ./{name}\n' for name in [archive, dmg])
            files[exe + '.sha256'] = f'{checksum}  {exe}'
            files['latest.json'] = json.dumps(manifest.return_value)
            release = dict(tag_name='v1.2.3', draft=False, prerelease=False, target_commitish='abc',
                           body='Notes', assets=[])

            def write():
                release['assets'] = []
                for name, data in files.items():
                    (base / name).write_bytes(data.encode())
                    release['assets'].append(dict(name=name, size=len(data), state='uploaded',
                                                  digest='sha256:' + hashlib.sha256(data.encode()).hexdigest()))

            def verify():
                assets.verify(base, release, '1.2.3', 'abc')

            write()
            verify()
            manifest.assert_called_once()
            for key, value in [('target_commitish', 'def'), ('draft', True), ('body', 'other'), ('assets', [])]:
                with patch.dict(release, {key: value}), self.assertRaises(ValueError):
                    verify()
            (base / exe).write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, 'digest'):
                verify()
            for name, changed in [('latest.json', json.dumps(dict(manifest.return_value, platforms={}))),
                                  ('SHA256SUMS', 'incorrect'), (exe + '.sha256', 'incorrect')]:
                with patch.dict(files, {name: changed}), self.assertRaises(ValueError):
                    write()
                    verify()
