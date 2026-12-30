from datetime import datetime, timezone, timedelta
import os
from pathlib import Path
import re
import subprocess
import sys
import textwrap
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ci_scope as ci


class ScopeTests(unittest.TestCase):
    def setUp(self):
        self.repo = 'example/repository'
        self.sha = 'a' * 40
        self.base = 'b' * 40
        self.head = 'c' * 40
        self.tested = 'd' * 40
        self.tree = 'e' * 40
        self.run = dict(id=123, event='pull_request', status='completed', conclusion='success',
                        created_at=datetime.now(timezone.utc).isoformat(), path='.github/workflows/ci.yml',
                        repository=dict(full_name=self.repo), head_repository=dict(full_name=self.repo),
                        display_title=f"CI pull_request refs/pull/66/merge {self.tested}", head_sha=self.head)
        self.merge = dict(sha=self.tested, tree=dict(sha=self.tree),
                          parents=[dict(sha=self.base), dict(sha=self.head)])
        self.jobs = [dict(name=n, run_id=123, status='completed', conclusion='success', steps=[]) for n in sorted(ci.JOBS)]
        self.responses = {
            f'git/commits/{self.tested}': self.merge,
            'actions/runs/123/jobs?filter=latest&per_page=100': dict(total_count=len(self.jobs), jobs=self.jobs),
            f'actions/workflows/ci.yml/runs?event=pull_request&head_sha={self.head}&per_page=10':
                dict(workflow_runs=[self.run]),
        }

    def decide(self, event='push', ref='refs/heads/main', changed=False, windows=False):
        with patch.object(ci, 'api', side_effect=lambda p: self.responses[p]), \
                patch('subprocess.check_output', side_effect=[self.sha, f'{self.base} {self.head}', self.tree]), \
                patch('subprocess.run', return_value=subprocess.CompletedProcess([], int(changed))):
            return ci.scope(event, ref, self.sha, self.repo, windows=windows)

    def windows_proof(self):
        self.run.update(path='.github/workflows/windows-test.yml',
                        display_title=f'Windows pull_request refs/pull/66/merge {self.tested}')
        query = f'actions/workflows/windows-test.yml/runs?event=pull_request&head_sha={self.head}&per_page=10'
        self.responses[query] = dict(workflow_runs=[self.run])
        self.jobs[:] = [dict(name=name, run_id=123, status='completed', conclusion='success')
                        for name in sorted(ci.WINDOWS_JOBS)]
        self.responses['actions/runs/123/jobs?filter=latest&per_page=100']['total_count'] = len(self.jobs)

    def test_windows_reuses_only_complete_same_tree_pr_on_main(self):
        self.windows_proof()
        self.assertEqual(self.decide(windows=True), ('reuse', '123'))
        self.assertEqual(self.decide(), ('full', ''))
        self.assertEqual(self.decide(windows=True, changed=True), ('full', ''))
        for event in ['pull_request', 'merge_group', 'workflow_dispatch']:
            self.assertEqual(self.decide(event=event, windows=True), ('full', ''))
        for ref in ['refs/heads/codex/windows-test', 'refs/tags/v1.9.16']:
            self.assertEqual(self.decide(ref=ref, windows=True), ('full', ''))
        for job in self.jobs:
            for result in ('skipped', 'failure', 'cancelled', None):
                with self.subTest(name=job['name'], result=result), patch.dict(job, conclusion=result):
                    self.assertEqual(self.decide(windows=True), ('full', ''))
        with patch.dict(self.jobs[0], run_id=999):
            self.assertEqual(self.decide(windows=True), ('full', ''))
        self.jobs.pop()
        self.assertEqual(self.decide(windows=True), ('full', ''))

    def test_windows_rejects_wrong_workflow_parent_tree_or_repository(self):
        self.windows_proof()
        for data, update in [
            (self.run, dict(path='.github/workflows/ci.yml')),
            (self.run, dict(display_title=f'CI pull_request refs/pull/66/merge {self.tested}')),
            (self.run, dict(head_repository=dict(full_name='fork/repository'))),
            (self.run, dict(created_at=(datetime.now(timezone.utc) - timedelta(hours=25)).isoformat())),
            (self.merge, dict(tree=dict(sha=self.base))),
            (self.merge, dict(parents=list(reversed(self.merge['parents'])))),
        ]:
            with self.subTest(update=update), patch.dict(data, update):
                self.assertEqual(self.decide(windows=True), ('full', ''))
        with patch.dict(self.responses) as responses:
            responses.clear()
            self.assertEqual(self.decide(windows=True), ('full', ''))

    def test_malformed_run_metadata_falls_back_to_full_validation(self):
        for windows in (False, True):
            if windows:
                self.windows_proof()
            for invalid in (dict(created_at=None), dict(created_at='invalid'),
                            dict(id=True), dict(id=0), dict(id='123')):
                with self.subTest(windows=windows, invalid=invalid), patch.dict(self.run, invalid):
                    self.assertEqual(self.decide(windows=windows), ('full', ''))

    def test_required_job_sets_match_workflows(self):
        workflows = Path(__file__).resolve().parents[2] / '.github/workflows'
        for filename, expected in [('ci.yml', ci.JOBS), ('windows-test.yml', ci.WINDOWS_JOBS)]:
            jobs = (workflows / filename).read_text().split('\njobs:\n', 1)[1]
            self.assertEqual(set(re.findall(r'^  ([\w-]+):$', jobs, re.MULTILINE)), expected)

    @unittest.skipUnless(os.name == 'posix', 'Ubuntu workflow gate')
    def test_windows_final_gate_requires_a_fresh_package_even_on_reuse(self):
        path = Path(__file__).resolve().parents[2] / '.github/workflows/windows-test.yml'
        gate = path.read_text().split('\n  windows:\n', 1)[1].split('run: |\n', 1)[1]

        def passes(**values):
            env = dict(SCOPE='success', PACKAGE='success', MODE='reuse', FRONTEND='skipped',
                       RUST='skipped', GITHUB_EVENT_NAME='push', GITHUB_REF='refs/heads/main')
            env.update(values)
            return subprocess.run(['bash', '-c', textwrap.dedent(gate)], env=env).returncode == 0

        self.assertTrue(passes())
        self.assertTrue(passes(MODE='full', FRONTEND='success', RUST='success', GITHUB_EVENT_NAME='pull_request'))
        for invalid in [dict(SCOPE='failure'), dict(PACKAGE='skipped'), dict(PACKAGE='failure'),
                        dict(RUST='cancelled'), dict(FRONTEND='failure'), dict(MODE='full'),
                        dict(MODE=''), dict(GITHUB_EVENT_NAME='pull_request'), dict(GITHUB_REF='refs/heads/x')]:
            with self.subTest(invalid=invalid):
                self.assertFalse(passes(**invalid))

    def test_branches_only_are_quick(self):
        self.assertEqual(self.decide(ref='refs/heads/features/a'), ('quick', ''))
        for event in ['pull_request', 'merge_group', 'workflow_dispatch']:
            self.assertEqual(self.decide(event=event), ('full', ''))
        self.assertEqual(self.decide(ref='refs/tags/other'), ('full', ''))

    def test_matching_merge_and_every_job_required(self):
        self.assertEqual(self.decide(), ('reuse', '123'))
        self.assertEqual(self.decide(changed=True), ('full', ''))
        for state in ['skipped', 'cancelled', 'failure', None]:
            self.jobs[0]['conclusion'] = state
            self.assertEqual(self.decide(), ('full', ''))
        self.jobs[0].update(conclusion='success', name='unrelated')
        self.assertEqual(self.decide(), ('full', ''))
        self.jobs.pop()
        self.assertEqual(self.decide(), ('full', ''))

    def test_untrusted_incomplete_or_stale_proof_falls_back(self):
        past = datetime.now(timezone.utc) - timedelta(hours=25)
        for key, value in [('created_at', past.isoformat()), ('event', 'push'), ('head_sha', self.base),
                           ('path', 'other.yml'), ('display_title', 'untrusted title'),
                           ('status', 'queued'), ('conclusion', 'failure'), ('head_repository', None),
                           ('head_repository', {'full_name': 'fork/other'})]:
            with self.subTest(key=key), patch.dict(self.run, {key: value}):
                self.assertEqual(self.decide(), ('full', ''))
        for key, value in [('sha', self.head), ('tree', {'sha': self.base}),
                           ('parents', list(reversed(self.merge['parents'])))]:
            with patch.dict(self.merge, {key: value}):
                self.assertEqual(self.decide(), ('full', ''))
        self.responses.clear()
        self.assertEqual(self.decide(), ('full', ''))

    def test_tag_requires_exact_main_or_explicit_reuse(self):
        self.run.update(event='push', head_branch='main', head_sha=self.sha,
                        display_title=f'CI push refs/heads/main {self.sha}')
        self.responses[f'actions/workflows/ci.yml/runs?event=push&head_sha={self.sha}&per_page=10'] = dict(workflow_runs=[self.run])
        tag = 'refs/tags/v1.9.9'
        self.assertEqual(self.decide(ref=tag), ('reuse', '123'))
        for job in self.jobs:
            if job['name'] != 'acceptance-runner':
                job['conclusion'] = 'skipped'
        self.assertEqual(self.decide(ref=tag), ('full', ''))
        self.jobs[0]['steps'] = [dict(name='Record verified CI run', conclusion='success')]
        self.assertEqual(self.decide(ref=tag), ('reuse', '123'))
        self.run['head_branch'] = 'other'
        self.assertEqual(self.decide(ref=tag), ('full', ''))
