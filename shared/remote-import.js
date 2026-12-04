import { fs, native, path } from './runtime.js';
import { download, runPool } from './downloader.js';
import { mapNode } from './prompt-schema.js';
import { convertMetadata } from './codec.js';
import { atomicWrite, companion, locateItem, readSidecar, statIfPresent, summary } from './sidecars.js';
import { attach, getImported, save } from './eagle-items.js';
import { downloadNode } from './libtv-client.js';
import { extension, extensions, outputs, urlIdentity, hash } from './canvas-assets.js';

function add(index, key, value) {
  if (!key) return;
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(value);
}
function tag(item, prefix) { return item.tags?.find(t => t.startsWith(prefix))?.slice(prefix.length); }
function dStatus(node) { const value = node?.data?.taskInfo?.status; return Number.isInteger(value) ? value : ''; }
function byName(name, ext, size) {
  const suffix = path.extname(name || '').slice(1).toLowerCase();
  const stem = suffix && suffix === ext ? path.parse(name).name : name;
  return JSON.stringify([stem, ext === 'jpeg' ? 'jpg' : ext, size]);
}
function suffix(name) { return path.extname(name || '').slice(1).toLowerCase(); }
function stem(name, ext) {
  return (ext && suffix(name) === ext ? path.parse(name).name : name || '').normalize('NFC');
}
function itemExtension(item) { return item.ext?.toLowerCase() || suffix(item.filePath); }
function fileKey(folder, name, ext) {
  return folder && ext && JSON.stringify([folder, stem(name, ext), ext]);
}
function version(a) { return a.node.data.nodeHistory?.currentVersionId || 'fallback-' + (a.resourceId || a.node.data.taskInfo?.taskId || a.urlKey); }

async function validFile(file, size, allowEmpty) {
  const stat = file && await statIfPresent(file);
  return stat?.isFile() && (stat.size > 0 || allowEmpty) && (!(size > 0) || size === stat.size);
}
export async function createMediaIndex(api, directory, allowNames = false, onWarning = () => {}, assets = []) {
  const keys = new Map(), sources = new Map(), names = new Map(), folderFiles = new Map();
  function record(item) {
    if (item.isDeleted) return;
    for (const folder of item.folders || []) add(folderFiles, fileKey(folder, item.name, itemExtension(item)), item.id);
    add(keys, tag(item, 'libtv:key:'), item.id);
    for (const t of item.tags || []) {
      if (t.startsWith('libtv:url:') || t.startsWith('libtv:res:')) add(sources, t, item.id);
    }
    if (/^https?:/i.test(item.url || '')) add(sources, 'libtv:url:' + urlIdentity(item.url), item.id);
  }
  function indexDoc(doc, source) {
    if (doc.libtv.resource_id) add(sources, 'libtv:res:' + doc.libtv.resource_id, source);
    if (doc.media.source_url) add(sources, 'libtv:url:' + urlIdentity(doc.media.source_url), source);
    const l = doc.libtv;
    if (l.project_id && l.node_key && l.version_id) {
      add(sources, JSON.stringify([l.project_id, l.node_key, l.version_id, l.output_index || 0]), source);
    }
  }
  const rows = await api.item.get({ fields: ['id','url','tags','name','ext','size','folders','isDeleted'] });
  const legacy = [];
  for (const item of rows) {
    if (item.isDeleted) continue;
    record(item);
    if (!tag(item, 'libtv:url:') && (tag(item, 'libtv:key:') || /^file:/i.test(item.url))) legacy.push(item.id);
    if (allowNames && item.size > 0) add(names, byName(item.name, item.ext, item.size), item.id);
  }
  await runPool(legacy, 4, async id => {
    const item = await api.item.getById(id);
    if (!item || item.isDeleted || !await statIfPresent(item.filePath)) return;
    const info = await locateItem(item);
    if (info?.ext === 'yaml') indexDoc(await readSidecar(info, item.filePath), id);
  }, (id, { error }) => { if (error) onWarning(id, error); });
  if (directory) {
    const stack = [directory];
    while (stack.length) {
      const dir = stack.pop();
      for await (const entry of await fs.opendir(dir)) {
        if (entry.name.startsWith('.')) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) { stack.push(file); continue; }
        const ext = path.extname(file).slice(1).toLowerCase();
        if (!entry.isFile() || !extensions.has(ext) || entry.name === 'libtv-sync-state.json') continue;
        const info = await statIfPresent(companion(file));
        const local = { file };
        if (info) {
          try {
            const doc = await readSidecar({ file: companion(file), ext: 'yaml' }, file);
            local.resourceId = doc.libtv.resource_id;
            local.size = doc.media.byte_size;
            indexDoc(doc, local);
          } catch (error) { onWarning(entry.name, error); }
        } else if (allowNames) {
          const stat = await fs.stat(file);
          add(names, byName(path.parse(file).name, ext, stat.size), local);
        }
      }
    }
  }
  // Same-name matching also needs a unique remote candidate.
  const remoteNames = new Map();
  for (const a of assets) add(remoteNames, byName(a.name, extension(a), a.meta.byteSize), a.urlKey);
  for (const [key, candidates] of remoteNames) if (candidates.size > 1) names.delete(key);
  return { keys, sources, names, folderFiles, record };
}

async function existingItem(api, index, a, project, ver) {
  for (const id of index.keys.get(a.node.nodeKey) || []) {
    const item = await api.item.getById(id);
    if (!item || item.isDeleted) continue;
    const scope = tag(item, 'libtv:project:');
    if (scope && scope !== project) continue;
    if (Number(tag(item, 'libtv:output:') || 0) !== a.index) continue;
    const stored = tag(item, 'libtv:ver:');
    const legacy = 'fallback-' + (a.resourceId || a.node.data.taskInfo?.taskId || a.node.data._updatedAtMs ||
      (a.url && hash(new URL(a.url).pathname)));
    if (stored !== ver && (scope || a.node.data.nodeHistory?.currentVersionId || stored !== legacy)) continue;
    if (!scope) {
      const info = await locateItem(item);
      if (info?.ext !== 'yaml' || (await readSidecar(info, item.filePath)).libtv.project_id !== project) continue;
    }
    return item;
  }
}
function sourceTags(a) {
  return [a.resourceId && 'libtv:res:' + a.resourceId, 'libtv:url:' + a.urlKey].filter(Boolean);
}
async function localSource(api, index, a, projectId) {
  const candidates = new Set();
  const lookup = [...sourceTags(a), JSON.stringify([projectId, a.node.nodeKey, version(a), a.index])];
  for (const t of lookup) for (const value of index.sources.get(t) || []) candidates.add(value);
  const nameMatches = index.names.get(byName(a.name, extension(a), a.meta.byteSize));
  if (nameMatches?.size === 1) candidates.add([...nameMatches][0]);
  for (const value of candidates) {
    const item = typeof value === 'string' ? await api.item.getById(value) : null;
    if (typeof value === 'string' && (!item || item.isDeleted)) continue;
    const knownId = item ? tag(item, 'libtv:res:') : value.resourceId;
    if (a.resourceId && knownId && knownId !== a.resourceId) continue;
    const storedUrl = item && tag(item, 'libtv:url:');
    if (storedUrl && storedUrl !== a.urlKey && !(knownId && knownId === a.resourceId)) continue;
    const file = item?.filePath || value.file;
    const knownSize = a.meta.byteSize || (item ? Number(tag(item, 'libtv:bytes:')) : value.size);
    if (await validFile(file, knownSize, a.text !== undefined)) return { file, item };
  }
}

// Folder names such as 横屏 recur throughout a library. Match the leaf folder ID
// and exact filename, then verify the live item and original file before skipping.
async function existingAtDestination(api, index, folder, name, ext, allowEmpty) {
  const key = fileKey(folder, name, ext);
  for (const id of index.folderFiles.get(key) || []) {
    const item = await api.item.getById(id);
    if (!item || item.isDeleted || !item.folders?.includes(folder) ||
        fileKey(folder, item.name, itemExtension(item)) !== key) continue;
    const size = Number(tag(item, 'libtv:bytes:')) || item.size;
    if (await validFile(item.filePath, size, allowEmpty)) return item;
  }
}

async function writeMetadata(item, a, projectId, old, changedFile) {
  const doc = mapNode(a.node, projectId, path.basename(item.filePath), a);
  doc.libtv.output_index = a.index;
  const equal = native('util').isDeepStrictEqual;
  if (old?.libtv.raw_node) {
    const original = old.libtv.raw_node;
    if (!changedFile && equal(original, a.node) && old.libtv.output_index === a.index) {
      if (item.annotation === summary(old.prompt)) return false;
      item.annotation = summary(old.prompt);
      return true;
    }
    // Keep edits to top-level user fields while refreshing the remote snapshot.
    const previous = mapNode(original, projectId, doc.asset_file, outputs(original).find(o => o.index === (old.libtv.output_index || 0)));
    for (const key of ['prompt','negative_prompt','notes','generation','references']) {
      if (!equal(old[key], previous[key])) doc[key] = old[key];
    }
  } else if (old) {
    if (old.notes) doc.notes = old.notes;
    if (old.prompt) doc.prompt = old.prompt;
  }
  await atomicWrite(companion(item.filePath), await convertMetadata('dumpYaml', doc));
  item.annotation = summary(doc.prompt);
  return true;
}

export function remoteImporter(api, { projectId, folder, overwrite, onBytes, guard = () => {}, mediaIndex, onTransfer = () => {}, cli = null, watermark = 'false', signal }) {
  let indexPromise;
  const locks = new Map();
  async function sync(a, index, targetFolder, ext) {
    if (signal?.aborted) throw Error('同步已取消');
    const ver = version(a);
    const item = await existingItem(api, index, a, projectId, ver);
    const rid = item && tag(item, 'libtv:res:'), oldUrl = item && tag(item, 'libtv:url:');
    const identityMatches = rid && a.resourceId ? rid === a.resourceId : !oldUrl || oldUrl === a.urlKey;
    const allowEmpty = a.text === '';
    const match = ext && await existingAtDestination(api, index, targetFolder, a.name, ext, allowEmpty);
    // Leave independently imported files and their annotations intact. Known
    // versions still take the normal metadata refresh / incomplete-import path.
    if (match && (match.id !== item?.id || !identityMatches)) return 'skipped';
    const knownSize = (item && Number(tag(item, 'libtv:bytes:'))) || a.meta.byteSize;
    const present = match || (item && identityMatches && await validFile(item.filePath, knownSize, allowEmpty));
    const docInfo = item && await statIfPresent(path.dirname(item.filePath)) && await locateItem(item);
    const old = docInfo?.ext === 'yaml' ? await readSidecar(docInfo, item.filePath) : null;
    const g = a.node.data.params || {};
    const tags = [g.model, g.settings?.resolution, g.modeType, a.node.nodeType || g.type || a.node.data.type ? 'libtv:type:' + (a.node.nodeType || g.type || a.node.data.type) : '',
      dStatus(a.node) !== '' && 'libtv:status:' + dStatus(a.node), 'libtv:project:' + projectId,
      'libtv:key:' + a.node.nodeKey, 'libtv:ver:' + ver, 'libtv:output:' + a.index, ...sourceTags(a)].filter(Boolean);
    guard();
    if (present && !overwrite) {
      const updated = await writeMetadata(item, a, projectId, old, false);
      const extra = tags.filter(t => !item.tags.includes(t));
      if (updated || extra.length || item.tags.includes('libtv:pending')) {
        item.tags = [...new Set([...item.tags.filter(t => !/^libtv:(pending$|url:|res:|ver:|type:|status:)/.test(t)), ...tags])];
        await save(item);
      }
      guard();
      await attach(item, targetFolder);
      index.record(item);
      return 'skipped';
    }
    const source = !overwrite && await localSource(api, index, a, projectId);
    let file = source?.file;
    let dir;
    try {
      if (file) onTransfer('local');
      if (!file) {
        dir = await fs.mkdtemp(path.join(native('os').tmpdir(), 'eagle-libtv-'));
        const partial = path.join(dir, 'media.tmp');
        let responseType = null;
        if (a.text !== undefined) await fs.writeFile(partial, a.text);
        else if (cli && !a.referenceOnly) {
          const files = await downloadNode(cli, a.node.nodeKey, projectId, dir, watermark);
          file = files[a.index];
          if (!file) throw Error('LibTV CLI 未返回对应产物文件');
          onTransfer('download');
        } else {
          responseType = await download(a.url, partial, onBytes, a.meta.byteSize);
          onTransfer('download');
        }
        if (a.text !== undefined) {
          const ext = extension(a, responseType);
          if (!ext) throw Error('无法确定成品的文件格式');
          file = path.join(dir, 'media.' + ext);
          await fs.rename(partial, file);
        } else if (!file) {
          const ext = extension(a, responseType);
          if (!ext) throw Error('无法确定成品的文件格式');
          file = path.join(dir, 'media.' + ext);
          await fs.rename(partial, file);
        }
      }
      guard();
      const actualExt = suffix(file);
      if (actualExt !== ext) {
        const actualMatch = await existingAtDestination(api, index, targetFolder, a.name, actualExt, allowEmpty);
        if (actualMatch && (!overwrite || actualMatch.id !== item?.id || !identityMatches)) return 'skipped';
      }
      tags.push('libtv:bytes:' + (await fs.stat(file)).size);
      const options = { name: a.name, tags: [...tags, 'libtv:pending'], folders: targetFolder ? [targetFolder] : [],
        annotation: summary(g.prompt || '') };
      guard();
      let target = item;
      let previous = old;
      const adopt = !target && source?.item && !tag(source.item, 'libtv:key:');
      if (adopt) {
        target = source.item;
        const info = await locateItem(target);
        previous = info?.ext === 'yaml' ? await readSidecar(info, target.filePath) : null;
      } else if (target) {
        if (await target.replaceFile(file) === false) throw Error('Eagle 替换媒体失败');
      } else target = await getImported(api, file, options);
      index.record(target);
      guard();
      await writeMetadata(target, a, projectId, previous, !adopt);
      target.tags = [...new Set([...(target.tags || []).filter(t => !/^libtv:(pending$|url:|res:|ver:|bytes:)/.test(t)), ...tags])];
      target.folders = [...new Set([...target.folders, ...options.folders])];
      await save(target);
      index.record(target);
      return 'success';
    } finally { if (dir) await fs.rm(dir, { recursive: true, force: true }); }
  }
  return async input => {
    const a = input.node ? input : outputs(input)[0];
    if (!a) throw Error('节点没有可导出的产物');
    indexPromise ??= mediaIndex || createMediaIndex(api);
    const index = await indexPromise;
    guard();
    const targetFolder = typeof folder === 'function' ? await folder(a) : folder;
    const namedExt = suffix(a.name);
    const ext = extension(a) || (extensions.has(namedExt) ? namedExt : '');
    // Serialize shared sources so a concurrent consumer can import the first
    // local copy without issuing another HTTP request.
    const keys = sourceTags(a);
    if (targetFolder) keys.push(JSON.stringify([targetFolder, stem(a.name, ext)]));
    const previous = keys.map(k => locks.get(k)).filter(Boolean);
    const task = Promise.allSettled(previous).then(() => {
      guard();
      return sync(a, index, targetFolder, ext);
    });
    for (const k of keys) locks.set(k, task);
    try { return await task; }
    finally { for (const k of keys) if (locks.get(k) === task) locks.delete(k); }
  };
}
