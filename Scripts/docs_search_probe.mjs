// Opt-in development-only latency probe. Serve this module only in a fixture window.
// Replace FIXTURE_ROOT with the exact absolute path of a generated flat corpus.
const root = "FIXTURE_ROOT";
const scope = ".docs-sidebar";
const visible = () => document.querySelector(scope + " select")?.title === root;
const output = document.createElement("div");
output.style.cssText =
  "position:fixed;bottom:32px;right:12px;background:#141414;color:white;font:14px monospace;z-index:99999;white-space:pre;pointer-events:none";
const history = [];
let run = 0;
let mounted;
function report(message) {
  history.push(message);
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
    if (!/^order \d{5}$|^资料-\d{5}$|^工作记录 \d{5}$|^\d{5}$|^e2edelta$|^退款政策$/.test(query)) return;
    const expected = query.match(/\d{5}$/)?.[0];
    const label = "E2E " + id + (event.isTrusted ? " native" : " auto") + " at " + Math.round(start - mounted);
    report(label + " start");
    let first;
    function frame() {
      if (id !== run || !visible()) return;
      const row = document.querySelector(".docs-matches .docs-hit");
      const ok =
        row &&
        row.getBoundingClientRect().height > 0 &&
        row.textContent.includes(query) &&
        (!expected || row.textContent.includes("资料-" + expected + ".md"));
      const done = ok && !document.querySelector(".docs-matches [aria-busy=true], .docs-matches .docs-progress");
      if (ok && first === undefined) {
        first = true;
        requestAnimationFrame(() => {
          if (id === run && row.isConnected) report(label + " first " + (performance.now() - start).toFixed(1));
          else first = undefined;
        });
      }
      if (done) {
        requestAnimationFrame(() => {
          if (id === run && row.isConnected) report(label + " complete " + (performance.now() - start).toFixed(1));
          else if (id === run) frame();
        });
      } else if (performance.now() - start < 60000) requestAnimationFrame(frame);
      else report(label + " timeout");
    }
    requestAnimationFrame(frame);
  },
  true,
);
function ready() {
  const input = document.querySelector(".docs-search input");
  if (!visible() || !input) return requestAnimationFrame(ready);
  mounted = performance.now();
  document.body.append(output);
  report("E2E ready");
  if (input.value) return;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "order 97861");
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
requestAnimationFrame(ready);
