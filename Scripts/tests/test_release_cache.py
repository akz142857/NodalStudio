import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import release_cache as cache


class ReleaseCacheTests(unittest.TestCase):
    def test_only_local_version_is_normalized(self):
        def key(local='1', external='2', checksum='ok', compiler='a'):
            lock = (f'[[package]]\nname = "app"\nversion = "{local}"\n'
                    f'[[package]]\nname = "app"\nversion = "{external}"\n'
                    f'source = "registry+example"\nchecksum = "{checksum}"\n')
            return cache.dependency_key(lock, {'app': local}, [compiler])

        self.assertEqual(key(), key(local='2'))
        self.assertNotEqual(key(), key(external='1'))
        self.assertNotEqual(key(), key(checksum='different'))
        self.assertNotEqual(key(), key(compiler='b'))

    def test_workspace_cleanup_never_targets_real_bundle(self):
        with patch('subprocess.run') as run:
            cache.clean_workspace(['aarch64-apple-darwin', 'x86_64-apple-darwin'], {})
        args = run.call_args.args[0]
        self.assertIn('--workspace', args)
        self.assertIn('--release', args)
        self.assertEqual(args.count('--target'), 2)
        self.assertNotEqual(args[args.index('--target-dir') + 1], 'target')
        self.assertTrue(run.call_args.kwargs['check'])

    @unittest.skipUnless(os.name == 'posix', 'macOS cache')
    def test_failure_keeps_exit_code_and_cleans_before_and_after(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(cache, 'cache_key', return_value='key'), \
                patch.object(cache, 'clean_workspace') as clean, patch('subprocess.call', return_value=7) as call:
            root = Path(tmp)
            (root / 'key').mkdir(mode=0o700)
            (root / 'key/release').mkdir()
            self.assertEqual(cache.run_macos(['build'], root), 7)
            self.assertEqual(clean.call_count, 2)
            self.assertEqual(call.call_args.kwargs['env']['CARGO_BUILD_BUILD_DIR'], str(root / 'key'))

    @unittest.skipUnless(os.name == 'posix', 'macOS cache')
    def test_refuse_shared_or_redirected_cache(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(cache, 'cache_key', return_value='key'), \
                patch('subprocess.call') as call:
            root = Path(tmp)
            (root / 'key').symlink_to(root)
            with self.assertRaises(RuntimeError):
                cache.run_macos(['build'], root)
            root.chmod(0o755)
            with self.assertRaises(RuntimeError):
                cache.run_macos(['build'], root)
            call.assert_not_called()
