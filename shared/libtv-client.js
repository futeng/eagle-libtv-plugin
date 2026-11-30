import { fs, native, path } from './runtime.js';
import { convertMetadata } from './codec.js';
import { retry, runPool } from './downloader.js';
const { execFile } = native('child_process');
const os = native('os');

export function nodeTimestamp(node) {
  const d = node?.data || {};
  return Number(d._updatedAtMs || d._lastAppliedFullyAtMs || d.taskInfo?.tracking?.submittedAtMs || 0) || 0;
}

export function filterNodesByAge(nodes, hours, now = Date.now()) {
  if (!Number.isFinite(hours) || hours <= 0) return nodes;
  const cutoff = now - hours * 60 * 60 * 1000;
  return nodes.filter(node => {
    const timestamp = nodeTimestamp(node);
    return timestamp > 0 && timestamp >= cutoff;
  });
}

export function canvasId(input) {
  let value = String(input || '').trim();
  if (/^https?:/i.test(value)) {
    const url = new URL(value);
    if (!['www.liblib.tv', 'liblib.tv'].includes(url.hostname.toLowerCase()) || url.pathname.replace(/\/$/, '') !== '/canvas') {
      throw Error('请粘贴 LibTV 画布编辑链接，或填写画布 ID');
    }
    value = url.searchParams.get('projectId') ?? '';
  }
  if (!/^[a-zA-Z0-9][\w-]*$/.test(value)) throw Error('缺少有效的画布 ID（projectId）');
  return value;
}
async function binary(cli) {
  const value = cli.trim() || 'libtv';
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  if (value !== 'libtv') return value;
  const installed = path.join(os.homedir(), '.libtv', os.platform() === 'win32' ? 'libtv.exe' : 'libtv');
  try { await fs.access(installed, native('fs').constants.X_OK); return installed; } catch { return value; }
}
async function query(cli, args, cwd) {
  const executable = await binary(cli);
  const env = { ...native('process').env };
  if (path.isAbsolute(executable)) env.PATH = [path.dirname(executable), env.PATH].filter(Boolean).join(path.delimiter);
  return retry(async () => {
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile(executable, args, {
        encoding: 'utf8', timeout: 60000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env, cwd
      }, (error, output, stderr) => {
        if (!error) return resolve(output);
        const detail = String(stderr || '').replace(/https?:\/\/\S+/gi, '[链接]')
          .replace(/(?:Bearer\s+|sk-libtv-)[^\s"']+/gi, '[已隐藏]').slice(0, 450);
        reject(Object.assign(Error(error.code === 'ENOENT' ? '找不到 LibTV CLI' : detail || 'LibTV 查询失败'),
          { permanent: error.code === 'ENOENT' }));
      });
      child.stdin?.end();
    });
    return convertMetadata('parseJson', stdout);
  });
}
export async function downloadNode(cli, nameOrKey, projectId, outDir, watermark = 'true') {
  const executable = await binary(cli);
  await fs.mkdir(outDir, { recursive: true });
  return retry(async () => {
    const stdout = await new Promise((resolve, reject) => {
      execFile(executable, ['download', '-n', nameOrKey, '-p', canvasId(projectId), '-o', outDir, '--watermark', String(watermark)],
        { encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, cwd: outDir }, (error, output, stderr) => {
          if (error) reject(Error(String(stderr || output || error.message).trim().slice(0, 800)));
          else resolve(output);
        });
    });
    const files = String(stdout).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!files.length) throw Error('LibTV CLI 未返回下载文件路径');
    return files;
  });
}

export async function getNode(cli, nameOrKey, projectId, cwd) {
  if (!nameOrKey?.trim() || nameOrKey.startsWith('-') || ['delete','create','list','help'].includes(nameOrKey)) {
    throw Error('请输入节点 key 或名称；命令同名节点请使用 key');
  }
  const node = await query(cli, ['node', nameOrKey, '-p', canvasId(projectId)], cwd);
  if (!node?.nodeKey || !node.data) throw Error('CLI 未返回单节点详情');
  return node;
}
export async function listCanvasNodes(cli, projectId, cwd) {
  const list = await query(cli, ['node', 'list', '-p', projectId], cwd);
  if (list.scope !== 'all' || list.projectUuid !== projectId || !Array.isArray(list.nodes) ||
      list.count !== list.nodes.length || list.nodes.some(n => !n?.id)) throw Error('CLI 返回的画布或枚举范围不完整');
  const ids = list.nodes.map(n => n.id);
  if (new Set(ids).size !== ids.length) throw Error('CLI 返回的画布节点包含重复 key，无法确认全量范围');
  return list.nodes;
}

export async function enumerateNodes(names, { cli = 'libtv', projectId, concurrency = 4, cache,
  forceRefresh = false, cacheTtlMs = 10 * 60 * 1000, onNode, signal }, onProgress, onError) {
  const fullScan = names === null;
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'libtv-canvas-'));
  try {
    const cached = new Map();
    let keys, cacheTime = Date.now();
    if (fullScan) {
      const rows = await listCanvasNodes(cli, projectId, cwd);
      let hit;
      try { hit = cache?.get(); } catch { /* Ignore unavailable local cache. */ }
      const previous = new Map((Array.isArray(hit?.nodes) ? hit.nodes : []).map(n => [n.nodeKey, n]));
      const fresh = !forceRefresh && hit && Date.now() - hit.at < cacheTtlMs;
      const changed = [], known = [];
      for (const row of rows) {
        const old = previous.get(row.id);
        if (!old || old.name !== row.name || (row.type && (old.nodeType || old.data?.type) !== row.type)) changed.push(row.id);
        else {
          known.push(row.id);
          if (fresh) cached.set(row.id, old);
        }
      }
      keys = [...changed, ...known];
      if (cached.size) cacheTime = hit.at;
    } else keys = [...new Set(names)];
    const nodes = new Map(), failures = [];
    let done = 0;
    onProgress(0, keys.length);
    await runPool(keys, concurrency, async key => {
      const node = cached.get(key) || await getNode(cli, key, projectId, cwd);
      nodes.set(key, node);
      if (onNode) await onNode(node);
    }, (key, { error }) => {
      if (error) { failures.push({ key, error }); onError(key, error); }
      onProgress(++done, keys.length);
    }, signal);
    if (signal?.aborted) throw Error('同步已取消');
    if (fullScan && failures.length) {
      const detail = failures.map(({ key, error }) => key + ': ' + error.message).join('；');
      throw Error('整张画布枚举不完整，以下节点详情获取失败：' + detail);
    }
    const result = keys.filter(key => nodes.has(key)).map(key => nodes.get(key));
    // Refreshing only a few rows must not renew the lifetime of all older details.
    if (fullScan && cache && !failures.length) {
      try { cache.set?.({ at: cacheTime, nodes: result }); } catch { /* Cache is optional. */ }
    }
    return result;
  } finally { await fs.rm(cwd, { recursive: true, force: true }); }
}
