from datetime import datetime, timezone, timedelta
from pathlib import Path
import subprocess
import sys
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

    def decide(self, event='push', ref='refs/heads/main', changed=False):
        with patch.object(ci, 'api', side_effect=lambda p: self.responses[p]), \
                patch('subprocess.check_output', side_effect=[self.sha, f'{self.base} {self.head}', self.tree]), \
                patch('subprocess.run', return_value=subprocess.CompletedProcess([], int(changed))):
            return ci.scope(event, ref, self.sha, self.repo)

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
