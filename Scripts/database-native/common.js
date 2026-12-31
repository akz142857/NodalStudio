// Shared by both isolated desktop runs, never included in the app bundle.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const send = async (stage, details = {}) => {
  const response = await fetch("/event", {
    method: "POST", headers: {"X-Run": qa.key}, body: JSON.stringify({stage, ...details}),
  });
  if (!response.ok) throw new Error("Collector unavailable");
};
const assert = (ok, why) => { if (!ok) throw new Error(why); };
const find = (selector, test = () => true) => Array.from(document.querySelectorAll(selector))
  .find(el => el.getClientRects().length && !el.closest("[hidden]") && test(el));
const button = label => find("button", el => !el.disabled &&
  (el.textContent.trim() === label || el.getAttribute("aria-label") === label));
const wait = async (test, action) => {
  const until = performance.now() + 12000;
  while (performance.now() < until) {
    const value = test();
    if (value) return value;
    await sleep(16);
  }
  throw new Error(action + " timed out " + document.body.innerText.slice(-520));
};
const click = async label => (await wait(() => button(label), label)).click();
const type = (input, value) => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
  input.dispatchEvent(new Event("input", {bubbles: true}));
};

async function launchWorkspace(invoke, sourceId) {
  const settings = await invoke("get_settings", {input: {sourceId}});
  Object.assign(settings.app.general, {lastViewMode: "database", lastSourceId: sourceId,
    reopenLastWorkspace: true, startPage: "lastDataSource", language: "en"});
  settings.app.updates.automaticChecks = false;
  settings.source.refresh.autoConnect = true;
  settings.source.refresh.intervalSeconds = 0;
  await invoke("update_app_settings", {settings: settings.app});
  await invoke("update_data_source_settings", {settings: settings.source});
  localStorage.setItem("nodalstudio:last-workspace-mode", "database");
  await import(qa.entry);
  await wait(() => button("New SQL"), "Database startup");
}

async function openOrders() {
  const search = await wait(() => find(".global-search input"), "Search");
  search.focus();
  type(search, "orders");
  await wait(() => find('.global-search [role="option"][aria-selected="true"]'), "Table search");
  search.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true, cancelable: true}));
}
