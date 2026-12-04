import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('notices', Path(__file__).with_name('generate_third_party_notices.py'))
notices = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notices)

class NoticeTests(unittest.TestCase):
    def test_supplements_are_version_bound_and_digest_verified(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            text = b'upstream license text\n'
            (root/'LICENSE').write_bytes(text)
            entry = dict(ecosystem='cargo', name='fixture', version='1.0.0', file='LICENSE', url='https://example.org/commit/LICENSE', revision='commit', sha256=hashlib.sha256(text).hexdigest())
            (root/'manifest.json').write_text(json.dumps([entry]))
            self.assertIn(('cargo','fixture','1.0.0'), notices.load_supplements(root))
            (root/'LICENSE').write_text('tampered')
            with self.assertRaisesRegex(ValueError, 'checksum'):
                notices.load_supplements(root)

    def test_duplicate_and_escaping_paths_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            entry=dict(ecosystem='cargo',name='fixture',version='1',file='../LICENSE',url='https://example.org',revision='a',sha256='x')
            (root/'manifest.json').write_text(json.dumps([entry]))
            with self.assertRaisesRegex(ValueError, 'escapes'):
                notices.load_supplements(root)
            entry['file']='LICENSE'; entry['sha256']=hashlib.sha256(b'text').hexdigest()
            (root/'LICENSE').write_text('text')
            (root/'manifest.json').write_text(json.dumps([entry,entry]))
            with self.assertRaisesRegex(ValueError, 'Duplicate'):
                notices.load_supplements(root)

    def test_nonstandard_license_locations(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/'COPYRIGHT-RUST.txt').write_text('copyright and notices')
            (root/'AUTHORS').write_text('Permission is hereby granted, free of charge')
            self.assertEqual({name for name,_ in notices.texts(root)}, {'AUTHORS','COPYRIGHT-RUST.txt'})

    def test_repository_supplement_checksums(self):
        self.assertGreater(len(notices.load_supplements(notices.ROOT/'docs/legal/upstream')),40)

    def test_first_party_workspace_packages_are_skipped_while_recursing_deps(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            frontend = repo / 'apps' / 'frontend'
            workspace_pkg = repo / 'packages' / 'internal-lib'
            third_party = repo / 'node_modules' / 'third-party-dep'
            nested_dep = repo / 'node_modules' / 'nested-dep'

            frontend.mkdir(parents=True)
            workspace_pkg.mkdir(parents=True)
            third_party.mkdir(parents=True)
            nested_dep.mkdir(parents=True)

            (frontend / 'package.json').write_text(json.dumps({
                'name': '@nodalstudio/frontend',
                'version': '1.0.0',
                'dependencies': {
                    '@nodalstudio/internal-lib': 'workspace:*',
                    'third-party-dep': '1.2.3',
                },
            }))
            (workspace_pkg / 'package.json').write_text(json.dumps({
                'name': '@nodalstudio/internal-lib',
                'version': '1.0.0',
                'license': 'MIT',
                'dependencies': {
                    'nested-dep': '2.0.0',
                },
            }))
            (third_party / 'package.json').write_text(json.dumps({
                'name': 'third-party-dep',
                'version': '1.2.3',
                'license': 'MIT',
            }))
            (third_party / 'LICENSE').write_text('MIT third-party')
            (nested_dep / 'package.json').write_text(json.dumps({
                'name': 'nested-dep',
                'version': '2.0.0',
                'license': 'Apache-2.0',
            }))
            (nested_dep / 'LICENSE').write_text('Apache nested')

            link_dir = frontend / 'node_modules' / '@nodalstudio'
            link_dir.mkdir(parents=True)
            (link_dir / 'internal-lib').symlink_to(workspace_pkg)

            packages, missing = notices.collect_npm_packages(frontend, repo)
            self.assertEqual(missing, [])
            self.assertNotIn(('npm', '@nodalstudio/internal-lib', '1.0.0'), packages)
            self.assertIn(('npm', 'third-party-dep', '1.2.3'), packages)
            self.assertIn(('npm', 'nested-dep', '2.0.0'), packages)

if __name__ == '__main__': unittest.main()
