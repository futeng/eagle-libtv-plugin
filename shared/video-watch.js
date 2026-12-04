import { fs, native, path } from './runtime.js';
import { getNode, listCanvasNodes } from './libtv-client.js';
import { inventory, hash } from './canvas-assets.js';
import { runPool } from './downloader.js';

// The list contains no revision. Reserve capacity to revisit older nodes even
// if a busy canvas has a continuous stream of new or unfinished generations.
export async function checkAssets(binding, importAsset, guard = () => {}) {
  const cwd = await fs.mkdtemp(path.join(native('os').tmpdir(), 'libtv-watch-'));
  try {
    const rows = await listCanvasNodes(binding.cli, binding.projectId, cwd);
    guard();
    const previous = new Map(binding.records || []);
    const records = new Map(rows.map(row => {
      const old = previous.get(row.id);
      const renamed = old && old.name !== row.name;
      return [row.id, { ...old, name: row.name, checked: renamed ? 0 : old?.checked || 0,
        priority: renamed || (old ? old.priority : Boolean(binding.initialized)) }];
    }));
    const candidates = [...records].reverse().sort((a, b) => a[1].checked - b[1].checked);
    const now = Date.now();
    const urgent = [], routine = [];
    for (const entry of candidates) {
      const record = entry[1];
      (record.priority || record.hotUntil > now ? urgent : routine).push(entry);
    }
    const priorityBatch = urgent.slice(0, 4);
    const routineSlots = routine.some(([, r]) => !r.checked) ? 6 - priorityBatch.length : 2;
    const selected = [...priorityBatch, ...routine.slice(0, routineSlots)];
    const errors = [];
    let imported = 0;
    await runPool(selected, 4, async ([id, record]) => {
      guard();
      record.checked = Date.now();
      const node = await getNode(binding.cli, id, binding.projectId, cwd);
      guard();
      if (node.nodeKey !== id) throw Error('返回的节点 ID 不匹配');
      const status = node.data.taskInfo?.status;
      const pending = [0, 1, 3, 4].includes(status) && ['video','audio','image'].includes(node.nodeType || node.data.type);
      const { assets } = inventory([node], (_, error) => { throw error; });
      const ready = assets.filter(a => {
        if (!a.referenceOnly) return !pending;
        // Let the source node import its own current outputs with full metadata.
        // Older versions referenced only by URL are also exported once identified.
        const source = records.get(a.node.nodeKey);
        return !source || (source.outputs && !source.outputs.includes(a.urlKey));
      });
      const signature = hash(JSON.stringify([node.data.nodeHistory?.currentVersionId,
        ready.map(a => [a.name, a.kind, a.node.nodeKey, a.index, a.resourceId, a.urlKey])]));
      if (signature !== record.signature) {
        for (const asset of ready) {
          guard();
          if (await importAsset(asset) === 'success') imported++;
        }
        guard();
        if (ready.length && (record.priority || record.signature)) record.hotUntil = Date.now() + 600000;
      }
      record.outputs = assets.filter(a => !a.referenceOnly && !pending).map(a => a.urlKey);
      record.signature = signature;
      record.priority = pending && (status === 0 || status === 1);
    }, ([id], result) => {
      if (result.error) errors.push(id + ' · ' + result.error.message);
    });
    guard();
    binding.records = [...records];
    binding.initialized = true;
    return { inspected: selected.length, imported, errors, total: records.size,
      covered: [...records.values()].filter(r => r.outputs).length };
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}
