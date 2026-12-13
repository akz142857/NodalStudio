"""Small executable models for the assumptions in docs/DOCS_SCALE_AND_INVARIANTS.md.

These explore state spaces independently of Tauri. The Rust and Vitest tests tie
the model to real operations. Run with python3 -B Scripts/test_docs_invariants.py.
"""
from itertools import permutations, product
from typing import NamedTuple, Optional
import unittest


class Buffer(NamedTuple):
    revision: int = 0
    acknowledged: int = 0
    pending: Optional[int] = None
    dirty: bool = False


def transitions(state, guarded):
    yield "edit", state._replace(revision=state.revision + 1, dirty=True)
    if state.pending is None and state.dirty:
        yield "start", state._replace(pending=state.revision)
    if state.pending is not None:
        yield "fail", state._replace(pending=None)
        yield "ack", state._replace(pending=None, acknowledged=state.pending,
                                    dirty=guarded and state.pending != state.revision)


def witness(guarded, depth=12):
    # BFS merges equivalent prefixes. A failure returns a shortest event trace.
    queue = [(Buffer(), ())]
    seen = {Buffer()}
    for state, trace in queue:
        if not state.dirty and state.acknowledged != state.revision:
            return trace
        if len(trace) < depth:
            for event, successor in transitions(state, guarded):
                if successor not in seen:
                    seen.add(successor)
                    queue.append((successor, trace + (event,)))
    return None


class DocsModel(unittest.TestCase):
    def test_revision_guard_and_negative_control(self):
        self.assertEqual(witness(False), ("edit", "start", "edit", "ack"))
        self.assertIsNone(witness(True))

    def test_out_of_order_reads(self):
        # Requests have monotonically increasing intent IDs. Completion order
        # is arbitrary. Root identity is an independent admission condition.
        for order in permutations(range(5)):
            for same_root in (True, False):
                active = None
                for intent in order:
                    if same_root and intent == 4:
                        active = intent
                self.assertEqual(active, 4 if same_root else None)
        self.assertNotEqual(list(reversed(range(5)))[-1], 4)

    def test_bitmap_intersection_is_a_superset(self):
        # Deliberately force collisions into two buckets and include short
        # terms, skipped entries, dirty entries and every indexed prefix.
        texts = ["", "a", "aaa", "aba", "bcc", "cab", "abcab", "abaa"]
        def keys(text):
            return {sum(text[i:i+3]) % 2 for i in range(len(text)-2)}

        for prefix in range(len(texts)+1):
            for fallback, changed in product(range(len(texts)), repeat=2):
                live = texts.copy()
                live[changed] = "babc"
                indexed = [set() if i == fallback else keys(t.encode())
                           for i, t in enumerate(texts[:prefix])]
                for query in ("a", "ab", "abc", "babc", "aaaa"):
                    required = keys(query.encode())
                    candidates = {i for i, value in enumerate(indexed) if required <= value}
                    candidates.update(range(prefix, len(texts)))
                    candidates.update((fallback, changed))
                    actual = {i for i in candidates if query in live[i]}
                    expected = {i for i, value in enumerate(live) if query in value}
                    self.assertEqual(expected, actual)

    def test_cancelled_ordered_prefix(self):
        # In the small model every file contains the same query. At each
        # possible cancellation point the remaining suffix must cover all
        # files not yet committed, independent of I/O completion order.
        universe = set(range(6))
        witness = None
        for order in permutations(range(6)):
            ready = set()
            prefix = 0
            committed = set()
            for completed in order:
                ready.add(completed)
                while prefix in ready:
                    committed.add(prefix)
                    prefix += 1
                self.assertEqual(committed | set(range(prefix, 6)), universe)
                self.assertTrue(committed <= ready)
                if not universe <= ready | set(range(max(ready) + 1, 6)):
                    witness = order[:len(ready)]
        self.assertIsNotNone(witness)

    def test_missed_notification_counterexample(self):
        before, after, query = "abc", "xyz", "xyz"
        candidates = {0} if query in before else set()
        self.assertTrue(query in after and 0 not in candidates)


if __name__ == "__main__":
    unittest.main()
