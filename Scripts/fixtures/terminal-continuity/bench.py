"""Compare React pane activation costs against a Git revision with one production fixture.

Run python Scripts/fixtures/terminal-continuity/bench.py [baseline-sha]. See check.py
for browser setup. No shell is started. Dispatch and the discrete React update are
timed together, excluding transport, browser paint, and Playwright round trips.
"""
import hashlib
import json
import statistics
import subprocess
import sys
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright

from check import BUILD, FRONTEND, HERE, serve

ROOT = FRONTEND.parents[1]
BATCH = 240
ROUNDS = 21
TRANSPORT = """
window.measureProgress = true;
window.started = window.ended = 0;
window.startPty = async () => String(++window.started);
window.endPty = async () => { ++window.ended; };
window.resizePty = window.writePty = async () => {};
"""
MEASURE = """
async ({switching, count}) => {
  const panes = [...document.querySelectorAll(".terminal-split-pane-box:not([hidden]) .terminal-pane")];
  const active = pane => pane.getAttribute("data-active") === "true";
  const press = () => new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  if (panes.length !== 16 || started !== 16 || ended !== 0 || panes.filter(active).length !== 1)
    throw Error("Unexpected grid or session lifecycle");
  panes[0].dispatchEvent(press());
  await Promise.resolve();
  if (!active(panes[0])) throw Error("Could not prime the first pane");
  const events = Array.from({ length: count }, press);
  const start = performance.now();
  for (let i = 0; i < count; ++i) {
    const index = switching ? 1 - (i % 2) : 0;
    panes[index].dispatchEvent(events[i]);
    await Promise.resolve();
    if (!active(panes[index]) || active(panes[1 - index])) throw Error("Wrong active pane");
  }
  const elapsedMs = performance.now() - start;
  if (panes.filter(active).length !== 1 || !panes.every(pane => pane.isConnected))
    throw Error("Pane replaced or lost active state");
  return elapsedMs / count;
}
"""


PROGRESS = """
async ({count, changing}) => {
  const width = () => document.querySelector(".terminal-tab-progress-bar")?.style.width;
  progressFrame("4;1;48");
  await Promise.resolve();
  if (width() !== "48%") throw Error("Progress not initialized");
  progressFrame("4;1;47");
  await Promise.resolve();
  if (width() !== "47%") throw Error("Progress not rendered");
  const start = performance.now();
  for (let i = 0; i < count; ++i) {
    const changed = changing && i % 2 === 0;
    progressFrame(changed ? "4;1;48" : "4;1;47");
    await Promise.resolve();
    if (changing && width() !== (changed ? "48%" : "47%")) throw Error("Dropped progress update");
  }
  const elapsedMs = performance.now() - start;
  if (width() !== "47%" || started !== 16 || ended !== 0) throw Error("Wrong final state");
  progressFrame("4;0");
  await Promise.resolve();
  if (width() !== undefined) throw Error("Progress not cleared");
  return elapsedMs / count;
}
"""


def baseline(base, tmp):
    archive = tmp / "base.tar"
    subprocess.run(["git", "archive", "--output", archive, base, "apps/frontend", "config"], cwd=ROOT, check=True)
    subprocess.run(["tar", "-xf", archive, "-C", tmp], check=True)
    source = tmp / "apps/frontend"
    (source / "node_modules").symlink_to(FRONTEND / "node_modules", target_is_directory=True)
    (tmp / "packages").symlink_to(ROOT / "packages", target_is_directory=True)
    return source


def prepare(browser, source, bundle, errors):
    subprocess.run(["node", "--input-type=module", "-e", BUILD, HERE / "harness.jsx", bundle],
                   cwd=source, check=True)
    page = browser.new_page(viewport={"width": 2080, "height": 1160})
    page.set_default_timeout(12000)
    page.add_init_script(TRANSPORT)
    page.route("**/*", lambda route: serve(route, bundle))
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto("http://localhost/")
    page.wait_for_function("window.started === 1")
    page.get_by_role("button", name="New Terminal", exact=True).evaluate(
        "button => { for (let i = 1; i < 16; ++i) button.click() }")
    page.wait_for_function("window.started === 16 && document.querySelectorAll('.xterm').length === 16")
    page.get_by_role("button", name="Tile Open Terminals into Grid", exact=True).click()
    page.wait_for_function("""document.querySelectorAll('.terminal-split-pane-box:not([hidden])').length === 16
        && document.querySelectorAll('[role=tab]').length === 1""")
    assert page.locator(".terminal-split-canvas").first.evaluate(
        "el => getComputedStyle(el).position === 'relative' && el.clientWidth > 0")
    return page


def run(base, tmp):
    errors = []
    source = baseline(base, tmp)
    data = {
        "baseline": subprocess.check_output(["git", "rev-parse", base], cwd=ROOT, text=True).strip(),
        "current": "working tree", "panes": 16, "eventsPerBatch": BATCH, "warmupPairs": 3,
        "repeatProgressEventsPerBatch": 6000,  # resolve sub-microsecond no-ops above clock quantization
        "metric": "ms per mousedown or OSC 9 handler with microtask flush, excluding paint, byte parser and transport",
        "harnessSha256": hashlib.sha256((HERE / "harness.jsx").read_bytes()).hexdigest(),
        "samples": [], "summary": {},
    }
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        data["chromium"] = browser.version
        pages = {"base": prepare(browser, source, tmp / "base", errors),
                 "current": prepare(browser, FRONTEND, tmp / "current", errors)}
        data["bundleSha256"] = {name: hashlib.sha256((tmp / name / "start.js").read_bytes()).hexdigest()
                                for name in pages}
        names = list(pages)
        scenarios = ["repeat", "switch", "progress", "changingProgress"]
        for i in range(-data["warmupPairs"], ROUNDS):
            order = names if i % 2 == 0 else names[::-1]
            sample = {"pair": i + 1, "order": order}
            for name in order:
                page = pages[name]
                page.bring_to_front()
                page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
                sample[name] = {}
                for kind in (scenarios if i % 4 < 2 else scenarios[::-1]):
                    if kind in ("progress", "changingProgress"):
                        count = data["repeatProgressEventsPerBatch"] if kind == "progress" else BATCH
                        sample[name][kind] = page.evaluate(PROGRESS, {"changing": kind == "changingProgress", "count": count})
                    else:
                        sample[name][kind] = page.evaluate(MEASURE, {"switching": kind == "switch", "count": BATCH})
                if errors:
                    raise RuntimeError(errors[0])
            if i >= 0:
                data["samples"].append(sample)
        browser.close()
    for kind in scenarios:
        rows = data["samples"]
        before = [row["base"][kind] for row in rows]
        after = [row["current"][kind] for row in rows]
        if statistics.median(before) <= 0 or statistics.median(after) <= 0:
            raise RuntimeError(f"Increase batch size for {kind}: below clock resolution")
        data["summary"][kind] = {
            "baseMedianMs": statistics.median(before), "currentMedianMs": statistics.median(after),
            "pairedMedianDeltaMs": statistics.median(b - a for a, b in zip(before, after)),
            "medianChangePct": 100 * (statistics.median(after) / statistics.median(before) - 1),
            "improvedPairs": sum(a > b for a, b in zip(before, after)),
        }
    return data


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="nsbench-", dir="/tmp") as directory:
        result = run(sys.argv[1] if sys.argv[1:] else "bcf903de", Path(directory).resolve())
    with tempfile.NamedTemporaryFile("w", prefix="nsbench-", suffix=".json", dir="/tmp", delete=False) as output:
        json.dump(result, output, indent=2)
        print(Path(output.name).resolve())
    print(json.dumps(result["summary"], indent=2))
