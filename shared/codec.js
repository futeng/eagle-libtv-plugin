import { native } from './runtime.js';
import { parsePrompt, dumpPrompt } from './prompt-schema.js';

let worker, sequence = 0, workerUnavailable = false;

function convertInline(operation, value) {
  if (operation === 'parseYaml') return parsePrompt(value);
  if (operation === 'dumpYaml') return dumpPrompt(value);
  if (operation === 'parseJson') return JSON.parse(value);
  throw Error('未知元数据操作: ' + operation);
}
const pending = new Map();
function stop(error) {
  const active = worker;
  worker = null;
  for (const request of pending.values()) request.reject(error);
  pending.clear();
  active?.terminate();
}
function start() {
  const url = new URL('./metadata-worker.js', import.meta.url);
  // File-origin Web Workers are restricted in Chromium. Eagle's built-in Node
  // worker loads local ES modules independently of the renderer's origin.
  const local = url.protocol === 'file:';
  const active = local
    ? new (native('worker_threads').Worker)(native('url').fileURLToPath(url.href), { execArgv: [] })
    : new Worker(url, { type: 'module' });
  const receive = data => {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error) request.reject(Error(data.error));
    else request.resolve(data.result);
    if (!pending.size) active.unref?.();
  };
  const fail = error => { if (active === worker) stop(Error(error.message || 'YAML Worker 已退出')); };
  if (local) {
    active.on('message', receive);
    active.on('error', fail);
    active.on('exit', () => fail(Error('YAML Worker 已退出')));
  } else {
    active.onmessage = event => receive(event.data);
    active.onerror = fail;
  }
  return active;
}
export async function convertMetadata(operation, value) {
  if (workerUnavailable) return convertInline(operation, value);
  try {
    worker ??= start();
  } catch (error) {
    workerUnavailable = true;
    return convertInline(operation, value);
  }
  worker.ref?.();
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try { worker.postMessage({ id, operation, value }); }
    catch (error) {
      pending.delete(id);
      workerUnavailable = true;
      worker = null;
      resolve(convertInline(operation, value));
    }
  });
}
globalThis.addEventListener?.('pagehide', () => stop(Error('面板已关闭')));
