import { newPrompt, referenceMap, promptParts, plainPrompt } from '../../shared/prompt-schema.js';
import { locateItem, readSidecar, saveItem } from '../../shared/sidecars.js';
import { fs, path } from '../../shared/runtime.js';
import { followTheme } from '../../shared/theme.js';
import { convertMetadata } from '../../shared/codec.js';
import { LRU } from '../../shared/lru.js';

const $ = id => document.getElementById(id);
const cache = new LRU(100), audio = $('audio'), preview = $('preview');
let current, request = 0, activeAudio, saving = false, selectTimer;
function scheduleSelect(force = false) {
  clearTimeout(selectTimer);
  selectTimer = setTimeout(() => selectItem(force), 80);
}
const cacheKey = (item, info) => JSON.stringify([item.id, info?.file, info?.mtimeMs, info?.size]);

function message(text = '', error = false) {
  $('status').textContent = text; $('status').classList.toggle('error', error);
}
function element(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function safeUrl(ref) {
  try { const url = new URL(ref.url); return ['https:', 'http:'].includes(url.protocol) ? url.href : ''; }
  catch { return ''; }
}
function picture(ref) {
  const img = element('img');
  img.alt = ref.label || ref.node_id;
  img.loading = 'lazy'; img.decoding = 'async';
  const url = safeUrl(ref);
  if (url) img.src = url;
  return img;
}
function hidePreview() { preview.hidden = true; preview.replaceChildren(); }
function showPreview(button, ref) {
  preview.replaceChildren(picture(ref), element('small', [ref.label, ref.width && ref.height ? ref.width + ' × ' + ref.height : ''].filter(Boolean).join(' · ')));
  preview.hidden = false;
  const anchor = button.getBoundingClientRect();
  preview.style.left = Math.max(4, Math.min(anchor.left, innerWidth - preview.offsetWidth - 4)) + 'px';
  const top = anchor.bottom + preview.offsetHeight < innerHeight ? anchor.bottom + 2 : anchor.top - preview.offsetHeight - 2;
  preview.style.top = Math.max(2, top) + 'px';
}
function audioState() {
  for (const button of document.querySelectorAll('[data-audio]')) {
    const playing = !audio.paused && button.dataset.audio === activeAudio;
    button.classList.toggle('playing', playing);
    button.setAttribute('aria-pressed', playing);
    button.title = (playing ? '暂停 ' : '试听 ') + button.dataset.label;
  }
}
async function toggleAudio(ref) {
  const url = safeUrl(ref);
  if (!url) { message('缺少可播放的音频地址', true); return; }
  if (activeAudio === ref.node_id && !audio.paused) { audio.pause(); return; }
  if (activeAudio !== ref.node_id) { audio.src = url; activeAudio = ref.node_id; }
  try { await audio.play(); }
  catch (error) { if (error.name !== 'AbortError') message('试听失败：' + error.message, true); }
}
for (const event of ['play', 'pause', 'ended']) audio.addEventListener(event, audioState);
function stopMedia() {
  hidePreview();
  activeAudio = null; audio.pause(); audio.removeAttribute('src'); audio.load();
}
function referenceButton(ref, thumbnail = false) {
  const isImage = ref.kind === 'images';
  const label = ref.label || ref.node_id;
  const btn = element('button', (isImage ? '🖼 ' : '🔊 ') + label, isImage ? 'chip' : 'chip audio');
  btn.title = label; btn.type = 'button';
  if (isImage) {
    if (thumbnail) {
      const img = picture(ref); img.className = 'thumb'; btn.replaceChildren(img);
    }
    for (const event of ['mouseenter', 'focus']) btn.addEventListener(event, () => showPreview(btn, ref));
    for (const event of ['mouseleave', 'blur']) btn.addEventListener(event, hidePreview);
  } else {
    btn.dataset.audio = ref.node_id; btn.dataset.label = label;
    btn.setAttribute('aria-pressed', 'false');
    btn.onclick = () => toggleAudio(ref);
  }
  return btn;
}
function renderStrip() {
  $('strip').replaceChildren();
  if (!$('assets').open || !current?.refs) return;
  const frag = document.createDocumentFragment();
  for (const ref of current.refs.values()) frag.append(referenceButton(ref, true));
  $('strip').append(frag);
  audioState();
}
$('assets').ontoggle = renderStrip;
function view() {
  const { doc } = current, g = doc.generation, m = doc.media, l = doc.libtv;
  current.refs = referenceMap(doc);
  $('view').hidden = false; $('editor').hidden = true;
  const badges = [g.model, g.resolution, g.ratio, g.duration_sec != null && g.duration_sec.toFixed(1) + 's',
    m.byte_size != null && (m.byte_size / 1048576).toFixed(1) + 'MB', l.version_count != null && 'v' + l.version_count];
  $('badges').replaceChildren(...badges.filter(Boolean).map(value => element('span', value, 'badge')));
  $('spec').hidden = !badges.some(Boolean) && !l.node_key;
  const trace = document.createDocumentFragment();
  for (const [key, value] of Object.entries(l)) {
    if (key === 'raw_node' || value == null || value === '') continue;
    trace.append(element('dt', key), element('dd', String(value)));
  }
  $('tracking').replaceChildren(trace);
  const frag = document.createDocumentFragment();
  for (const part of promptParts(doc.prompt, current.refs)) frag.append(typeof part === 'string' ? part : referenceButton(part));
  $('prompt').replaceChildren(frag);
  $('assets').hidden = !current.refs.size;
  $('asset-count').textContent = '参考资产 · ' + doc.references.images.length + ' 图 / ' + doc.references.audios.length + ' 音频';
  renderStrip();
}
function edit(text = current.doc.prompt, format = 'text') {
  stopMedia();
  $('view').hidden = true; $('editor').hidden = false;
  $('format').value = format; $('format').disabled = Boolean(current.invalid);
  $('edit-title').textContent = current.info ? '编辑提示词' : '新建提示词';
  $('cancel').hidden = !current.info || current.invalid;
  $('input').value = text; current.format = format; current.dirty = false;
}
async function selectItem(force = false) {
  const token = ++request;
  try {
    const selection = await eagle.item.getSelected();
    const item = selection.length === 1 ? selection[0] : null;
    if (token !== request) return;
    if (!force && current && current.item.id === item?.id && (current.dirty || saving) && !$('editor').hidden) return;
    if (!item) { current = null; stopMedia(); $('view').hidden = $('editor').hidden = true; message('请选择一项素材'); return; }
    if (current?.item.id !== item.id) {
      stopMedia(); current = null; $('view').hidden = $('editor').hidden = true; message('正在读取素材…');
    }
    const info = await locateItem(item), key = cacheKey(item, info);
    if (token !== request || (!force && key === current?.key)) return;
    let doc = info && cache.get(key), invalid = false, raw = '';
    if (info && !doc) {
      try { doc = await readSidecar(info, item.filePath); cache.set(key, doc); }
      catch (error) {
        if (info.ext !== 'yaml') throw error;
        raw = await fs.readFile(info.file, 'utf8'); invalid = error.message;
      }
    }
    if (token !== request) return;
    current = { item, info, key, invalid, doc: doc || newPrompt(path.basename(item.filePath)) };
    message(invalid || '', Boolean(invalid));
    if (invalid) edit(raw, 'yaml');
    else if (info) view();
    else edit();
  } catch (error) { if (token === request) message(error.message, true); }
}
$('input').oninput = () => { if (current) current.dirty = true; };
$('edit').onclick = () => { message(); edit(); $('input').focus(); };
$('cancel').onclick = () => { message(); selectItem(true); };
$('format').onchange = async () => {
  const state = current, format = $('format').value, input = $('input').value;
  $('input').disabled = $('format').disabled = true;
  try {
    if (format === 'yaml') {
      const text = await convertMetadata('dumpYaml', { ...state.doc, prompt: input });
      if (state === current) $('input').value = text;
    } else {
      const doc = await convertMetadata('parseYaml', input);
      if (state === current) { state.doc = doc; $('input').value = doc.prompt; }
    }
    state.format = format;
  } catch (error) {
    if (state === current) { $('format').value = state.format; message(error.message, true); }
  } finally { $('input').disabled = $('format').disabled = false; }
};
$('editor').onsubmit = async event => {
  event.preventDefault();
  if (!current || saving || $('input').disabled) return;
  const state = current, item = state.item, input = $('input').value;
  saving = true; $('cancel').disabled = true;
  $('save').disabled = $('input').disabled = $('format').disabled = true;
  try {
    const selected = await eagle.item.getSelected();
    if (selected.length !== 1 || selected[0].id !== item.id) throw Error('所选素材已改变，请重新选择');
    if (cacheKey(item, await locateItem(item)) !== state.key) {
      $('cancel').hidden = false;
      throw Error('伴生文件已被修改，请先复制草稿，再点取消以载入最新内容');
    }
    const pastedYaml = !state.info && /^schema_version\s*:/m.test(input);
    const doc = state.format === 'yaml' || pastedYaml ? await convertMetadata('parseYaml', input) : { ...state.doc, prompt: input };
    await saveItem(item, doc, (info, updated) => {
      Object.assign(state, { info, doc: updated, invalid: false, key: cacheKey(item, info) });
      cache.set(state.key, updated);
    });
    if (current === state) { view(); message('已保存'); }
  } catch (error) { if (current === state) message(error.message, true); }
  finally {
    saving = false; $('save').disabled = $('input').disabled = false;
    $('format').disabled = Boolean(current?.invalid);
    $('cancel').disabled = false;
  }
};
document.addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && !$('editor').hidden) {
    event.preventDefault(); $('editor').requestSubmit();
  }
  if (event.key === 'Escape') hidePreview();
});
async function copy(text) {
  try { await eagle.clipboard.writeText(text); message('已复制'); }
  catch (error) { message(error.message, true); }
}
$('raw').onclick = () => copy(current.doc.prompt);
$('plain').onclick = () => copy(plainPrompt(current.doc));
followTheme();
eagle.onPluginCreate(() => scheduleSelect());
eagle.onPluginShow?.(() => scheduleSelect());
eagle.onPluginRun?.(() => scheduleSelect());
eagle.onPluginHide?.(stopMedia);
eagle.onLibraryChanged?.(() => { cache.entries.clear(); scheduleSelect(true); });
window.addEventListener('focus', () => scheduleSelect());
window.addEventListener('blur', hidePreview);
selectItem();
