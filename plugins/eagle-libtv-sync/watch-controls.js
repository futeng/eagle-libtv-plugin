import { canvasId } from '../../shared/libtv-client.js';
import { assetDestination } from '../../shared/eagle-folders.js';
import { remoteImporter, createMediaIndex } from '../../shared/remote-import.js';
import { checkAssets } from '../../shared/video-watch.js';

export function bindAssetWatch(picker, manualBusy, compareDirectory, noticesFor) {
  const $ = id => document.getElementById(id);
  const button = $('watch'), update = $('update-watch'), message = $('watch-status');
  // Keep the existing key so an enabled receiver survives a plugin upgrade.
  const key = 'libtv-sync.video-watch.v1';
  let binding = null, timer, running = null, configuring = false, generation = 0;
  try { binding = JSON.parse(localStorage.getItem(key)); }
  catch { message.textContent = '请重新开启自动接收。'; }

  if (binding && binding.library === eagle.library.path && !picker.value().trim()) $('target').value = binding.folderId;
  function draftChanged() {
    if (binding) $('watch-config-message').textContent = '配置有修改，点「更新配置」后生效。';
  }
  function render() {
    button.textContent = binding ? '关闭自动接收' : '开启自动接收';
    update.hidden = !binding;
    $('watch-binding').textContent = binding ? '当前生效：' + binding.projectId + ' · 默认文件夹：' +
      binding.folderName + '（' + binding.folderId + '） · 自定义规则 ' + (binding.rules || '').split(/\r?\n/).filter(s => s.trim()).length + ' 条' : '';
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (binding && !configuring) timer = setTimeout(check, delay);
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
    async function prepare() {
      const routes = await assetDestination(eagle, active.folderId, active.layout, active.rules, guard, { validateRules: false });
      guard();
      const mediaIndex = await createMediaIndex(eagle, active.directory);
      guard();
      const consume = remoteImporter(eagle, { cli: active.cli, projectId: active.projectId, folder: routes.forAsset, mediaIndex, guard });
      return { routes, consume };
    }
    let setup;
    message.textContent = '正在检查画布素材…';
    const result = await checkAssets(active, async asset => {
      setup ??= prepare();
      const { routes, consume } = await setup;
      const root = await routes.projectFor(asset);
      guard();
      const status = await consume(asset);
      guard();
      if (status === 'success') {
        const notice = noticesFor(root.name);
        notice.record(asset.name, status);
        void notice.flush();
      }
      return status;
    }, guard);
    guard();
    localStorage.setItem(key, JSON.stringify(active));
    message.textContent = new Date().toLocaleTimeString() + ' · 本轮检查 ' + result.inspected + ' 个节点，入库 ' +
      result.imported + ' 项 · 已检查画布 ' + result.covered + '/' + result.total + ' 个节点' +
      (result.errors.length ? '。待重试：' + result.errors.join('；') : '');
  }
  function check() {
    if (!binding || running || configuring) return;
    if (manualBusy()) { schedule(30000); return; }
    const start = generation;
    running = poll(binding).catch(error => {
      if (start === generation) message.textContent = '自动接收：' + error.message;
    }).finally(() => { running = null; schedule(30000); });
  }
  async function apply() {
    if (configuring || manualBusy()) return;
    configuring = true;
    const start = ++generation;
    clearTimeout(timer);
    $('controls').disabled = true;
    let applied = false;
    try {
      const library = eagle.library.path;
      const projectId = canvasId($('project').value);
      if (!library) throw Error('请先打开 Eagle 资源库');
      const guard = () => {
        if (start !== generation || library !== eagle.library.path) throw Error('资源库已切换，请重新选择');
      };
      const layout = $('placement').value, rules = $('route-rules').value.trim();
      const cli = $('cli').value.trim() || 'libtv', directory = compareDirectory();
      const input = picker.value().trim();
      // Capture the user's sidebar selection at click time, before draining old work.
      let folderInput = input;
      if (!folderInput) {
        const selected = await eagle.folder.getSelected();
        if (selected?.length !== 1 || !selected[0].id) throw Error('请选中一个默认文件夹或粘贴链接');
        folderInput = selected[0].id;
      }
      message.textContent = '正在应用配置，等待上一轮任务结束…';
      if (running) await running;
      guard();
      const target = await assetDestination(eagle, folderInput, layout, rules, guard);
      guard();
      const next = { projectId, cli, layout, rules, library, folderId: target.id, folderName: target.name, directory };
      const same = binding && Object.entries(next).every(([k, v]) => k === 'folderName' || v === binding[k]);
      next.records = same ? binding.records : [];
      next.initialized = same && binding.initialized;
      localStorage.setItem(key, JSON.stringify(next));
      binding = next;
      if (!input) {
        $('target').value = target.id;
        localStorage.setItem('libtv-sync.target', target.id);
      }
      applied = true;
      render();
      $('watch-config-message').textContent = '配置已生效。';
    } catch (error) {
      $('watch-config-message').textContent = '配置未应用：' + error.message + (binding ? '。仍使用上方生效配置。' : '');
    } finally {
      configuring = false;
      $('controls').disabled = false;
      schedule(applied ? 0 : 30000);
    }
  }
  update.onclick = apply;
  button.onclick = () => {
    if (configuring || manualBusy()) return;
    if (!binding) return apply();
    localStorage.removeItem(key);
    binding = null;
    generation++;
    clearTimeout(timer);
    message.textContent = '自动接收已关闭。';
    $('watch-config-message').textContent = '';
    render();
  };
  render();
  schedule(0);
  eagle.onPluginShow(check);
  eagle.onPluginRun(() => { eagle.window.show(); check(); });
  return {
    draftChanged,
    libraryChanged() { generation++; schedule(0); },
    async pauseForManual() { generation++; clearTimeout(timer); if (running) await running; },
    resume() { schedule(30000); },
    configuring: () => configuring
  };
}
