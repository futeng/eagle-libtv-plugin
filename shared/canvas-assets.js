import { native, path } from './runtime.js';
export const hash = value => native('crypto').createHash('sha256').update(value).digest('hex');
const signature = /^(?:(?:x-amz|x-oss|x-goog|x-tos)-(?:algorithm|credential|date|expires|signedheaders|additional-headers|signature|signature-version|security-token)|signature|expires|ossaccesskeyid|awsaccesskeyid|security-token|auth_key|key-pair-id|policy)$/i;
export function urlIdentity(value) {
  if (!value) return '';
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('媒体地址需要 HTTP(S)');
  for (const key of [...url.searchParams.keys()]) if (signature.test(key)) url.searchParams.delete(key);
  url.hash = '';
  url.searchParams.sort();
  return hash(url.href);
}
const mimeTypes = {
  'text/markdown':'md', 'application/pdf':'pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'docx', 'text/plain':'txt', 'application/json':'json', 'text/csv':'csv',
  'video/mp4':'mp4', 'video/quicktime':'mov', 'video/webm':'webm','video/x-matroska':'mkv',
  'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/avif':'avif','image/gif':'gif',
  'image/tiff':'tif','image/bmp':'bmp','image/svg+xml':'svg','audio/mpeg':'mp3','audio/mp3':'mp3',
  'audio/wav':'wav','audio/wave':'wav','audio/x-wav':'wav','audio/mp4':'m4a','audio/aac':'aac',
  'audio/ogg':'ogg','audio/flac':'flac','audio/x-flac':'flac','audio/webm':'webm'
};
export const extensions = new Set([...Object.values(mimeTypes),'jpeg','tiff','opus','m4v','aif','aiff','heic']);
export function extension(asset, responseType) {
  const mimeType = (asset.meta?.mimeType || '').split(';')[0].trim().toLowerCase();
  const values = [asset.ext, asset.meta?.extension, mimeTypes[mimeType], mimeTypes[responseType],
    asset.url && path.extname(new URL(asset.url).pathname), asset.node.data.params?.advancedSettings?.output_format];
  return values.map(v => String(v || '').toLowerCase().replace(/^\./,'')).find(v => extensions.has(v));
}
export function outputs(node) {
  const d = node.data, items = d.resourceMeta?.items ?? [], urls = d.url ?? [];
  const base = node.name || d.name || node.nodeKey;
  const assets = [];
  for (let index = 0; index < Math.max(items.length, urls.length); index++) {
    const meta = items[index] ?? {}, url = urls[index] || meta.sourceUrl;
    if (url) assets.push({ node, index, meta, url, urlKey: urlIdentity(url), resourceId: d.resourceIds?.[index] || '',
      name: index ? base + ' (' + (index + 1) + ')' : base, kind: meta.kind || node.nodeType || d.type });
  }
  const kind = node.nodeType || d.type;
  if (!assets.length && ['text','script','storyboard','document'].includes(kind)) {
    const plain = typeof d.content === 'string' || (Array.isArray(d.content) && d.content.every(s => typeof s === 'string'));
    const asText = (kind === 'text' || kind === 'document') && (plain || d.content == null && kind === 'text');
    const text = asText ? [].concat(d.content ?? []).join('\n') : JSON.stringify(node, null, 2);
    assets.push({ node, index: 0, meta: { byteSize: native('buffer').Buffer.byteLength(text) }, url: '', text,
      urlKey: hash(text), resourceId: '', name: base, ext: asText ? 'txt' : 'json', kind });
  }
  return assets;
}
export function inventory(nodes, onError) {
  const assets = [], seenOutputs = new Set(), media = new Set(), refs = new Map();
  let empty = 0;
  for (const node of nodes) {
    try {
      const found = outputs(node);
      if (!found.length) empty++;
      for (const asset of found) {
        const key = JSON.stringify([node.nodeKey, asset.index]);
        if (!seenOutputs.has(key)) assets.push(asset);
        seenOutputs.add(key);
        media.add(asset.urlKey);
      }
      const p = node.data.params || {};
      const kinds = { image: p.imageList, audio: p.audioList, video: p.videoList };
      for (const [kind, list] of Object.entries(kinds)) {
        // Typed lists supersede mixedList, which may retain obsolete references.
        const references = list ?? (p.mixedList || []).filter(r => r.mediaType === kind);
        for (const ref of references) {
          if (!ref?.url) continue;
          const urlKey = urlIdentity(ref.url);
          if (refs.has(urlKey)) continue;
          const refNode = { nodeKey: ref.nodeId || 'ref-' + urlKey, name: ref.label || ref.nodeId || kind, nodeType: kind,
            data: { type: kind, url: [ref.url], resourceIds: [ref.resourceId || ''],
              resourceMeta: { items: [{ ...ref, kind }] } } };
          refs.set(urlKey, { ...outputs(refNode)[0], referenceOnly: true });
        }
      }
    } catch (error) { onError(node.name || node.nodeKey, error); }
  }
  for (const [key, ref] of refs) if (!media.has(key)) assets.push(ref);
  return { assets, empty };
}
