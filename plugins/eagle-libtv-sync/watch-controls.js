import { canvasId } from '../../shared/libtv-client.js';
import { destination } from '../../shared/eagle-folders.js';
import { remoteImporter, createMediaIndex } from '../../shared/remote-import.js';
import { checkVideos } from '../../shared/video-watch.js';

export function bindVideoWatch(picker, manualBusy, compareDirectory, noticesFor) {
  const $ = id => document.getElementById(id);
  const button = $('watch'), message = $('watch-status');
  const key = 'libtv-sync.video-watch.v1';
  let binding = null, timer, running = null, configuring = false, generation = 0;
  try { binding = JSON.parse(localStorage.getItem(key)); }
  catch { message.textContent = '请重新开启自动收视频。'; }

  function render() {
    button.textContent = binding ? '关闭自动收视频' : '自动收新视频';
    if (binding) message.textContent = '正在关注 ' + binding.projectId + ' → ' + binding.folderName;
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (binding) timer = setTimeout(check, delay);
  }
  async function poll(active) {
    if (eagle.library.path !== active.library) {
      message.textContent = '已暂停，等待打开绑定的 Eagle 资源库。';
      return;
    }
    const start = generation;
    function guard() {
      if (active !== binding || start !== generation || eagle.library.path !== active.library) throw Error('本轮检查已停止');
    }
    const notice = noticesFor(active.folderName);
    let importer;
    async function prepare() {
      const target = await destination(eagle, active.folderId, active.layout, guard);
      guard();
      const mediaIndex = await createMediaIndex(eagle, active.directory);
      guard();
      return remoteImporter(eagle, { cli: active.cli, projectId: active.projectId, folder: target.forAsset, mediaIndex, guard });
    }
    message.textContent = '正在检查新视频 → ' + active.folderName;
    const result = await checkVideos(active, async asset => {
      importer ??= prepare();
      const consume = await importer;
      guard();
      const status = await consume(asset);
      guard();
      notice.record(asset.name, status);
      void notice.flush();
      return status;
    }, guard);
    guard();
    localStorage.setItem(key, JSON.stringify(active));
    message.textContent = new Date().toLocaleTimeString() + ' · 检查 ' + result.inspected + ' 个视频，入库 ' +
      result.imported + ' 项 → ' + active.folderName + (result.errors.length ? '。下轮重试：' + result.errors.join('；') : '');
  }
  function check() {
    if (!binding || running) return;
    if (manualBusy() || configuring) { schedule(30000); return; }
    const active = binding;
    running = poll(active).catch(error => {
      if (binding === active) message.textContent = '自动收视频：' + error.message;
    }).finally(() => { running = null; schedule(30000); });
  }
  button.onclick = async () => {
    if (configuring || manualBusy()) return;
    if (binding) {
      localStorage.removeItem(key);
      binding = null;
      generation++;
      clearTimeout(timer);
      message.textContent = '自动收视频已关闭。';
      render();
      return;
    }
    configuring = true;
    button.disabled = true;
    try {
      if (running) await running;
      const projectId = canvasId($('project').value);
      const library = eagle.library.path;
      if (!library) throw Error('请先打开 Eagle 资源库');
      const start = generation;
      const guard = () => {
        if (start !== generation || library !== eagle.library.path) throw Error('资源库已切换，请重新选择');
      };
      const layout = $('placement').value;
      const cli = $('cli').value.trim() || 'libtv';
      const target = await destination(eagle, picker.value(), layout, guard);
      guard();
      const next = { projectId, cli, layout, library, folderId: target.id, folderName: target.name,
        directory: compareDirectory(), startedAt: Date.now(), records: [] };
      localStorage.setItem(key, JSON.stringify(next));
      binding = next;
      render();
      schedule(0);
    } catch (error) { message.textContent = error.message; }
    finally { configuring = false; button.disabled = false; }
  };
  render();
  schedule(0);
  eagle.onPluginShow(check);
  eagle.onPluginRun(() => {
    eagle.window.show();
    check();
  });
  return {
    libraryChanged() { generation++; schedule(0); },
    async pauseForManual() {
      generation++;
      clearTimeout(timer);
      if (running) await running;
    },
    resume() { schedule(30000); },
    configuring: () => configuring
  };
}
