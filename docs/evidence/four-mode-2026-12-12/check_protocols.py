"""Executable finite models for the four-mode review. Run with Python 3.9+.

The transition relations are abstractions, not imports of production code.
For each property, require a counterexample under the old rule and exhaust
the reachable states under the new rule. No external services or packages.
"""
from collections import deque


def explore(initial, transitions):
    queue = deque([(initial, ())])
    seen = {initial}
    while queue:
        state, trace = queue.popleft()
        for event, successor, valid in transitions(state):
            if not valid:
                return len(seen), trace + (event,)
            if successor not in seen:
                seen.add(successor)
                queue.append((successor, trace + (event,)))
    return len(seen), ()


def inbox(state, fixed):
    """A3. Capacity two, five distinct requests, arbitrary old acknowledgments."""
    sequence, pending = state
    if sequence < 5:
        key = sequence + 1
        admitted = pending + (key,)
        result = pending if fixed and len(pending) == 2 else admitted[-2:]
        expected = admitted if len(pending) < 2 else pending
        yield f"offer {key}", (key, result), result == expected
    for key in range(1, sequence + 1):
        head = pending[:1] == (key,)
        result = pending[1:] if head else pending
        yield f"ack {key}", (sequence, result), head or result == pending
    yield "reset", (sequence, ()), True


def writer(state, fixed):
    """T2. Four bytes of credit, batches up to two bytes, arbitrary stalls."""
    pending, in_flight, paused = state
    if not paused:
        for size in range(1, 6):
            if fixed and size > 4 - pending - in_flight:
                successor = pending, in_flight, True
            else:
                successor = pending + size, in_flight, False
            total = pending + in_flight + size
            valid = (sum(successor[:2]) == total if total <= 4
                     else successor == (pending, in_flight, True))
            yield f"write {size}", successor, valid
    else:
        yield "resume", (pending, in_flight, False), True
    if in_flight:
        yield "complete", (pending, 0, paused), True
        yield "fail", (0, 0, True), True
    elif pending:
        batch = min(pending, 2)
        yield "flush", (pending - batch, batch, paused), True


def registration(state, fixed):
    """D2. Two writers on different sources request the same query ID."""
    first, registered = state
    if first == "running":
        owner = "A" if fixed else None
        yield "A completes driver call", ("refresh", owner), True
    if registered is None:
        yield "B claims ID", (first, "B"), True
    if first == "refresh":
        yield "A removes ID", ("done", None), registered != "B"


def admission(state, fixed):
    """D2. A single outstanding permit, arbitrary lock changes, no wraparound."""
    locked, changed = state
    yield "relock", (True, True), True
    if locked:
        yield "unlock", (False, True), True
    if not locked and (not fixed or not changed):
        yield "dispatch", state, not changed


if __name__ == "__main__":
    for model, initial in (
        (inbox, (0, ())),
        (writer, (0, 0, False)),
        (registration, ("running", "A")),
        (admission, (False, False)),
    ):
        _, old_trace = explore(initial, lambda state: model(state, False))
        count, new_trace = explore(initial, lambda state: model(state, True))
        if not old_trace or new_trace:
            raise AssertionError((model.__name__, old_trace, new_trace))
        print(model.__name__, "->".join(old_trace), "revised states", count)
