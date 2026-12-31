async function exercise() {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const runtime = await invoke("get_runtime_info");
  assert(runtime.kind === "desktop","Expected native desktop");
  assert((await invoke("list_data_sources")).length === 0,"Requires clean test profile");
  await send("ready", {engine:navigator.userAgent});
  const sourceId = crypto.randomUUID();
  const input = {displayName:"QA SQLite",databaseType:"sqlite",sqlite:{path:qa.path},
    host:"",port:0,database:"",username:"",password:"",sslMode:"disable",readOnlyLock:false};
  const {profile, capture} = await invoke("save_and_map_data_source", {input,sourceId});
  assert(profile.id === sourceId && capture.snapshot.schemas.some(s=>s.tables.some(t=>t.key.name==="orders")),"Map failed");
  const target = {sourceId,table:"orders"};
  const load = () => invoke("load_sqlite_table",{input:target,options:{offset:0,pageSize:100}});
  const original = await load();
  assert(original.rows.length === 100,"Initial count");
  const change = note=>({target,version:original.version,changes:[{kind:"update",identity:original.rows[0].identity,
    fields:[{column:1,value:{kind:"text",value:note}}]}]});
  const save = note=>invoke("save_sqlite_table",{input:change(note)});
  const lock = enabled=>invoke("set_global_database_read_only",{input:{enabled}});
  await lock(true);
  await save("qa-blocked").then(()=>{throw new Error("Write bypassed lock");},err=>assert(/read.only/i.test(String(err)),"Wrong rejection"));
  await lock(false);
  try {
    await save("qa-committed");
    await save("qa-stale").then(()=>{throw new Error("Stale write accepted");},()=>{});
  } finally {
    await lock(true);
  }
  assert((await load()).rows[0].cells[1].value === "qa-committed","Readback failed");
  const audit = await invoke("list_write_audit_log",{input:{sourceId,limit:10}});
  assert(audit.some(a=>a.status==="succeeded") && audit.some(a=>a.status==="failed"),"Missing audit");
  assert(!JSON.stringify(audit).includes("qa-committed"),"Raw value in audit");
  await send("native-save-verified",{entries:audit.length});
  await launchWorkspace(invoke, sourceId);
  await click("Recent writes");
  await wait(()=>find('.db-audit',el=>/SQLite/.test(el.innerText)&&/Failed/i.test(el.innerText)),"Audit dialog");
  find(".db-audit [data-modal-focus]").click();
  await wait(()=>!find('.db-audit'),"Dismiss audit");
  await send("ui-ready");
  const cells = [], editors = [];
  const styleSize = () => [...document.querySelectorAll("style")].reduce((sum, sheet) => sum + sheet.textContent.length, 0);
  let warmStyle;
  const live = refs => refs.filter(ref=>ref.deref()).length;
  for(let n=1; n<=qa.cycles; n++){
    const start=performance.now();
    await click("New SQL");
    const ed = await wait(()=>find(".cm-content"),"SQL editor");
    ed.focus();
    const payload=Array.from({length:10},(_,i)=>"printf('%0960d', id + "+i+") AS c"+i).join(", ");
    const sql="SELECT '"+n+"-cycle' as marker, note, "+payload+" FROM orders ORDER BY id LIMIT 100;";
    assert(document.execCommand("insertText", false, sql),"Insert SQL");
    await wait(()=>ed.textContent.includes(n+"-cycle"),"Draft input");
    const run=await wait(()=>find("button",el=>!el.disabled && /^Run Query/.test(el.getAttribute("aria-label")||el.textContent.trim())),"Run button");
    const submitted=performance.now();
    run.click();
    await wait(()=>find(".query-result-table tbody tr",el=>el.textContent.includes(n+"-cycle")&&el.textContent.includes("qa-committed")),"Readback in grid");
    const rendered=performance.now();
    if (n === 1) {
      // Validate full payloads across all pages during warm-up only.
      let checked = 0;
      do {
        const rows = document.querySelectorAll(".query-result-table tbody tr");
        assert(rows.length > 0 && checked + rows.length <= 100, "Unexpected row count");
        for (const row of rows) {
          const values = row.querySelectorAll("td");
          const id = ++checked;
          assert(values.length === 12 && values[0].textContent === "1-cycle", "Unexpected columns");
          for (let i = 0; i < 10; i++) {
            assert(values[i + 2].textContent === String(id + i).padStart(960, "0"), "Truncated payload");
          }
        }
        if (checked === 100) break;
        const first = rows[0];
        await click("Next");
        await wait(() => !first.isConnected, "Next result page");
      } while (checked < 100);
      await send("checked-rows", {rows: checked});
    }
    cells.push(new WeakRef(find(".query-result-table td")));
    editors.push(new WeakRef(ed));
    window.dispatchEvent(new Event("nodalstudio:database-close-tab"));
    await click("Close Anyway");
    await wait(()=>!find(".cm-content"),"Close");
    await send("cycle",{n,openMs:submitted-start,queryMs:rendered-submitted,closeMs:performance.now()-rendered});
    await sleep(qa.pace);
    if (n===5) warmStyle = styleSize();
    if (n%50===0) {
      await send("reachability",{n,cells:live(cells),editors:live(editors),styleChars:styleSize(),warmStyle});
      assert(styleSize()===warmStyle, "Repeated tabs changed the document styles");
    }
  }
  await sleep(2500);
  await send("settled", {cells: live(cells), editors: live(editors), styleChars: styleSize()});
  // Exercise the same user-visible path after accumulating history. IPC calls
  // below inspect state, while the UI owns the write and both lock transitions.
  await openOrders();
  await wait(()=>find("td", el=>el.textContent.includes("qa-committed")), "Preview rows");
  assert(!button("Edit data"),"Lock missing from table UI");
  find(".global-readonly-pill").click();
  await click("Unlock for This Session");
  await click("Edit data");
  const field = await wait(()=>find(".table-data-field textarea", el=>el.value==="qa-committed"),"Row editor");
  type(field, "qa-committed-ui");
  await click("Save changes");
  await wait(()=>document.body.innerText.includes("Saved 1 row changes."),"Save through UI");
  find(".global-readonly-pill").click();
  await wait(()=>find('.global-readonly-pill[aria-pressed="true"]') && !button("Edit data"),"Relock");
  assert((await invoke("get_global_database_read_only")).enabled, "Relock failed");
  assert((await load()).rows[0].cells[1].value === "qa-committed-ui","Unexpected UI write");
  const records = await invoke("list_write_audit_log",{input:{sourceId,limit:10}});
  assert(records.filter(row=>row.status==="succeeded").length===2 && !JSON.stringify(records).includes("qa-committed"),"UI audit mismatch");
  await click("Recent writes");
  await wait(()=>find(".db-audit",el=>el.innerText.includes(records[0].id)),"Latest local write ID");
  await send("done",{auditRecords:records.length});
}
exercise().catch(async error=>send("error",{reason:String(error?.message || error).slice(0,950)}));
