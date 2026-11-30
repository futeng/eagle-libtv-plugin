import { folderChoices } from '../../shared/eagle-folders.js';

export function bindFolderPicker(api, remember) {
  const el = id => document.getElementById(id);
  const input = el('target'), panel = el('folder-picker'), trigger = el('browse');
  const search = el('folder-search'), results = el('folder-results'), message = el('folder-message');
  let choices = [], request = 0, selectedId = '';

  function close() {
    request++;
    choices = [];
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    results.replaceChildren();
  }

  function choose(id, label) {
    selectedId = id;
    input.value = label;
    remember(id);
    close();
    trigger.focus();
  }

  function render() {
    const words = search.value.trim().toLowerCase().split(/\s+/);
    const matches = choices.filter(row => words.every(word => row.search.includes(word)));
    const fragment = document.createDocumentFragment();
    for (const row of matches.slice(0, 50)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = row.label;
      button.onclick = () => choose(row.id, row.path);
      fragment.append(button);
    }
    results.replaceChildren(fragment);
    message.textContent = matches.length > 50 ? '显示前 50 个，请输入名称缩小范围。' :
      matches.length ? '' : '没有匹配的文件夹。';
  }

  trigger.onclick = async () => {
    if (!panel.hidden) { close(); return; }
    const token = ++request;
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    search.value = '';
    search.focus();
    message.textContent = '正在读取当前资源库…';
    try {
      const rows = folderChoices(await api.folder.getAll());
      if (request !== token) return;
      const paths = new Set(), repeated = new Set();
      for (const { path } of rows) {
        if (paths.has(path)) repeated.add(path);
        paths.add(path);
      }
      choices = rows.map(({ id, path }) => ({
        id, path, search: (path + ' ' + id).toLowerCase(), label: repeated.has(path) ? path + ' · ' + id : path
      }));
      render();
    } catch (error) {
      if (request === token) message.textContent = '读取文件夹失败：' + error.message;
    }
  };
  search.oninput = () => { if (choices.length) render(); };
  search.onkeydown = event => {
    if (event.key === 'Enter' || event.key === 'ArrowDown') {
      event.preventDefault();
      if (event.key === 'Enter' && results.childElementCount === 1) results.firstElementChild.click();
      else results.firstElementChild?.focus();
    }
  };
  panel.onkeydown = event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); trigger.focus(); }
  };
  el('use-current').onclick = () => choose('', '');
  input.oninput = () => { selectedId = ''; remember(input.value.trim()); close(); };
  return { close, value: () => selectedId || input.value };
}
