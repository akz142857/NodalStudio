"""Summarize raw acceptance runs. Do not attribute end-to-end changes to any single subsystem."""
import json
import math
import statistics
import sys
from pathlib import Path


def quantile(samples, q):
    return sorted(samples)[math.ceil(q * len(samples)) - 1]


def summarize(path):
    data = json.loads(path.read_text())
    events = data["events"]
    cycles = [e for e in events if e["stage"] == "cycle"]
    if not cycles or events[-1]["stage"] != "done":
        raise ValueError("incomplete run")
    n = len(cycles)
    if [e["n"] for e in cycles] != list(range(1, n + 1)):
        raise ValueError("non-contiguous query sequence")
    samples = [s for s in data["samplesKiB"] if s["web"] and s["host"] and s["t"] <= cycles[-1]["t"]]
    if not samples:
        raise ValueError("no process samples")
    print(path.name, n, "queries", cycles[-1]["t"], "seconds", len(samples), "RSS samples")
    for label, col in [("WebContent", "web"), ("Tauri", "host")]:
        print(label, "peak MiB", round(max(s[col] for s in samples) / 1024, 1))
    print("end cycle,WebContent median MiB,Tauri median MiB,open p50 ms,query p50 ms,query p95 ms,close p50 ms")
    step = max(25, n // 10)
    start = 0
    for i in range(0, n, step):
        block = cycles[i:i + step]
        stop = block[-1]["t"]
        window = [s for s in samples if start < s["t"] <= stop]
        start = stop
        if not window:
            continue
        print(block[-1]["n"], *(round(statistics.median(s[c] for s in window)/1024, 1) for c in ("web","host")),
              *(quantile([e[c] for e in block], q) for c, q in
                (("openMs", .5), ("queryMs", .5), ("queryMs", .95), ("closeMs", .5))), sep=",")
    if n <= 25:
        return
    steady = cycles[25:]
    for field in ["queryMs", "openMs", "closeMs", "combined"]:
        values = [sum(e[c] for c in ("openMs","queryMs","closeMs")) if field == "combined" else e[field] for e in steady]
        print(field, "p50/p95 ms excluding 25 warm-ups", quantile(values,.5), quantile(values,.95))


if __name__ == "__main__":
    for name in sys.argv[1:]:
        summarize(Path(name))
