import { fs, native, path } from './runtime.js';
import { newPrompt } from './prompt-schema.js';
import { convertMetadata } from './codec.js';
const { randomUUID } = native('crypto');
const { fileURLToPath } = native('url');

export function companion(media, ext = 'yaml') {
  const { dir, name } = path.parse(media);
  return path.join(dir, name + '.prompt.' + ext);
}
export async function atomicWrite(file, content) {
  const tmp = path.join(path.dirname(file), '.' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
export function localMedia(item) {
  return /^file:\/\//i.test(item.url ?? '') ? fileURLToPath(item.url) : null;
}
export async function statIfPresent(file) {
  try { return await fs.stat(file); }
  catch (err) { if (err.code !== 'ENOENT') throw err; return null; }
}
export async function locate(media) {
  for (const ext of ['yaml', 'md']) {
    const file = companion(media, ext);
    const stat = await statIfPresent(file);
    if (stat) return { file, ext, mtimeMs: stat.mtimeMs, size: stat.size };
  }
  return null;
}
export async function locateItem(item) {
  const internal = await locate(item.filePath);
  if (internal) return internal;
  // Eagle may rename its original file while leaving plugin-owned sidecars behind.
  const names = await fs.readdir(path.dirname(item.filePath));
  for (const ext of ['yaml', 'md']) {
    const matches = names.filter(name => name.endsWith('.prompt.' + ext));
    if (matches.length === 1) {
      const file = path.join(path.dirname(item.filePath), matches[0]);
      const stat = await fs.stat(file);
      return { file, ext, mtimeMs: stat.mtimeMs, size: stat.size };
    }
  }
  const origin = localMedia(item);
  return origin ? locate(origin) : null;
}
export async function readSidecar(info, media) {
  return decodeSidecar(info, media, await fs.readFile(info.file, 'utf8'));
}
export async function decodeSidecar(info, media, text) {
  if (info.ext === 'yaml') return convertMetadata('parseYaml', text);
  return { ...newPrompt(path.basename(media), 'local_sync'), prompt: text };
}
export async function saveItem(item, doc, onInternalWrite = () => {}) {
  doc = { ...doc, asset_file: path.basename(item.filePath), updated_at: new Date().toISOString() };
  const content = await convertMetadata('dumpYaml', doc);
  const target = companion(item.filePath);
  await atomicWrite(target, content);
  const stat = await fs.stat(target);
  onInternalWrite({ file: target, mtimeMs: stat.mtimeMs, size: stat.size, ext: 'yaml' }, doc);
  const origin = localMedia(item);
  if (origin && companion(origin) !== target) {
    try { await atomicWrite(companion(origin), content); }
    catch (error) { throw Error('库内 YAML 已保存，本地镜像写入失败：' + error.message); }
  }
  item.annotation = summary(doc.prompt);
  if (await item.save() === false) throw Error('YAML 已保存，Eagle 摘要写入失败，可重新保存');
  return doc;
}
export const summary = prompt => Array.from(prompt.slice(0, 1000)).slice(0, 500).join('');
