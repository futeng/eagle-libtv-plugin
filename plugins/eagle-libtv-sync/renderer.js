import { importNotice } from './import-notice.js';
import { bindAssetWatch } from './watch-controls.js';
import { bindFolderPicker } from './folder-picker.js';
import { followTheme } from '../../shared/theme.js';
import { assetDestination } from '../../shared/eagle-folders.js';
import { remoteImporter } from '../../shared/sync.js';
import { createMediaIndex } from '../../shared/remote-import.js';
import { inventory, outputs } from '../../shared/canvas-assets.js';
import { canvasId, enumerateNodes, filterNodesByAge, nodeTimestamp } from '../../shared/libtv-client.js';
import { runPool } from '../../shared/downloader.js';
const $ = id => document.getElementById(id);
let compareRoot = '', libraryGeneration = 0, activeAbort = null;
const nodeCache = project => ({ get() { const v = localStorage.getItem('libtv-sync.nodes.' + project); return v ? JSON.parse(v) : null; }, set(v) { localStorage.setItem('libtv-sync.nodes.' + project, JSON.stringify(v)); } });
followTheme();
const storageKey = field => 'libtv-sync.' + field;
for (const field of ['cli', 'project', 'target', 'route-rules', 'placement']) {
  $(field).value = localStorage.getItem(storageKey(field)) ?? $(field).value;
}
for (const field of ['route-rules', 'placement']) {
  $(field).onchange = () => localStorage.setItem(storageKey(field), $(field).value);
}
$('cli').oninput = () => localStorage.setItem(storageKey('cli'), $('cli').value.trim());
$('project').oninput = () => {
  try { localStorage.setItem(storageKey('project'), canvasId($('project').value)); }
  catch { localStorage.removeItem(storageKey('project')); }
};
const noticeSetting = $('notify-success');
noticeSetting.checked = localStorage.getItem(storageKey('notify')) !== 'off';
noticeSetting.onchange = () => localStorage.setItem(storageKey('notify'), noticeSetting.checked ? 'on' : 'off');
const noticesFor = folder => importNotice(eagle, () => noticeSetting.checked, folder);
const picker = bindFolderPicker(eagle, value => {
  localStorage.setItem(storageKey('target'), value);
  watch.draftChanged();
});
const watch = bindAssetWatch(picker, () => Boolean(activeAbort), () => compareRoot, noticesFor);
for (const field of ['project','cli','placement','route-rules']) $(field).addEventListener('input', watch.draftChanged);
function setCompareDirectory(value) {
  compareRoot = value;
  $('compare-root').textContent = value || '仅比对当前 Eagle 库';
  $('clear-compare').hidden = !value;
}
setCompareDirectory(localStorage.getItem(storageKey('compare-root')) || '');
function changeCompareDirectory(value) {
  setCompareDirectory(value);
  localStorage.setItem(storageKey('compare-root'), value);
  watch.draftChanged();
}
let lastFolderId = '';
eagle.onLibraryChanged(() => {
  libraryGeneration++;
  watch.libraryChanged();
  picker.close();
  lastFolderId = '';
  $('open-target').hidden = true;
});
$('open-target').onclick = async () => {
  try { if (lastFolderId) await eagle.folder.open(lastFolderId); }
  catch (error) { $('phase').textContent = '打开文件夹失败：' + error.message; }
};
$('form').addEventListener('invalid', event => {
  if ($('advanced').contains(event.target)) $('advanced').open = true;
}, true);
$('scope').onchange = () => { const selected = $('scope').value === 'selected'; $('node-field').hidden = !selected; $('nodes').required = selected; };
$('compare').onclick = async () => { try { const s = await eagle.dialog.showOpenDialog({ properties: ['openDirectory'] }); if (!s.canceled && s.filePaths.length) { changeCompareDirectory(s.filePaths[0]); } } catch (e) { $('compare-root').textContent = e.message; } };
$('clear-compare').onclick = () => changeCompareDirectory('');
$('pool').oninput = () => $('count').textContent = $('pool').value;
$('copy-errors').onclick = async () => { try { await navigator.clipboard.writeText($('log').textContent.trim()); $('copy-errors').textContent = '已复制'; setTimeout(() => $('copy-errors').textContent = '复制日志', 1200); } catch { $('phase').textContent = '复制失败，请手动复制'; } };
$('cancel').onclick = () => activeAbort?.abort();
$('form').onsubmit = async event => {
  event.preventDefault();
  if (activeAbort || watch.configuring()) return;
  const abort = new AbortController();
  activeAbort = abort;
  picker.close();
  lastFolderId = '';
  $('open-target').hidden = true;
  $('progress').hidden = false;
  $('errors').open = false;
  $('controls').disabled = true;
  $('cancel').hidden = false;
  $('start').hidden = true;
  const generation = libraryGeneration;
  const syncStartedAt = Date.now();
  const hours = Number($('age-hours').value);
  function guard() {
    if (abort.signal.aborted) throw Error('同步已取消');
    if (generation !== libraryGeneration) throw Error('资源库已切换，请重新同步');
  }
  const concurrency = Number($('pool').value);
  const counts = { success: 0, skipped: 0, failed: 0 };
  const notices = new Map();
  let inventoryReady = false;
  let downloads = 0, reused = 0;
  let total = 0, bytes = 0, speed = 0, last = performance.now(), scanFailures = 0;
  function paint() {
    const done = counts.success + counts.skipped + counts.failed;
    $('bar').max = total || 1;
    $('bar').value = done;
    $('totals').textContent = done + ' / ' + total;
    for (const [key, value] of Object.entries(counts)) $(key).textContent = value;
    $('failed').textContent = counts.failed + scanFailures;
    $('transfer').hidden = !inventoryReady;
    $('transfer').textContent = '下载 ' + downloads + ' 项 · 本地复用 ' + reused + ' 项' +
      (speed > 0 ? ' · ' + speed.toFixed(1) + ' MB/s' : '');
  }
  function log(value) {
    $('errors').hidden = false;
    $('log').append(document.createTextNode(value + '\n'));
  }
  function scanError(key, error) { scanFailures++; log(key + ' · ' + error.message); }
  $('errors').hidden = true;
  $('inventory').hidden = true;
  $('log').replaceChildren();
  $('destination').textContent = '';
  $('phase').textContent = '正在确认目标文件夹';
  paint();
  const timer = setInterval(() => {
    const now = performance.now();
    speed = bytes / 1048576 * 1000 / (now - last);
    bytes = 0; last = now; paint();
  }, 350);
  try {
    await watch.pauseForManual();
    guard();
    const projectId = canvasId($('project').value), cli = $('cli').value.trim() || 'libtv';
    const layout = $('placement').value;
    if (layout === 'template') $('phase').textContent = '正在检查并补齐项目目录';
    const target = await assetDestination(eagle, picker.value(), layout, $('route-rules').value, guard);
    guard();
    lastFolderId = target.id;
    $('destination').textContent = '默认文件夹：' + target.name + ' · ' + target.id;
    const names = $('scope').value === 'all' ? null : $('nodes').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const allowNames = $('name-match').checked;
    const processed = new Set();
    const assetKey = asset => JSON.stringify([asset.node.nodeKey, asset.index, asset.urlKey]);
    let importer;
    async function prepare(assets) {
      const mediaIndex = await createMediaIndex(eagle, compareRoot, allowNames, (n,e) => log(n + ' · ' + e.message), assets);
      guard();
      return remoteImporter(eagle, { projectId, cli, folder: target.forAsset, mediaIndex,
        overwrite: $('overwrite').checked, signal: abort.signal, guard, onBytes: n => { bytes += n; },
        onTransfer(type) { if (type === 'download') downloads++; else if (type === 'local') reused++; } });
    }
    async function syncAsset(asset, assets) {
      guard();
      importer ??= prepare(assets);
      const consume = await importer;
      guard();
      const root = await target.projectFor(asset);
      const status = await consume(asset);
      if (status === 'success') {
        if (!notices.has(root.id)) notices.set(root.id, noticesFor(root.name));
        notices.get(root.id).record(asset.name, status);
      }
      return status;
    }
    function recordResult(asset, result) {
      counts[result.status]++;
      if (result.error) log(asset.name + ' · ' + result.error.message);
    }
    // Primary outputs can start immediately. Reconcile references across the
    // whole canvas later. Name-only matching requires the complete inventory.
    async function importOutputs(node) {
      guard();
      if (!filterNodesByAge([node], hours, syncStartedAt).length) return;
      for (const asset of outputs(node)) {
        const key = assetKey(asset);
        if (processed.has(key)) continue;
        processed.add(key);
        inventoryReady = true;
        total++;
        try { recordResult(asset, { status: await syncAsset(asset, []) }); }
        catch (error) { recordResult(asset, { status: 'failed', error }); }
      }
    }
    const nodes = await enumerateNodes(names, { projectId, cli, concurrency, cache: names === null ? nodeCache(projectId) : null, forceRefresh: names === null, signal: abort.signal, onNode: allowNames ? null : importOutputs },
      (done, size) => { guard(); $('phase').textContent = '枚举节点 ' + done + ' / ' + size; }, scanError);
    const filtered = filterNodesByAge(nodes, hours, syncStartedAt);
    const { assets, empty } = inventory(filtered, scanError);
    total = assets.length;
    inventoryReady = true;
    $('inventory').hidden = false;
    const windowLabel = hours > 0 ? '最近 ' + hours + ' 小时命中 ' : '选中 ';
    const undated = hours > 0 ? nodes.filter(node => !nodeTimestamp(node)).length : 0;
    $('inventory').textContent = '枚举 ' + nodes.length + ' 个节点，' + windowLabel + filtered.length +
      ' 个 · ' + total + ' 个产物及引用 · ' + empty + ' 个节点无独立文件' +
      (undated ? ' · ' + undated + ' 个节点缺少时间，已排除' : '');
    if (!total && !scanFailures) {
      guard();
      $('phase').textContent = layout === 'template' ? '目录已就绪，本次没有待同步素材' : '本次没有待同步素材';
      return;
    }
    const remaining = assets.filter(asset => !processed.has(assetKey(asset)));
    $('phase').textContent = '正在同步素材';
    await runPool(remaining, concurrency, asset => syncAsset(asset, assets), recordResult, abort.signal);
    guard();
    $('phase').textContent = counts.failed || scanFailures ? '同步结束，部分素材失败' : '同步完成';
  } catch (error) {
    log(error.message);
    $('phase').textContent = abort.signal.aborted ? '已停止同步' : '同步中止';
    $('errors').open = true;
  } finally {
    clearInterval(timer);
    if (generation === libraryGeneration) for (const notice of notices.values()) void notice.flush();
    activeAbort = null;
    watch.resume();
    $('cancel').hidden = true;
    $('start').hidden = false;
    $('controls').disabled = false;
    $('open-target').hidden = !lastFolderId;
    speed = 0; paint();
  }
};
