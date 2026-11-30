import { load, dump, JSON_SCHEMA } from './node_modules/js-yaml/dist/js-yaml.mjs';

const textFields = (words) => Object.fromEntries(words.split(' ').map(key => [key, '']));
const numbers = (words) => Object.fromEntries(words.split(' ').map(key => [key, null]));
export function newPrompt(asset_file, source = 'manual') {
  return {
    schema_version: 1, asset_file, source, updated_at: new Date().toISOString(),
    prompt: '', negative_prompt: '',
    generation: {
      ...textFields('model model_version_id mode_type function_name ratio resolution scene audio_tool voice_id quality frame_size language format output_format background expression'),
      ...numbers('duration_sec count sample_rate voice_speed voice_pitch voice_volume'),
      enable_sound: '', extend_prompt: null, force_instrumental: null,
      camera_enabled: null, camera: '', lens: '', focal: '', aperture: ''
    },
    media: { ...textFields('kind mime_type extension'), ...numbers('width height byte_size duration_sec sample_rate channels'), source_url: '' },
    task: { ...textFields('task_id owner_user_id'), ...numbers('status progress_percent submitted_at_ms'), loading: null, recognize_assets_only: null, timeout_reported: null },
    node: { ...textFields('type name poster alt'), ...numbers('width height last_applied_fully_at_ms'), stale: null, content: [] },
    references: { images: [], audios: [] },
    libtv: {
      ...textFields('project_id node_key node_name version_id'), version_count: null,
      ...textFields('resource_id task_id action'), updated_at_ms: null
    },
    notes: ''
  };
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeFields(defaults, input, section) {
  if (!record(input)) throw Error(section + ' 应为映射');
  const result = { ...defaults, ...input };
  for (const [key, defaultValue] of Object.entries(defaults)) {
    const value = result[key];
    const valid = defaultValue === null
      ? value === null || (Number.isFinite(value) && value >= 0) || typeof value === 'boolean'
      : Array.isArray(defaultValue) ? Array.isArray(value) : typeof value === typeof defaultValue;
    if (!valid) throw Error(section + '.' + key + ' 类型或取值错误');
  }
  return result;
}

// Known fields have stable types. New LibTV fields survive editing and round trips.
export function normalize(input) {
  if (!record(input) || input.schema_version !== 1) throw Error('需要 schema_version: 1');
  const defaults = newPrompt('');
  const doc = normalizeFields(defaults, input, 'prompt.yaml');
  if (!['libtv', 'manual', 'local_sync'].includes(doc.source)) throw Error('未知 source');
  if (!doc.asset_file || /[/\\]/.test(doc.asset_file)) throw Error('asset_file 应为文件名');
  if (!Number.isFinite(Date.parse(doc.updated_at))) throw Error('updated_at 需要有效时间');
  for (const key of ['generation', 'media', 'task', 'node', 'libtv']) {
    doc[key] = normalizeFields(defaults[key], doc[key], key);
  }
  if (!record(doc.references)) throw Error('references 应为映射');
  doc.references = { ...defaults.references, ...doc.references };
  for (const kind of ['images', 'audios']) {
    if (!Array.isArray(doc.references[kind])) throw Error('references.' + kind + ' 应为列表');
    const shape = { node_id: '', label: '', url: '',
      ...(kind === 'images' ? { width: null, height: null } : { duration_sec: null }) };
    doc.references[kind] = doc.references[kind].map(ref => {
      const result = normalizeFields(shape, ref, kind);
      if (!result.node_id) throw Error(kind + ' 缺少 node_id');
      return result;
    });
  }
  return doc;
}

function mapRefs(list = [], order = [], kind) {
  const refs = new Map();
  for (const ref of list ?? []) {
    if (!ref?.nodeId) continue;
    refs.set(ref.nodeId, { node_id: ref.nodeId, label: ref.label || ref.nodeId, url: ref.url ?? '',
      ...(kind === 'image' ? { width: ref.width ?? null, height: ref.height ?? null }
        : { duration_sec: ref.durationSec ?? null }) });
  }
  return [...new Set([...(order ?? []), ...refs.keys()])].filter(id => refs.has(id)).map(id => refs.get(id));
}

export function mapNode(node, projectId, assetFile, output) {
  if (!node?.nodeKey || !record(node.data)) throw Error('CLI 未返回有效节点');
  const d = node.data, p = d.params ?? {}, s = p.settings ?? {};
  const tracking = d.taskInfo?.tracking?.commonParams ?? {};
  const m = output?.meta ?? d.resourceMeta?.items?.[0] ?? {};
  const doc = newPrompt(assetFile, 'libtv');
  doc.prompt = p.prompt ?? '';
  doc.negative_prompt = p.negativePrompt ?? p.negative_prompt ?? p.advancedSettings?.negativePrompt ?? '';
  const advanced = p.advancedSettings ?? {}, camera = p.cameraControl ?? {};
  doc.generation = {
    ...doc.generation, model: p.model || tracking.model_name || '', model_version_id: tracking.model_version_id ?? '',
    mode_type: p.modeType ?? p.scene ?? '', function_name: tracking.function_name ?? '', ratio: s.ratio ?? '',
    resolution: s.resolution ?? tracking.resolution ?? '', duration_sec: m.durationSec ?? s.duration ?? null,
    enable_sound: s.enableSound ?? '', extend_prompt: advanced.extendPrompt ?? null, count: p.count ?? null,
    scene: p.scene ?? '', audio_tool: p.audioTool ?? '', voice_id: p.voice_id ?? '', quality: s.quality ?? '',
    frame_size: s.frame_size ?? '', language: s.language ?? '', sample_rate: s.sample_rate ?? s.sampleRate ?? null,
    format: s.format ?? '', output_format: advanced.output_format ?? '', background: advanced.background ?? '',
    expression: advanced.expression ?? '', voice_speed: advanced.voice_setting_speed ?? null,
    voice_pitch: advanced.voice_setting_pitch ?? null, voice_volume: advanced.voice_setting_vol ?? null,
    force_instrumental: advanced.force_instrumental ?? null, camera_enabled: camera.enabled ?? null,
    camera: camera.camera ?? '', lens: camera.lens ?? '', focal: camera.focal ?? '', aperture: camera.aperture ?? ''
  };
  doc.media = { ...doc.media, kind: m.kind ?? node.nodeType ?? d.type ?? '', mime_type: m.mimeType ?? '',
    extension: m.extension ?? output?.ext ?? '', width: m.width ?? d.contentWidth ?? null, height: m.height ?? d.contentHeight ?? null,
    byte_size: m.byteSize ?? null, duration_sec: m.durationSec ?? null, sample_rate: m.sampleRate ?? null,
    channels: m.channels ?? null, source_url: output?.url ?? d.url?.[0] ?? '' };
  doc.task = { ...doc.task, task_id: String(d.taskInfo?.taskId ?? ''), status: d.taskInfo?.status ?? null,
    loading: d.taskInfo?.loading ?? null, progress_percent: d.taskInfo?.progressPercent ?? null,
    owner_user_id: String(d.taskInfo?.ownerUserId ?? ''), recognize_assets_only: d.taskInfo?.recognizeAssetsOnly ?? null,
    submitted_at_ms: d.taskInfo?.tracking?.submittedAtMs ?? null, timeout_reported: d.taskInfo?.tracking?.timeoutReported ?? null };
  doc.node = { ...doc.node, type: node.nodeType ?? d.type ?? '', name: node.name ?? d.name ?? '', poster: d.poster ?? '',
    alt: d.alt ?? '', content: Array.isArray(d.content) ? d.content : [], width: d.nodeWidth ?? d.contentWidth ?? null,
    height: d.nodeHeight ?? d.contentHeight ?? null, stale: d.isStale ?? null, last_applied_fully_at_ms: d._lastAppliedFullyAtMs ?? null };
  doc.references = { images: mapRefs(p.imageList, p.imageListOrder, 'image'),
    audios: mapRefs(p.audioList, p.audioListOrder, 'audio') };
  doc.libtv = { project_id: projectId || tracking.project_uuid || '', node_key: node.nodeKey,
    node_name: node.name || d.name || node.nodeKey, version_id: d.nodeHistory?.currentVersionId ?? '',
    version_count: d.nodeHistory?.count ?? null, resource_id: output?.resourceId ?? d.resourceIds?.[0] ?? '',
    task_id: String(d.taskInfo?.taskId ?? ''), action: d.action ?? '', updated_at_ms: d._updatedAtMs ?? null,
    raw_node: node };
  return normalize(doc);
}

// Sidecars represent JSON-compatible trees. Reject repeated object aliases before
// dumping so a short hand-edited YAML cannot expand into a huge object tree.
export function parsePrompt(yaml) {
  const value = load(yaml, { schema: JSON_SCHEMA });
  const pending = [value], seen = new WeakSet();
  while (pending.length) {
    const next = pending.pop();
    if (!next || typeof next !== 'object') continue;
    if (seen.has(next)) throw Error('不支持 YAML 对象别名');
    seen.add(next);
    for (const child of Object.values(next)) pending.push(child);
  }
  return normalize(value);
}
export function dumpPrompt(doc) {
  return dump(normalize(doc), { schema: JSON_SCHEMA, noRefs: true, lineWidth: -1 });
}
export function referenceMap(doc) {
  const map = new Map();
  for (const [kind, refs] of Object.entries(doc.references)) {
    if (kind !== 'images' && kind !== 'audios') continue;
    for (const ref of refs) map.set(ref.node_id, { ...ref, kind });
  }
  return map;
}
export function promptParts(prompt, refs) {
  const parts = [];
  let end = 0;
  for (const match of prompt.matchAll(/\{\{Node\s+([a-zA-Z0-9_-]+)\}\}/g)) {
    if (match.index > end) parts.push(prompt.slice(end, match.index));
    parts.push(refs.get(match[1]) ?? match[0]);
    end = match.index + match[0].length;
  }
  if (end < prompt.length) parts.push(prompt.slice(end));
  return parts;
}
export function plainPrompt(doc) {
  const refs = referenceMap(doc);
  return doc.prompt.replace(/\{\{Node\s+([a-zA-Z0-9_-]+)\}\}/g, (_, id) => refs.get(id)?.label ?? '');
}
