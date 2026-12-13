// Opt-in development-only latency probe. Serve this module only in a fixture window.
// For a classic script supply data-root and data-query, or replace FIXTURE_ROOT in a module copy.
const root = document.currentScript?.dataset.root ?? "FIXTURE_ROOT";
const initialQuery = document.currentScript?.dataset.query ?? "order 97861";
const scope = ".docs-sidebar";
const visible = () => document.querySelector(scope)?.dataset.docsRoot === root;
const output = document.createElement("div");
output.style.cssText =
  "position:fixed;bottom:32px;right:12px;background:#141414;color:white;font:14px monospace;z-index:99999;white-space:pre;pointer-events:none";
const history = [];
let run = 0;
let mounted;
function report(message) {
  history.push(message);
  window.dispatchEvent(new CustomEvent("docs-probe", { detail: message }));
  output.innerText = history.slice(-14).join("\n");
}
document.addEventListener(
  "input",
  (event) => {
    if (!visible() || !event.target.matches(".docs-search input")) return;
    const start = performance.now();
    const id = ++run;
    const query = event.target.value;
    if (!query) return;
    const fixtureQuery = /^(?:(?:order |资料-|工作记录 )?\d{5}|e2e(?:delta|added|edited|absent|both)[a-z]*|退款政策)$/;
    if (!fixtureQuery.test(query)) return;
    const expected = query.match(/\d{5}$/)?.[0];
    const empty = query.startsWith("e2eabsent");
    const target = query.startsWith("e2eadded") ? "离线新增.md" : query.startsWith("e2eedited") ? "资料-97861.md" : null;
    const label = "E2E " + id + (event.isTrusted ? " native" : " auto") + " at " + Math.round(start - mounted);
    report(label + " start " + query);
    let previousFrame = start;
    let firstFrame;
    let longestGap = 0;
    function frameTiming() {
      const now = performance.now();
      firstFrame ??= now - start;
      longestGap = Math.max(longestGap, now - previousFrame);
      previousFrame = now;
    }
    let first;
    function frame() {
      if (id !== run || !visible()) return;
      frameTiming();
      const pane = document.querySelector(scope + " .docs-matches");
      const row = pane?.querySelector(".docs-hit");
      const shown = (hit) => hit?.isConnected && hit.getBoundingClientRect().height > 0 && hit.textContent.includes(query);
      const ok = () =>
        shown(row) &&
        (!target || row.title === target) &&
        (!target || row.querySelector("small")?.textContent === (target === "离线新增.md" ? "3" : "7")) &&
        (!query.startsWith("order ") || row.querySelector("small")?.textContent === "3") &&
        (!expected || row.textContent.includes("资料-" + expected + ".md"));
      function complete() {
        const status = pane?.querySelector(".docs-results-count");
        if (!status?.getBoundingClientRect().height || pane.querySelector("[aria-busy=true], .docs-progress")) return false;
        if (pane.querySelector(".docs-partial") || (!empty && pane.querySelector("p"))) return false;
        const rows = pane.querySelectorAll(".docs-hit");
        if (empty) return rows.length === 0 && /No matches|没有匹配|未找到|无匹配/.test(status.textContent);
        if (query.startsWith("e2eboth")) {
          return rows.length === 2 && ["资料-97861.md", "离线新增.md"].every((name) =>
            Array.from(rows).some((hit) => hit.title === name && shown(hit) && hit.querySelector("small")?.textContent === (name === "离线新增.md" ? "3" : "7")),
          );
        }
        return ok() && rows.length === 1;
      }
      if (ok() && first === undefined) {
        first = true;
        requestAnimationFrame(() => {
          if (id === run && ok()) report(label + " first " + (performance.now() - start).toFixed(1));
          else first = undefined;
        });
      }
      // The common term intentionally exceeds the product limit. Its partial
      // list is useful for first-paint diagnostics only.
      if (query === "退款政策" && first) return;
      if (complete()) {
        requestAnimationFrame(() => {
          if (id === run && visible() && complete()) {
            frameTiming();
            report(label + " complete " + (performance.now() - start).toFixed(1));
            window.dispatchEvent(new CustomEvent("docs-probe-timing", {
              detail: { query, firstFrame, longestGap, elapsed: previousFrame - start, trusted: event.isTrusted },
            }));
          } else if (id === run) frame();
        });
      } else if (performance.now() - start < 60000) requestAnimationFrame(frame);
      else report(label + " timeout");
    }
    requestAnimationFrame(frame);
  },
  true,
);
function ready() {
  const input = document.querySelector(scope + " .docs-search input");
  if (!visible() || !input) return requestAnimationFrame(ready);
  mounted = performance.now();
  document.body.append(output);
  report("E2E ready at " + Math.round(mounted));
  if (input.value) return;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, initialQuery);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
requestAnimationFrame(ready);
