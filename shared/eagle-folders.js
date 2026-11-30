import { extension } from './canvas-assets.js';

// Bind by ID first. Name lookup is always scoped to a concrete parent.
function idOf(value) {
  return String((typeof value === 'object' ? value?.id : value) || '');
}
const validId = id => /^[A-Za-z0-9_-]+$/.test(id);
function parseTarget(input) {
  const value = input.trim();
  if (!value) return { selected: true };
  if (/^[\w+.-]+:\/\//.test(value)) {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const httpFolder = ['http:', 'https:'].includes(url.protocol) && local && /^\/folder\/?$/.test(url.pathname);
    const eagleFolder = url.protocol === 'eagle:' && url.hostname === 'folder';
    const id = url.searchParams.get('id') || (eagleFolder && url.pathname.slice(1));
    if ((!httpFolder && !eagleFolder) || !id || !validId(id) || url.searchParams.getAll('id').length > 1) {
      throw Error('无法识别 Eagle 文件夹链接，请在 Eagle 中重新复制文件夹链接');
    }
    return { id };
  }
  // Treat bare ASCII identifiers strictly as IDs, including unknown IDs.
  // Use ./Shots to request a single directory name explicitly.
  if (validId(value)) return { id: value };
  const segments = value.replace(/^\.\//, '').split('/').map(s => s.trim());
  if (segments.some(s => !s || s === '.' || s === '..' || /[:?&#\\]/.test(s))) {
    throw Error('请输入文件夹链接、文件夹 ID 或相对路径');
  }
  return { segments };
}

function folderMap(rows) {
  const byId = new Map();
  const traversed = new WeakSet(), parentHints = new Map();
  function visit(folder, enclosing) {
    const id = idOf(folder);
    if (!id || !folder?.name) return;
    const parent = idOf(folder.parent ?? folder.parentId ?? folder.parent_id);
    const previous = byId.get(id);
    byId.set(id, { name: folder.name, parent: enclosing || parent || previous?.parent || '' });
    if (traversed.has(folder)) return;
    traversed.add(folder);
    for (const child of folder.children || []) {
      if (typeof child === 'object') visit(child, id);
      else if (child) parentHints.set(idOf(child), id);
    }
  }
  for (const row of rows) visit(row, '');
  for (const [child, parent] of parentHints) if (byId.has(child)) byId.get(child).parent = parent;
  return byId;
}

export function folderChoices(rows) {
  const byId = folderMap(rows);
  return Array.from(byId, ([id, folder]) => {
    const parts = [folder.name], seen = new Set([id]);
    let parent = folder.parent;
    while (byId.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      const next = byId.get(parent);
      parts.push(next.name);
      parent = next.parent;
    }
    return { id, path: parts.reverse().join(' / ') };
  }).sort((a,b) => a.path.localeCompare(b.path));
}

export async function folderResolver(api, rootId = null, guard = () => {}, rootFolder) {
  const pending = new Map(), children = new Map();
  const key = (parent, name) => JSON.stringify([idOf(parent), name.normalize('NFC')]);
  const rows = await api.folder.getAll();
  for (const [id, row] of folderMap(rootFolder ? [...rows, rootFolder] : rows)) {
    const k = key(row.parent, row.name);
    if (!children.has(k)) children.set(k, new Set());
    children.get(k).add(id);
  }

  return async (segments, { create = true, start = rootId } = {}) => {
    let parent = start;
    for (const name of segments) {
      guard();
      const k = key(parent, name);
      const matches = children.get(k);
      if (matches?.size > 1) throw Error('同一父目录中已有多个「' + name + '」，请直接粘贴所需子目录的链接');
      if (matches?.size) { parent = matches.values().next().value; continue; }
      if (!pending.has(k)) {
        if (!create) return null;
        const creation = parent ? api.folder.createSubfolder(parent, { name }) : api.folder.create({ name });
        pending.set(k, Promise.resolve(creation).then(folder => {
          const id = idOf(folder);
          if (!id) throw Error('Eagle 未返回新文件夹 ID');
          children.set(k, new Set([id]));
          return id;
        }).finally(() => pending.delete(k)));
      }
      parent = await pending.get(k);
    }
    return parent;
  };
}

const documentFolder = '文档';
const projectTemplate = [
  ['图片', '包装设计素材'], ['图片', '图片素材'],
  ['导出', '小样'], ['导出', '成片'],
  ['视频', 'Aroll', '横屏'], ['视频', 'Aroll', '竖屏'], ['视频', 'Broll'], ['视频', '其他素材'],
  ['音频', 'BGM'], ['音频', '音效'], [documentFolder]
];
const documentExtensions = new Set(['txt', 'json', 'csv']);
const documentKinds = new Set(['text', 'script', 'storyboard', 'document']);

function category(asset) {
  const kind = asset.kind || asset.node.nodeType || asset.node.data.type;
  const params = asset.node.data.params || {};
  const ext = extension(asset);
  if (documentExtensions.has(ext) || (!ext && documentKinds.has(kind))) return [documentFolder];
  if (kind === 'image') return ['图片', '图片素材'];
  if (kind === 'audio') {
    const text = [asset.name, params.scene, params.audioTool, params.prompt].join(' ');
    return ['音频', /bgm|配乐|背景音乐|music/i.test(text) ? 'BGM' : '音效'];
  }
  if (kind === 'video') {
    const meta = asset.meta || {};
    const ratio = String(params.settings?.ratio || '').split(':').map(Number);
    const portrait = meta.width > 0 && meta.height > 0 ? meta.height > meta.width :
      ratio.length === 2 && ratio.every(n => n > 0) ? ratio[1] > ratio[0] : /竖/.test(asset.name);
    return ['视频', 'Aroll', portrait ? '竖屏' : '横屏'];
  }
  return [];
}

export async function destination(api, input, layout = 'template', guard = () => {}) {
  const target = parseTarget(input);
  let id = target.id, resolve;
  if (target.selected) {
    const selected = await api.folder.getSelected();
    if (selected?.length !== 1 || !selected[0].id) throw Error('请在 Eagle 侧栏选中一个文件夹，或粘贴目标文件夹链接');
    id = selected[0].id;
  } else if (target.segments) {
    resolve = await folderResolver(api, null, guard);
    id = await resolve(target.segments);
  }
  guard();
  const folder = await api.folder.getById(id);
  if (idOf(folder) !== id) throw Error('当前 Eagle 资源库找不到指定文件夹：' + id);
  guard();
  if (layout === 'direct') return { id, name: folder.name, forAsset: () => id };
  if (!['template', 'existing', 'create'].includes(layout)) throw Error('未知的素材存放方式');
  resolve ??= await folderResolver(api, id, guard, folder);
  if (layout === 'template') {
    for (const parts of projectTemplate) await resolve(parts, { start: id });
    guard();
  }
  return { id, name: folder.name, async forAsset(asset) {
    const parts = category(asset);
    const isDocument = parts[0] === documentFolder;
    if (layout !== 'template' && isDocument && folder.name === documentFolder) return id;
    return await resolve(parts, { start: id, create: isDocument || layout === 'create' }) || id;
  } };
}
