import { attach, getImported, save } from './eagle-items.js';
import { fs, path, native } from './runtime.js';
import { convertMetadata } from './codec.js';
export { remoteImporter } from './remote-import.js';
import { atomicWrite, companion, locate, decodeSidecar, statIfPresent, summary } from './sidecars.js';

const { pathToFileURL } = native('url');
const mediaExtensions = new Set('mp4 mov webm mkv png jpg jpeg webp'.split(' '));

function parentId(folder) {
  const raw = folder?.parent ?? folder?.parentId ?? folder?.parent_id ?? null;
  return raw && typeof raw === 'object' ? raw.id : raw;
}
export async function folderResolver(api, rootId = null) {
  const index = new Map();
  const key = (parent, name) => JSON.stringify([String(parent || ''), name]);
  for (const folder of await api.folder.getAll()) index.set(key(parentId(folder), folder.name), folder.id);
  return async segments => {
    let parent = rootId;
    for (const name of segments.filter(Boolean)) {
      const k = key(parent, name);
      if (!index.has(k)) {
        const pending = (parent ? api.folder.createSubfolder(parent, { name }) : api.folder.create({ name }))
          .then(folder => folder.id).catch(error => { index.delete(k); throw error; });
        index.set(k, pending);
      }
      parent = await index.get(k);
    }
    return parent;
  };
}

export async function scanLocal(root, visitFolder) {
  const files = [];
  const directories = [{ dir: root, segments: [path.basename(root)].filter(Boolean) }];
  while (directories.length) {
    const { dir, segments } = directories.pop();
    const folder = await visitFolder(segments);
    for await (const entry of await fs.opendir(dir)) {
      if (entry.name.startsWith('.')) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) directories.push({ dir: file, segments: [...segments, entry.name] });
      else if (entry.isFile() && mediaExtensions.has(path.extname(entry.name).slice(1).toLowerCase())) {
        files.push({ file, folder });
      }
    }
  }
  return files;
}
function fingerprint(stat) { return stat ? [stat.size, stat.mtimeMs].join(':') : ''; }

export async function syncLocal(api, { file, folder }, guard = () => {}) {
  const url = pathToFileURL(file).href;
  const [matches, stat, side] = await Promise.all([api.item.get({ url }), fs.stat(file), locate(file)]);
  let item = matches.find(candidate => candidate.url === url);
  const existing = Boolean(item);
  let state = {};
  const statePath = () => path.join(path.dirname(item.filePath), 'libtv-sync-state.json');
  if (item) {
    try { state = JSON.parse(await fs.readFile(statePath(), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  }
  const mediaStamp = fingerprint(stat), sideStamp = side ? side.ext + ':' + fingerprint(side) : '';
  const changed = state.media !== mediaStamp;
  const copySide = side && (sideStamp !== state.side || !item || !(await statIfPresent(companion(item.filePath, side.ext))));
  // Validate before changing Eagle, including when only a sidecar changed.
  const sideText = copySide ? await fs.readFile(side.file, 'utf8') : null;
  const doc = copySide ? await decodeSidecar(side, file, sideText) : null;
  guard();
  if (!item) {
    item = await getImported(api, file, { website: url, name: path.parse(file).name,
      folders: folder ? [folder] : [], annotation: doc ? summary(doc.prompt) : '' });
  } else if (changed) {
    if (await item.replaceFile(file) === false) throw Error('Eagle 更新本地媒体失败');
  }
  guard();
  await attach(item, folder);
  if (doc) {
    const target = companion(item.filePath, side.ext);
    if (side.ext === 'yaml') {
      // Preserve external formatting, comments and any extension fields.
      await atomicWrite(target, sideText);
    } else {
      await atomicWrite(target, doc.prompt);
      if (await statIfPresent(companion(item.filePath))) {
        await atomicWrite(companion(item.filePath), await convertMetadata('dumpYaml', doc));
      }
    }
    item.annotation = summary(doc.prompt);
  }
  if (item.url !== url || doc) { item.url = url; await save(item); }
  if (existing && !changed && !copySide && sideStamp === state.side) return 'skipped';
  await atomicWrite(statePath(), JSON.stringify({ media: mediaStamp, side: sideStamp }));
  return 'success';
}
