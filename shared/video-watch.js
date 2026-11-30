import { fs, native, path } from './runtime.js';
import { getNode, listCanvasNodes, nodeTimestamp } from './libtv-client.js';
import { outputs, hash } from './canvas-assets.js';
import { runPool } from './downloader.js';

// The CLI list exposes identity, name and type, but no revision or update time.
// Inspect new videos first. Reserve two slots for existing nodes regenerated in place.
export async function checkVideos(binding, importVideo, guard = () => {}) {
  const cwd = await fs.mkdtemp(path.join(native('os').tmpdir(), 'libtv-watch-'));
  try {
    const rows = await listCanvasNodes(binding.cli, binding.projectId, cwd);
    guard();
    const previous = new Map(binding.records || []);
    const records = new Map();
    for (const row of rows) {
      if (row.type !== 'video' && (row.type || !row.id.startsWith('v-'))) continue;
      records.set(row.id, previous.get(row.id) || { priority: Boolean(binding.initialized), checked: 0 });
    }
    const candidates = [...records].reverse().sort((a, b) => a[1].checked - b[1].checked);
    const now = Date.now();
    const urgent = candidates.filter(([, r]) => r.priority || r.hotUntil > now).slice(0, 4);
    const routine = candidates.filter(([, r]) => !r.priority && !(r.hotUntil > now)).slice(0, 2);
    const errors = [];
    let imported = 0;
    await runPool([...urgent, ...routine], 4, async ([id, record]) => {
      guard();
      record.checked = Date.now();
      const node = await getNode(binding.cli, id, binding.projectId, cwd);
      guard();
      if (node.nodeKey !== id) throw Error('返回的节点 ID 不匹配');
      const assets = outputs(node);
      const status = node.data.taskInfo?.status;
      if (!assets.length || status === 0 || status === 1 || status === 3 || status === 4) {
        record.priority = status === 0 || status === 1 || (!assets.length && record.priority && status == null);
        // A later ready transition on a previously empty node is a new output.
        record.waiting = true;
        return;
      }
      const signature = hash(JSON.stringify([node.data.nodeHistory?.currentVersionId,
        assets.map(a => [a.index, a.resourceId, a.urlKey])]));
      const recent = nodeTimestamp(node) >= binding.startedAt - 6 * 3600000;
      if (signature !== record.signature && (record.priority || record.waiting || record.signature || recent)) {
        for (const asset of assets) {
          guard();
          if (await importVideo(asset) === 'success') imported++;
        }
        record.hotUntil = Date.now() + 10 * 60000;
      }
      guard();
      record.signature = signature;
      record.waiting = false;
      record.priority = false;
    }, ([id], result) => {
      if (result.error) errors.push(id + ' · ' + result.error.message);
    });
    guard();
    binding.records = [...records];
    binding.initialized = true;
    return { inspected: urgent.length + routine.length, imported, errors };
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}
