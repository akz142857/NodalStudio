const cell = value => find(".query-result-table td", el => el.textContent.includes(value));

async function exercise() {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  assert((await invoke("get_runtime_info")).kind === "desktop", "Expected native desktop");
  assert((await invoke("list_data_sources")).length === 0, "Requires clean test profile");
  assert(["postgres", "mysql"].includes(qa.networkEngine) && qa.networkPassword, "Missing QA fixture");
  await send("ready", {engine: qa.networkEngine});
  const sourceId = crypto.randomUUID();
  const databaseType = qa.networkEngine === "postgres" ? "postgreSql" : "mySql";
  const input = {
    displayName: "QA " + qa.networkEngine, databaseType, host: "127.0.0.1", port: qa.networkPort,
    database: "nodal_qa", username: "nodalqa", password: qa.networkPassword, sslMode: "disable", readOnlyLock: false,
  };
  const {profile, capture} = await invoke("save_and_map_data_source", {input, sourceId});
  assert(profile.id === sourceId && profile.databaseType === databaseType &&
    capture.snapshot.schemas.some(s => s.tables.some(t => t.key.name === "orders")), "Fixture map failed");
  const records = () => invoke("list_write_audit_log", {input: {sourceId, limit: 10}});
  assert((await records()).length === 0, "Expected a fresh local audit log");
  assert((await invoke("get_global_database_read_only")).enabled, "Expected a locked profile");
  await launchWorkspace(invoke, sourceId);
  await openOrders();
  await wait(() => cell("qa-original") && cell("qa-unchanged"), "Read fixture");
  assert(!button("Edit Row") && !button("+ Add Row"), "Locked editor was writable");
  await send("locked-read");
  (await wait(() => find('.global-readonly-pill[aria-pressed="true"]'), "Global lock")).click();
  await click("Unlock for This Session");
  await wait(() => button("Edit Row"), "Writable table");
  cell("qa-original").dispatchEvent(new MouseEvent("dblclick", {bubbles: true, cancelable: true}));
  const note = await wait(() => find(".network-field-input-stack textarea", el => el.value === "qa-original"), "Row editor");
  type(note, "qa-committed-ui");
  await click("Preview SQL & Save");
  const dialog = await wait(() => find(".network-table-edit-dialog"), "Preview");
  assert(dialog.innerText.includes("127.0.0.1:" + qa.networkPort) && dialog.innerText.includes("nodal_qa") &&
    dialog.innerText.includes("orders") && /UPDATE/i.test(dialog.innerText) &&
    dialog.innerText.includes("qa-committed-ui"), "Wrong SQL preview or target");
  assert(!(await records()).length, "Preview must not write");
  await click("Confirm Save");
  if (qa.delayedCommit) {
    await wait(() => button("Refresh to verify"), "Unconfirmed commit");
    const clear = "All changes applied, clear draft";
    assert(document.body.innerText.includes("The database did not confirm the save.") &&
      !button("Confirm Save") && !button("Preview SQL & Save") && !button(clear), "Retry was not blocked");
    await send("unknown-locked");
    find(".global-readonly-pill").click();
    await wait(() => find('.global-readonly-pill[aria-pressed="true"]'), "Relock");
    assert((await invoke("get_global_database_read_only")).enabled, "Relock failed");
    const summary = await wait(() => find("summary", el => el.innerText.includes("Review attempted SQL")), "Review");
    summary.click();
    // The fixture takes 6 s to commit. The client stops awaiting it after 5 s.
    await sleep(1800);
    await click("Read current row by key");
    await wait(() => find('[role="status"]', el => el.innerText.includes("Current database values")
      && el.innerText.includes("qa-committed-ui")), "Read committed row while locked");
    assert(!button(clear), "One row lookup must not release the batch");
    await click("Refresh to verify");
    await wait(() => cell("qa-committed-ui") && cell("qa-unchanged"), "Read-only verification");
    await click(clear);
    await wait(() => !button("Refresh to verify"), "Release draft");
    assert(!button("Edit Row"), "Review must not unlock writes");
    const audit = await records();
    assert(audit.length === 1 && audit[0].errorMessage === "Commit outcome unknown." &&
      !JSON.stringify(audit).includes("qa-committed-ui"), "Ambiguous or repeated save");
    await click("Recent writes");
    await wait(() => find(".db-audit-records li", el => el.innerText.includes(audit[0].id)
      && el.innerText.includes("Outcome unknown")), "Unknown audit outcome");
    await send("done", {engine: qa.networkEngine, outcome: "unknown", auditRecords: audit.length});
    return;
  }
  await wait(() => find(".table-data-save-status", el => el.textContent.includes("Saved: +0 / ~1 / -0")), "UI save");
  await wait(() => cell("qa-committed-ui") && cell("qa-unchanged"), "Committed grid");
  find(".global-readonly-pill").click();
  await wait(() => find('.global-readonly-pill[aria-pressed="true"]') && !button("Edit Row"), "Relock");
  assert((await invoke("get_global_database_read_only")).enabled, "Relock failed");
  await send("ui-save-verified");
  const audit = await records();
  const [entry] = audit;
  assert(audit.length === 1 && entry.sourceId === sourceId && entry.operationKind === "networkTableSave" &&
    entry.status === "succeeded" && entry.rowsAffected === 1 && entry.summary.endsWith(": +0 / ~1 / -0"),
    "Expected one successful audited update");
  assert(!entry.statementPreview && !/qa-(original|committed|unchanged)/.test(JSON.stringify(audit)),
    "Raw row data in audit");
  await click("Recent writes");
  await wait(() => find(".db-audit-records li", el => el.innerText.includes(entry.id) &&
    el.innerText.includes("Table changes") && el.innerText.includes("Succeeded") &&
    el.innerText.includes("Rows affected 1")), "Exact write in local audit");
  find(".db-audit [data-modal-focus]").click();
  await wait(() => !find(".db-audit"), "Dismiss audit");

  // Edit only the definition draft. Data must still come from the published view.
  const search = await wait(() => find('.schema-tree input[type="search"]'), "Object filter");
  type(search, "qa_rollup");
  (await wait(() => find(".tree-row-object", el => el.title === "qa_rollup"), "View")).click();
  await wait(() => button("Definition (read-only)"), "Locked definition");
  find(".global-readonly-pill").click();
  await click("Unlock for This Session");
  await click("Definition");
  const editor = () => find(".obj-editor-host .cm-content");
  const field = await wait(editor, "Definition editor");
  field.focus();
  const marker = "/* qa_local_definition */ ";
  assert(document.execCommand("insertText", false, marker), "Edit definition");
  await wait(() => field.textContent.includes("qa_local_definition"), "Apply edit");
  const draft = field.textContent;
  await click("View published data");
  await wait(() => cell("qa-committed-ui") && cell("qa-unchanged"), "Published view");
  await click("Return to draft");
  await wait(() => editor()?.textContent === draft, "Restore draft");
  assert((await records()).length === 1, "Editing a draft issued a write");
  find(".global-readonly-pill").click();
  await wait(() => find('.global-readonly-pill[aria-pressed="true"]'), "Relock after draft");
  assert(editor()?.textContent === draft, "Relock lost the draft");
  await send("view-draft-restored");
  await send("done", {engine: qa.networkEngine, auditRecords: audit.length});
}
exercise().catch(error => send("error", {
  reason: String(error?.message || error).replaceAll(qa.networkPassword, "[fixture]").slice(0, 950),
}));
