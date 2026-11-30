import { bindFolderPicker } from './folder-picker.js';
import { followTheme } from '../../shared/theme.js';
import { destination } from '../../shared/eagle-folders.js';
import { remoteImporter } from '../../shared/sync.js';
import { createMediaIndex } from '../../shared/remote-import.js';
import { inventory } from '../../shared/canvas-assets.js';
import { canvasId, enumerateNodes, filterNodesByAge } from '../../shared/libtv-client.js';
import { runPool } from '../../shared/downloader.js';
const $ = id => document.getElementById(id);
let compareRoot = '', libraryGeneration = 0, activeAbort = null;
const nodeCache = project => ({ get() { const v = localStorage.getItem('libtv-sync.nodes.' + project); return v ? JSON.parse(v) : null; }, set(v) { localStorage.setItem('libtv-sync.nodes.' + project, JSON.stringify(v)); } });
followTheme();
const storageKey = field => 'libtv-sync.' + field;
for (const field of ['cli', 'project', 'target']) {
  $(field).value = localStorage.getItem(storageKey(field)) ?? $(field).value;
}
$('cli').oninput = () => localStorage.setItem(storageKey('cli'), $('cli').value.trim());
$('project').oninput = () => {
  try { localStorage.setItem(storageKey('project'), canvasId($('project').value)); }
  catch { localStorage.removeItem(storageKey('project')); }
};
const picker = bindFolderPicker(eagle, value => localStorage.setItem(storageKey('target'), value));
let lastFolderId = '';
eagle.onLibraryChanged(() => {
  libraryGeneration++;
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
$('compare').onclick = async () => { try { const s = await eagle.dialog.showOpenDialog({ properties: ['openDirectory'] }); if (!s.canceled && s.filePaths.length) { compareRoot = s.filePaths[0]; $('compare-root').textContent = compareRoot; $('clear-compare').hidden = false; } } catch (e) { $('compare-root').textContent = e.message; } };
$('clear-compare').onclick = () => { compareRoot = ''; $('compare-root').textContent = '仅比对当前 Eagle 库'; $('clear-compare').hidden = true; };
$('pool').oninput = () => $('count').textContent = $('pool').value;
$('copy-errors').onclick = async () => { try { await navigator.clipboard.writeText($('log').textContent.trim()); $('copy-errors').textContent = '已复制'; setTimeout(() => $('copy-errors').textContent = '复制日志', 1200); } catch { $('phase').textContent = '复制失败，请手动复制'; } };
$('cancel').onclick = () => activeAbort?.abort();
$('form').onsubmit = async event => {
  event.preventDefault();
  if (activeAbort) return;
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
  function guard() {
    if (abort.signal.aborted) throw Error('同步已取消');
    if (generation !== libraryGeneration) throw Error('资源库已切换，请重新同步');
  }
  const concurrency = Number($('pool').value);
  const counts = { success: 0, skipped: 0, failed: 0 };
  let downloads = 0, reused = 0, measured = false;
  let total = 0, bytes = 0, speed = 0, last = performance.now(), scanFailures = 0;
  function paint() {
    const done = counts.success + counts.skipped + counts.failed;
    $('bar').max = total || 1;
    $('bar').value = done;
    $('totals').textContent = done + ' / ' + total;
    for (const [key, value] of Object.entries(counts)) $(key).textContent = value;
    $('failed').textContent = counts.failed + scanFailures;
    $('transfer').hidden = !downloads && !reused && !measured;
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
    const projectId = canvasId($('project').value), cli = $('cli').value.trim() || 'libtv';
    const target = await destination(eagle, picker.value(), $('placement').value, guard);
    guard();
    lastFolderId = target.id;
    $('destination').textContent = '目标：' + target.name + ' · ' + target.id;
    const names = $('scope').value === 'all' ? null : $('nodes').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const nodes = await enumerateNodes(names, { projectId, cli, concurrency, cache: names === null ? nodeCache(projectId) : null },
      (done, size) => { guard(); $('phase').textContent = '枚举节点 ' + done + ' / ' + size; }, scanError);
    const filtered = filterNodesByAge(nodes, Number($('age-hours').value));
    const { assets, empty } = inventory(filtered, scanError);
    total = assets.length;
    $('inventory').hidden = false;
    $('inventory').textContent = '枚举 ' + nodes.length + ' 个节点，筛选后 ' + filtered.length + ' 个 · ' +
      total + ' 个产物及引用 · ' + empty + ' 个节点无独立文件';
    const mediaIndex = await createMediaIndex(eagle, compareRoot, $('name-match').checked, (n,e) => log(n + ' · ' + e.message), assets);
    guard();
    const consume = remoteImporter(eagle, { projectId, cli, watermark: 'false', folder: target.forAsset,
      mediaIndex, overwrite: $('overwrite').checked, signal: abort.signal, guard, onBytes: n => { measured = true; bytes += n; },
      onTransfer(type) { if (type === 'download') downloads++; else if (type === 'local') reused++; } });
    $('phase').textContent = '正在同步素材';
    await runPool(assets, concurrency, consume, (asset, result) => {
      counts[result.status]++;
      if (result.error) log(asset.name + ' · ' + result.error.message);
    }, abort.signal);
    guard();
    $('phase').textContent = counts.failed || scanFailures ? '同步结束，部分素材失败' : '同步完成';
  } catch (error) {
    log(error.message);
    $('phase').textContent = abort.signal.aborted ? '已停止同步' : '同步中止';
    $('errors').open = true;
  } finally {
    clearInterval(timer);
    activeAbort = null;
    $('cancel').hidden = true;
    $('start').hidden = false;
    $('controls').disabled = false;
    $('open-target').hidden = !lastFolderId;
    speed = 0; paint();
  }
};
