import { native, fs } from './runtime.js';
const http = native('http'), https = native('https');
const { Transform } = native('stream');
const { pipeline } = native('stream/promises');
export async function retry(operation, retries = 2) {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      if (attempt >= retries || error.permanent) throw error;
      await new Promise(resolve => setTimeout(resolve, 200 * 2 ** attempt));
    }
  }
}

export async function runPool(entries, concurrency, work, onResult = () => {}, signal) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) throw Error('并发范围 1–32');
  let cursor = 0;
  async function consume() {
    while (cursor < entries.length && !signal?.aborted) {
      const entry = entries[cursor++];
      let result;
      try { result = { status: await work(entry) || 'success' }; }
      catch (error) { result = { status: 'failed', error }; }
      onResult(entry, result);
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, entries.length) }, consume));
  const failure = workers.find(w => w.status === 'rejected');
  if (failure) throw failure.reason;
}

async function responseFor(input, redirects = 5) {
  const url = new URL(input);
  if (!['https:', 'http:'].includes(url.protocol)) throw Error('仅支持 HTTP(S) 产物链接');
  const response = await new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(url, resolve);
    request.setTimeout(45000, () => request.destroy(Error('下载超时')));
    request.on('error', error => {
      if (error.code === 'ECONNREFUSED') error.message += '（媒体地址连接被拒绝；请检查 LibTV CLI 登录态、代理或下载链接是否仍有效）';
      reject(error);
    });
  });
  if (response.statusCode === 200) return response;
  response.destroy();
  if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location && redirects) {
    return responseFor(new URL(response.headers.location, url), redirects - 1);
  }
  throw Error('下载失败 HTTP ' + response.statusCode);
}

export function download(url, target, onBytes = () => {}, expectedSize = null) {
  return retry(async () => {
    const response = await responseFor(url);
    let file, received = 0;
    try {
      file = await fs.open(target, 'w', 0o600);
      const count = new Transform({ transform(chunk, encoding, callback) {
        received += chunk.length;
        onBytes(chunk.length);
        callback(null, chunk);
      } });
      await pipeline(response, count, file.createWriteStream());
      if (!received || (expectedSize > 0 && received !== expectedSize)) throw Error('媒体下载长度与节点记录不一致');
      return response.headers['content-type']?.split(';')[0].trim().toLowerCase();
    } catch (error) {
      response.destroy();
      await file?.close();
      await fs.rm(target, { force: true });
      throw error;
    }
  });
}
