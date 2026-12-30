// Connect only to the disposable installed application's loopback WebView2 debugger.
// No browser automation dependencies or test-only application commands are bundled.
import assert from 'node:assert/strict';
import { writeFile, readFile, mkdir, mkdtemp, stat } from 'node:fs/promises';
import { join, toNamespacedPath } from 'node:path';
import { randomUUID } from 'node:crypto';

const [port, phase, output, expectedVersion] = process.argv.slice(2);
assert(['seed', 'verify'].includes(phase));
await mkdir(output, { recursive: true });
let target;
for (let attempt = 0; attempt < 60; attempt++) {
  try {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    target = pages.find(page => page.type === 'page' && /tauri\.localhost/.test(page.url));
    if (target) break;
  } catch { /* WebView2 may still be initializing. */ }
  await new Promise(resolve => setTimeout(resolve, 1000));
}
assert(target?.webSocketDebuggerUrl, 'Installed WebView2 page did not become available');
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});
let nextId = 0;
const pending = new Map();
socket.addEventListener('message', ({ data }) => {
  const message = JSON.parse(data);
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  clearTimeout(request.timeout);
  if (message.error) request.reject(new Error(JSON.stringify(message.error)));
  else request.resolve(message.result);
});
function command(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out: ${method}`));
    }, 30000);
    pending.set(id, { resolve, reject, timeout });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  assert(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
const invoke = (name, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(name)}, ${JSON.stringify(args)})`);
async function verifyWorkspace(mode, panelSelector) {
  const buttonSelector = `#root .app-shell > .topbar .segmented button[data-navigation-item="${mode}"]`;
  const clicked = await evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(buttonSelector)});
    if (!button) return false;
    button.click();
    return true;
  })()`);
  assert(clicked, `Workspace button is missing: ${mode}`);
  const ready = `(() => {
    const button = document.querySelector(${JSON.stringify(buttonSelector)});
    const panel = document.querySelector(${JSON.stringify(panelSelector)});
    return button?.getAttribute('aria-pressed') === 'true' &&
      Boolean(panel?.getClientRects().length && getComputedStyle(panel).visibility === 'visible');
  })()`;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await evaluate(ready)) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.fail(`Workspace did not render after switching: ${mode}`);
}

async function verifyDocs() {
  // Only the disposable install profile created by test_windows_package.ps1.
  // Seed a recent folder in the on-disk format, then let the installed app
  // revalidate its NTFS identity, start its watcher and run real searches.
  assert.equal(process.platform, 'win32');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.deepEqual(await invoke('docs_folders'), []);
  const folder = await mkdtemp(join(process.env.RUNNER_TEMP, 'Docs 验收 '));
  const file = join(folder, '指南.md');
  await writeFile(file, '# Guide\n\nDocsProbeBefore\n', { flag: 'wx' });
  const { dev, ino } = await stat(folder, { bigint: true });
  const grant = { id: randomUUID(), path: toNamespacedPath(folder),
    identity: [JSON.rawJSON(String(dev)), JSON.rawJSON(String(ino))] };
  await writeFile(join(process.env.LOCALAPPDATA, 'com.claycosmos.nodalstudio', 'docs', 'folders.json'),
    JSON.stringify([grant]), { flag: 'wx' });

  async function waitFor(expression, description) {
    for (let i = 0; i < 60; i++) {
      if (await evaluate(`Boolean(${expression})`)) return;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.fail(`Docs: ${description}`);
  }
  await verifyWorkspace('docs', '.docs-recent button');
  await evaluate(`document.querySelector('.docs-recent button').click()`);
  await waitFor(`document.querySelector('.docs-tree-item')?.textContent.includes('指南.md')`, 'missing Unicode file');
  for (const selector of ['.docs-project-header header', '.docs-tree', '.docs-tree-item']) {
    // Use a cancelable event to include the app-wide native menu suppression.
    await evaluate(`document.querySelector('${selector}').dispatchEvent(new MouseEvent('contextmenu',
      { bubbles: true, cancelable: true, button: 2, clientX: 90, clientY: 155 }))`);
    await waitFor(`document.querySelector('.schema-object-menu [role=menuitem]')`, `no menu on ${selector}`);
    const labels = await evaluate(`document.querySelector('.schema-object-menu').innerText`);
    assert.match(labels, /New File|新建文件/);
    assert.match(labels, /Copy Path|复制路径/);
    assert.equal(/Move to Trash|移到废纸篓/.test(labels), selector === '.docs-tree-item');
    await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitFor(`!document.querySelector('.schema-object-menu')`, 'Escape failed to dismiss menu');
  }
  await evaluate(`document.querySelector('.docs-search input').focus()`);
  await command('Input.insertText', { text: 'DocsProbe' });
  const hit = `document.querySelector('.docs-hit[title="指南.md"][data-docs-line="3"]')`;
  await waitFor(`${hit}?.textContent.includes('DocsProbeBefore')`, 'body search or line number');
  await writeFile(file, '# Guide\n\nDocsProbeAfter\n');
  await waitFor(`${hit}?.textContent.includes('DocsProbeAfter')`, 'external edit was not reflected in results');
  const screenshot = await command('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(output, 'windows-docs.png'), Buffer.from(screenshot.data, 'base64'));
}
try {
  const workspaceReady = `(() => {
    const selected = document.querySelector('#root .app-shell > .topbar .segmented button[data-navigation-item][aria-pressed="true"]');
    const workspace = document.querySelector('#root .app-shell > .workspace');
    const visible = element => Boolean(element?.getClientRects().length && getComputedStyle(element).visibility === 'visible');
    return visible(selected) && visible(workspace) && Boolean(selected.innerText.trim() && workspace.innerText.trim());
  })()`;
  let rendered = false;
  for (let attempt = 0; attempt < 30 && !rendered; attempt++) {
    rendered = await evaluate(workspaceReady);
    if (!rendered) await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!rendered) {
    const screenshot = await command('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(output, `windows-${phase}-unready.png`), Buffer.from(screenshot.data, 'base64'));
  }
  assert(rendered, 'Installed application workspace and active navigation did not render');
  const runtime = await invoke('get_runtime_info');
  assert.equal(runtime.kind, 'desktop');
  if (expectedVersion) assert.equal(runtime.version, expectedVersion, 'Installed application version mismatch');
  const diagnostics = await invoke('get_diagnostic_info');
  assert.equal(diagnostics.target, 'windows');
  const settings = await invoke('get_settings', { input: { sourceId: null } });
  const checks = ['installed WebView2 UI rendered', 'native IPC works', 'Windows runtime detected'];
  const receiptFile = join(output, 'smoke-source.json');
  if (phase === 'seed') {
    assert.deepEqual(await invoke('list_data_sources'), [], 'Smoke test requires an empty profile');
    assert.equal(typeof settings.app.general.theme, 'string', 'Theme setting contract changed');
    settings.app.general.theme = 'dark';
    await invoke('update_app_settings', { settings: settings.app });
    const saved = await invoke('get_settings', { input: { sourceId: null } });
    assert.equal(saved.app.general.theme, 'dark', 'Theme did not persist before restart');
    // Dummy endpoint: save only; never test/connect to this address.
    const profile = await invoke('save_data_source', { input: {
      id: null, displayName: 'Windows 持久化测试', host: '127.0.0.1', port: 1,
      database: 'smoke', username: 'smoke', password: 'Disposable-test-password-仅测试',
      databaseType: 'postgreSql', sslMode: 'require',
    } });
    await writeFile(receiptFile, JSON.stringify({ sourceId: profile.id }));
    const security = await invoke('get_security_status', { input: { sourceId: profile.id } });
    assert.equal(security.databaseCredentialConfigured, true);
    checks.push('SQLite settings and Unicode source saved', 'Credential Manager write visible');
  } else {
    const { sourceId } = JSON.parse(await readFile(receiptFile, 'utf8'));
    assert.equal(settings.app.general.theme, 'dark');
    const profiles = await invoke('list_data_sources');
    assert(profiles.some(profile => profile.id === sourceId && profile.displayName === 'Windows 持久化测试'));
    const security = await invoke('get_security_status', { input: { sourceId } });
    assert.equal(security.databaseCredentialConfigured, true);
    const update = await invoke('get_update_status');
    assert.equal(update.configured, false);
    assert.equal(update.canInstall, false);
    checks.push('settings/source survive restart', 'credential survives restart', 'automatic updates disabled');
    await invoke('delete_source_data', { input: {
      sourceId, selection: { connection: true, history: true, semantics: true }, removeDatabaseCredential: true,
    } });
    assert.deepEqual(await invoke('list_data_sources'), []);
    const cleared = await invoke('get_security_status', { input: { sourceId } });
    assert.equal(cleared.databaseCredentialConfigured, false);
    checks.push('source and disposable credential removed');
    await verifyDocs();
    checks.push('Docs recent folder, tree menus, grouped search, external changes in WebView2');
    for (const [mode, panel] of [
      ['agents', '.agents-workspace-main'],
      ['terminal', '.terminal-workspace'],
      ['explore', '.canvas-workspace-content .hero-card'],
      ['database', '.database-workbench'],
      ['code', 'section.code-review'],
      ['agents', '.agents-workspace-main'],
    ]) {
      await verifyWorkspace(mode, panel);
    }
    checks.push('all six desktop workspaces render and Agents can be reopened');
  }
  const screenshot = await command('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(output, `windows-${phase}.png`), Buffer.from(screenshot.data, 'base64'));
  await writeFile(join(output, `webview-${phase}.json`), JSON.stringify({ status: 'passed', runtime, checks }, null, 2));
  console.log(`${phase}: ${checks.join('; ')}`);
} finally {
  socket.close();
}
