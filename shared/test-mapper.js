import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import http from 'node:http';
import { mapNode, newPrompt, dumpPrompt, parsePrompt, referenceMap, promptParts, plainPrompt } from './prompt-schema.js';
import { runPool, download } from './downloader.js';
import { atomicWrite, companion, locateItem, readSidecar, saveItem } from './sidecars.js';
import { folderResolver, remoteImporter, scanLocal, syncLocal } from './sync.js';
import { getNode } from './libtv-client.js';
import { LRU } from './lru.js';

function sample(url = 'https://media.example/clip.mp4') {
  return { nodeKey: 'v-test', nodeType: 'video', name: '镜头 03', data: {
    params: { model: 'Wan 3.0', modeType: 'mixed2video', prompt: '开场 "{{Node i-one}}"\n{{Node a-one}} / {{Node missing}}',
      negativePrompt: '雾', settings: { ratio: '16:9', resolution: '720P', duration: 25, enableSound: 'on' },
      advancedSettings: { extendPrompt: 0 }, imageList: [{ nodeId: 'i-one', label: '院落', width: 2048,
        height: 1152, url: 'https://media.example/set.png' }],
      audioList: [{ nodeId: 'a-two', label: '乙' }, { nodeId: 'a-one', label: '甲', durationSec: 4.248 }],
      audioListOrder: ['a-one', 'a-two'], mixedList: [{ nodeId: 'a-old', label: '旧音色' }] },
    taskInfo: { taskId: '20261130000000000001', tracking: { commonParams: {
      model_version_id: 'wanx3.0', function_name: '全能参考', other: '留存' } } },
    resourceMeta: { items: [{ kind: 'video', mimeType: 'video/mp4', width: 1280, height: 720,
      byteSize: 36337712, durationSec: 25.03 }] }, action: 'video_generate', url: [url],
    resourceIds: ['res-demo'], nodeHistory: { count: 2, currentVersionId: 'n-demo' }, _updatedAtMs: 12345
  } };
}
test('附件映射、精确时长、长 ID、零值、参考排序及全量往返', () => {
  const node = sample(), doc = mapNode(node, 'project', 'clip.mp4');
  assert.deepEqual({ model: doc.generation.model, model_version_id: doc.generation.model_version_id,
    function_name: doc.generation.function_name, mode_type: doc.generation.mode_type, ratio: doc.generation.ratio,
    resolution: doc.generation.resolution, duration_sec: doc.generation.duration_sec,
    enable_sound: doc.generation.enable_sound, extend_prompt: doc.generation.extend_prompt },
    { model: 'Wan 3.0', model_version_id: 'wanx3.0', function_name: '全能参考', mode_type: 'mixed2video',
      ratio: '16:9', resolution: '720P', duration_sec: 25.03, enable_sound: 'on', extend_prompt: 0 });
  assert.equal(doc.libtv.version_id, 'n-demo');
  assert.equal(doc.libtv.task_id, '20261130000000000001');
  assert.deepEqual(doc.references.audios.map(x => x.node_id), ['a-one', 'a-two']);
  assert.equal(doc.media.byte_size, 36337712);
  assert.deepEqual(parsePrompt(dumpPrompt(doc)), doc);
  assert.deepEqual(doc.libtv.raw_node, node);
  const refs = referenceMap(doc);
  assert.equal(refs.get('i-one').width, 2048);
  assert.equal(refs.get('a-one').duration_sec, 4.248);
  assert.equal(refs.has('a-old'), false);
  assert.deepEqual(promptParts(doc.prompt, refs), ['开场 "', refs.get('i-one'), '"\n', refs.get('a-one'), ' / ', '{{Node missing}}']);
  assert.equal(plainPrompt(doc), '开场 "院落"\n甲 / ');
});
test('可选字段、图片扩展参数、时长回退与校验', () => {
  const sparse = { nodeKey: 'i-demo', data: { type: 'image', params: { cameraControl: { lens: '50mm' } } } };
  const doc = mapNode(sparse, 'project', 'image.png');
  assert.equal(doc.media.kind, 'image'); assert.equal(doc.generation.duration_sec, null);
  assert.equal(parsePrompt(dumpPrompt(doc)).libtv.raw_node.data.params.cameraControl.lens, '50mm');
  const node = sample(); delete node.data.resourceMeta;
  assert.equal(mapNode(node, 'project', 'f.mp4').generation.duration_sec, 25);
  for (const bad of [{ schema_version: 2 }, { ...doc, source: 'other' }, { ...doc, prompt: [] },
    { ...doc, generation: { duration_sec: '25.03' } }, { ...doc, references: { images: [null] } }]) {
    assert.throws(() => dumpPrompt(bad));
  }
  assert.throws(() => parsePrompt('schema_version: 1\nasset_file: demo.png\nx: &x [*x]'));
});
test('LRU 命中更新顺序，第 101 项淘汰最久未用项', () => {
  const cache = new LRU();
  for (let i = 0; i < 100; i++) cache.set(i, i);
  assert.equal(cache.get(0), 0); cache.set(100, 100);
  assert.equal(cache.get(1), undefined); assert.equal(cache.get(0), 0);
  assert.equal(cache.entries.size, 100);
});
test('并发上限与单项故障隔离', async () => {
  let active = 0, peak = 0;
  const results = [];
  await runPool(Array.from({ length: 16 }, (_, i) => i), 4, async i => {
    peak = Math.max(peak, ++active); await new Promise(resolve => setTimeout(resolve, 3)); active--;
    if (i === 4) throw Error('fixture');
  }, (_, result) => results.push(result.status));
  assert.equal(peak, 4); assert.equal(results.filter(x => x === 'failed').length, 1);
  assert.equal(results.length, 16);
});

async function temporary(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'libtv-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
function mockEagle(root) {
  const items = [], folders = [];
  let nextId = 0, nextFolderId = 0;
  return { items, folders, replacements: 0, item: {
    async get({ tags, url }) { return items.filter(i => url ? i.url === url : !tags || tags.every(tag => i.tags.includes(tag))); },
    async getById(id) { return items.find(i => i.id === id); },
    async addFromPath(file, options) {
      const id = String(++nextId), dir = path.join(root, id);
      await fs.mkdir(dir, { recursive: true });
      const filePath = path.join(dir, options.name + path.extname(file));
      await fs.copyFile(file, filePath);
      items.push({ id, filePath, url: options.website || '', ...options, async save() { return true; },
        async replaceFile(source) { this.replaced = (this.replaced || 0) + 1; await fs.copyFile(source, filePath); return true; } });
      return id;
    }
  }, folder: {
    async getAll() { return folders; },
    async create({ name }) { return this.createSubfolder(null, { name }); },
    async createSubfolder(parent, { name }) { const f = { id: 'f' + nextFolderId++, name, parent }; folders.push(f); return f; }
  } };
}
test('本地 N 级目录、空目录、同级复用、MD 迁移、镜像写回与增量更新', async t => {
  const dir = await temporary(t), root = path.join(dir, '素材 #1'), nested = path.join(root, 'U5', 'EP01');
  const api = mockEagle(path.join(dir, 'library')), resolve = await folderResolver(api);
  await fs.mkdir(path.join(nested, '空'), { recursive: true });
  const file = path.join(nested, '镜头 #1.png');
  await fs.writeFile(file, 'image'); await fs.writeFile(companion(file, 'md'), '旧版\nPrompt');
  await fs.writeFile(path.join(root, '.隐藏.jpg'), 'ignored');
  const entries = await scanLocal(root, resolve);
  assert.equal(entries.length, 1); assert.equal(api.folders.length, 4);
  assert.equal(await syncLocal(api, entries[0]), 'success');
  assert.equal(await syncLocal(api, entries[0]), 'skipped');
  const item = api.items[0]; assert.match(item.url, /^file:.*%23/);
  assert.equal(item.annotation, '旧版\nPrompt');
  const doc = await readSidecar(await locateItem(item), item.filePath);
  doc.prompt = '鏡'.repeat(510);
  await saveItem(item, doc);
  assert.equal(await fs.readFile(companion(file), 'utf8'), await fs.readFile(companion(item.filePath), 'utf8'));
  assert.equal(item.annotation.length, 500);
  doc.prompt = '外部编辑';
  await atomicWrite(companion(file), dumpPrompt(doc));
  await syncLocal(api, entries[0]);
  assert.equal(item.annotation, '外部编辑'); assert.equal(item.replaced, undefined);
  await fs.writeFile(file, 'changed image');
  assert.equal(await syncLocal(api, entries[0]), 'success');
  assert.equal(item.replaced, 1); assert.equal(api.items.length, 1);
  await Promise.all([resolve(['A', 'EP']), resolve(['B', 'EP']), resolve(['A', 'EP'])]);
  assert.equal(api.folders.filter(f => f.name === 'EP').length, 2);
  assert.equal((await fs.readdir(path.dirname(item.filePath))).some(f => f.endsWith('.tmp')), false);
});
test('CLI 完整 JSON 与包含空格的参数边界', { skip: process.platform === 'win32' }, async t => {
  const dir = await temporary(t), cli = path.join(dir, 'mock cli');
  await fs.writeFile(cli, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ nodeKey: "v-demo", data: { args: process.argv.slice(2) } }))', { mode: 0o700 });
  const node = await getNode(cli, '镜头 甲 & 乙', 'project');
  assert.deepEqual(node.data.args, ['node', '镜头 甲 & 乙', '-p', 'project']);
});

test('流式下载 32 MiB、两次重试、别名并发去重、覆盖及失败清理', async t => {
  const dir = await temporary(t), block = Buffer.alloc(64 * 1024, 17), size = block.length * 512;
  let calls = 0;
  // Stub only the transport: retries, stream backpressure, temp files and Eagle
  // operations still run through the production importer, without a network port.
  t.mock.method(http, 'get', (url, receive) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    const bad = url.pathname === '/bad';
    const status = bad ? 404 : ++calls <= 2 ? 503 : 200;
    function* chunks() {
      if (status === 200) for (let i = 0; i < 512; i++) yield block;
    }
    const response = Readable.from(chunks(), { objectMode: false });
    response.statusCode = status;
    response.headers = {};
    queueMicrotask(() => receive(response));
    return req;
  });
  const url = 'http://media.example';
  const node = sample(url + '/clip.mp4');
  node.data.resourceMeta.items[0].byteSize = size;
  const api = mockEagle(path.join(dir, 'library'));
  let transferred = 0;
  const options = { projectId: 'project', folder: 'test', overwrite: false, onBytes: n => transferred += n };
  const sync = remoteImporter(api, options);
  assert.deepEqual(await Promise.all([sync(node), sync(node)]), ['success', 'skipped']);
  assert.equal(calls, 3); assert.equal(transferred, size); assert.equal(api.items.length, 1);
  assert.equal(await remoteImporter(api, options)(node), 'skipped'); assert.equal(calls, 3);
  const item = api.items[0];
  assert.ok(item.tags.includes('libtv:ver:n-demo'));
  assert.equal(parsePrompt(await fs.readFile(companion(item.filePath), 'utf8')).libtv.node_key, 'v-test');
  assert.equal(await remoteImporter(api, { ...options, overwrite: true })(node), 'success');
  assert.equal(calls, 4); assert.equal(item.replaced, 1); assert.equal(api.items.length, 1);
  const target = path.join(dir, 'partial.mp4');
  await assert.rejects(download(url + '/clip.mp4', target, () => {}, size + 1), /长度/);
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  await assert.rejects(download(url + '/bad', target), /404/);
});

test('读写镜像失败可恢复，库内文档保持完整，重试后摘要一致', async t => {
  const dir = await temporary(t);
  const origin = path.join(dir, 'offline', 'source.png');
  const { pathToFileURL } = await import('node:url');
  const item = { id: 'demo', filePath: path.join(dir, 'asset.png'), url: pathToFileURL(origin).href,
    annotation: '', async save() { return true; } };
  const doc = { ...newPrompt('asset.png'), prompt: '完整文档' };
  await assert.rejects(saveItem(item, doc), /库内 YAML 已保存/);
  assert.equal(parsePrompt(await fs.readFile(companion(item.filePath), 'utf8')).prompt, doc.prompt);
  await fs.mkdir(path.dirname(origin));
  await saveItem(item, doc);
  assert.equal(parsePrompt(await fs.readFile(companion(origin), 'utf8')).prompt, item.annotation);
  assert.equal(item.annotation, doc.prompt);
});

test('整画布按 key 枚举，保留重名节点，拒绝分组、重复或截断结果', { skip: process.platform === 'win32' }, async t => {
  const { enumerateNodes, canvasId } = await import('./libtv-client.js');
  const dir = await temporary(t), cli = path.join(dir, 'fixture-cli');
  await fs.writeFile(cli, `#!/usr/bin/env node
const [cmd,key,flag,id]=process.argv.slice(2);
if(cmd!=='node'||flag!=='-p') process.exit(2);
if(key==='list') console.log(JSON.stringify({projectUuid:id,scope:id==='group'?'group':'all',count:id==='short'?4:2,
 nodes:id==='duplicate'?[{id:'i-1',name:'同名'},{id:'i-1',name:'同名'}]:[{id:'i-1',name:'同名'},{id:'i-2',name:'同名'}]}));
else console.log(JSON.stringify({nodeKey:key,name:'同名',data:{type:'image'}}));
`, { mode: 0o700 });
  const projectId = canvasId('https://www.liblib.tv/canvas?projectId=unit5');
  assert.equal(projectId, 'unit5');
  assert.equal(canvasId('https://www.liblib.tv/canvas?spaceId=12345&projectId=0123456789abcdef0123456789abcdef'), '0123456789abcdef0123456789abcdef');
  assert.throws(() => canvasId('https://www.liblib.tv/canvas/share?shareId=test'));
  const scan = id => enumerateNodes(null, { cli, projectId:id, concurrency:2 }, () => {}, (_,e) => { throw e; });
  assert.deepEqual((await scan(projectId)).map(n => n.nodeKey), ['i-1','i-2']);
  await assert.rejects(scan('group'), /不完整/);
  await assert.rejects(scan('short'), /不完整/);
  await assert.rejects(scan('duplicate'), /重复/);
});

test('全量产物及引用首次只下载缺项，重复运行零下载，丢失或损坏仅修复对应文件', async t => {
  const { inventory } = await import('./canvas-assets.js');
  const { createMediaIndex } = await import('./remote-import.js');
  const dir = await temporary(t), local = path.join(dir, 'downloads');
  await fs.mkdir(local);
  const api = mockEagle(path.join(dir, 'lib'));
  const base = 'http://media.example/';
  const node = { nodeKey:'v-first', name:'镜头', nodeType:'video', data:{
    url:[base+'one.mp4?Expires=11',base+'two.mp4'], resourceIds:['r1','r2'],
    nodeHistory:{currentVersionId:'n-x',count:1}, resourceMeta:{items:[{byteSize:5},{byteSize:5}]},
    params:{prompt:'原始', imageList:[{nodeId:'i-local',url:base+'local.png',label:'角色'}],
      audioList:[{nodeId:'a-voice',url:base+'voice.wav',label:'音色'}],
      mixedList:[{mediaType:'audio',nodeId:'a-stale',url:base+'stale.wav'}]} }};
  const imageNode = {nodeKey:'i-local',name:'角色',nodeType:'image',data:{url:[base+'local.png'],resourceIds:['resource-image']}};
  const second = {nodeKey:'v-other',name:'其他镜头',nodeType:'video',data:{url:[base+'one.mp4?Expires=12'],
    resourceIds:['r1'],params:{audioList:node.data.params.audioList}}};
  const textNode = {nodeKey:'t-note',name:'对白',nodeType:'text',data:{content:['第一句','第二句']}};
  const localFile = path.join(local, 'renamed.png');
  await fs.writeFile(localFile,'LOCAL');
  await fs.writeFile(companion(localFile),dumpPrompt(mapNode(imageNode,'unit5','renamed.png')));
  let gets = [];
  t.mock.method(http,'get',(url,cb) => {
    gets.push(url.pathname);
    const req = new EventEmitter(); req.setTimeout=()=>{};
    const response = Readable.from([Buffer.from('bytes')]); response.statusCode=200; response.headers={};
    queueMicrotask(()=>cb(response)); return req;
  });
  async function run() {
    const {assets,empty}=inventory([node,second,imageNode,textNode,{nodeKey:'g',data:{type:'group'}}],(_,e)=>{throw e});
    assert.equal(empty,1); assert.equal(assets.length,6);
    const index=await createMediaIndex(api,local);
    const sync=remoteImporter(api,{projectId:'unit5',folder:'folder',mediaIndex:index});
    const results=[];
    await runPool(assets,4,sync,(_,result)=>results.push(result));
    for (const r of results) if(r.error) throw r.error;
    return results;
  }
  await run();
  assert.deepEqual(gets.sort(),['/one.mp4','/two.mp4','/voice.wav']);
  assert.equal(api.items.length,6);
  const secondOutput=api.items.find(i=>i.tags.includes('libtv:output:1'));
  const y=parsePrompt(await fs.readFile(companion(secondOutput.filePath),'utf8'));
  assert.equal(y.media.source_url,base+'two.mp4'); assert.equal(y.libtv.resource_id,'r2');
  assert.deepEqual(y.libtv.raw_node,node);
  const image=api.items.find(i=>i.tags.includes('libtv:key:i-local'));
  assert.equal(await fs.readFile(image.filePath,'utf8'),'LOCAL');
  secondOutput.tags.push('精选');
  y.prompt='本地编辑'; y.notes='我的笔记'; await fs.writeFile(companion(secondOutput.filePath),dumpPrompt(y));
  gets=[]; node.data.params.prompt='远端编辑'; node.data.url[0]=base+'one.mp4?Expires=22';
  assert.ok((await run()).every(r=>r.status==='skipped')); assert.equal(gets.length,0);
  const refreshed=parsePrompt(await fs.readFile(companion(secondOutput.filePath),'utf8'));
  assert.equal(refreshed.prompt,'本地编辑'); assert.equal(refreshed.notes,'我的笔记');
  assert.equal(refreshed.libtv.raw_node.data.params.prompt,'远端编辑');
  assert.ok(secondOutput.tags.includes('精选'));
  await fs.writeFile(secondOutput.filePath,'x');
  await run(); assert.deepEqual(gets,['/two.mp4']); assert.equal(api.items.length,6);
  await fs.unlink(image.filePath); gets=[];
  await run(); assert.equal(gets.length,0); assert.equal(await fs.readFile(image.filePath,'utf8'),'LOCAL');
});

test('同名本地文件仅在明确启用且唯一同规格时可复用', async t => {
  const { outputs }=await import('./canvas-assets.js');
  const { createMediaIndex }=await import('./remote-import.js');
  const dir=await temporary(t), root=path.join(dir,'download');
  await fs.mkdir(root); await fs.writeFile(path.join(root,'镜头 03.mp4'),'video');
  const node=sample();node.data.resourceMeta.items[0].byteSize=5;
  const [asset]=outputs(node);
  const api=mockEagle(path.join(dir,'library'));
  const index=await createMediaIndex(api,root,false);
  assert.equal(index.names.size,0);
  const allowed=await createMediaIndex(api,root,true,()=>{},[asset]);
  await remoteImporter(api,{projectId:'canvas',mediaIndex:allowed})(asset);
  assert.equal(await fs.readFile(api.items[0].filePath,'utf8'),'video');
  const ambiguous=await createMediaIndex(api,root,true,()=>{},[asset,{...asset,urlKey:'other'}]);
  assert.equal(ambiguous.names.size,0);
});

test('Eagle 文件夹链接精确入库，重复同步不创建目录或素材', async t => {
  const { destination } = await import('./eagle-folders.js');
  const api = mockEagle(await temporary(t));
  const target = { id:'MTESTROOT1234', name:'本集', children:[] };
  const forbidden = () => { throw Error('直接模式不应查询目录树或建目录'); };
  api.folder = { getById: async id => id === target.id && target, getAll: forbidden, create: forbidden, createSubfolder: forbidden };
  const link = 'http://localhost:41595/folder?id=' + target.id;
  const asset = { nodeKey:'t-shot', nodeType:'text', name:'旁白', data:{content:['测试']} };
  for (let i = 0; i < 2; i++) {
    const route = await destination(api, link, 'direct');
    assert.equal(route.id, target.id);
    const sync = remoteImporter(api, { projectId:'demo', folder:route.forAsset });
    assert.equal(await sync(asset), i === 0 ? 'success' : 'skipped');
  }
  assert.equal(api.items.length, 1);
  assert.deepEqual(api.items[0].folders, [target.id]);
  await assert.rejects(destination(api, link.replace(target.id,'MUNKNOWN1234')), /找不到/);
  await assert.rejects(destination(api, 'http://localhost:41595/item?id=OTHER'), /链接/);
});

test('嵌套目录和同名异父目录，选择复用分类时，缺失分类回到目标 ID', async () => {
  const { destination } = await import('./eagle-folders.js');
  const leaf = {id:'image-here',name:'图片素材'}, parent = {id:'images',name:'图片',children:[leaf]};
  const root = {id:'MROOT00000001', name:'剧集', children:[parent]};
  const other = { id:'other',name:'剧集',children:[{id:'other-i',name:'图片',children:[{id:'wrong',name:'图片素材'}]}] };
  let created = 0;
  const api = {folder:{getAll:async()=>[other,root],getById:async id=>id===root.id && root,
    getSelected:async()=>[root],createSubfolder:async()=>{created++;},create:async()=>{created++;}}};
  const image = {kind:'image',node:{data:{}}}, audio = {kind:'audio',node:{data:{}}};
  for (const input of ['', root.id, 'http://localhost:41595/folder/?view=grid&id='+root.id+'#top']) {
    const route = await destination(api,input,'existing');
    assert.deepEqual(await Promise.all(Array.from({length:12},()=>route.forAsset(image))),Array(12).fill(leaf.id));
    assert.equal(await route.forAsset(audio), root.id);
  }
  root.children.push({id:'duplicate',name:'图片'});
  await assert.rejects((await destination(api,root.id,'existing')).forAsset(image), /多个/);
  api.folder.getSelected=async()=>[];
  await assert.rejects(destination(api,''), /选中/);
  assert.equal(created,0);
});

test('按需补建分类，并发及重开后复用相同目录', async () => {
  const { destination } = await import('./eagle-folders.js');
  const api=mockEagle('unused');
  const root=await api.folder.create({name:'剧集'});
  api.folder.getById=async id=>api.folders.find(f=>f.id===id);
  const video={kind:'video',name:'片段',meta:{width:720,height:1280},node:{data:{}}};
  const input='http://localhost:41595/folder?id='+root.id;
  let expected;
  for (let i=0;i<2;i++) {
    const route=await destination(api,input,'create');
    const ids=await Promise.all(Array.from({length:12},()=>route.forAsset(video)));
    expected ??= ids[0];
    assert.ok(ids.every(id=>id===expected));
  }
  assert.deepEqual(api.folders.map(f=>f.name),['剧集','视频','Aroll','竖屏']);
});

test('文件夹选择器合并扁平和嵌套条目，同名目录分别绑定各自的 ID', async () => {
  const { folderChoices, destination } = await import('./eagle-folders.js');
  const rows = [
    { id: 'alpha', name: '甲', children: [{ id: 'one', name: '镜头' }] },
    { id: 'beta', name: '乙', children: ['two'] },
    { id: 'one', name: '镜头' }, { id: 'two', name: '镜头' }
  ];
  const choices = folderChoices(rows);
  assert.equal(choices.length, 4);
  const first = choices.find(row => row.path === '甲 / 镜头');
  const second = choices.find(row => row.path === '乙 / 镜头');
  assert.equal(first.id, 'one');
  assert.equal(second.id, 'two');
  const api = { folder: { getById: async id => rows.find(row => row.id === id) } };
  for (const { id } of [first, second]) {
    const target = await destination(api, id, 'direct');
    assert.equal(target.forAsset({}), id);
  }
});

test('复用分类模式把文本、脚本及分镜归入同级文档，旧素材与并发任务复用目录', async t => {
  const { destination } = await import('./eagle-folders.js');
  const { outputs } = await import('./canvas-assets.js');
  const api = mockEagle(await temporary(t));
  const root = await api.folder.create({ name: '本集' });
  const other = await api.folder.create({ name: '另一集' });
  await api.folder.createSubfolder(other.id, { name: '文档' });
  api.folder.getById = async id => api.folders.find(row => row.id === id);
  const assets = ['text', 'script', 'storyboard'].flatMap(kind =>
    outputs({ nodeKey: kind, nodeType: kind, data: { content: ['台词'] } }));
  const oldSync = remoteImporter(api, { projectId: 'demo', folder: root.id });
  assert.equal(await oldSync(assets[0]), 'success');
  const oldId = api.items[0].id;
  for (let pass = 0; pass < 2; pass++) {
    const route = await destination(api, root.id, 'existing');
    const sync = remoteImporter(api, { projectId: 'demo', folder: route.forAsset });
    const statuses = await Promise.all(assets.map(sync));
    assert.deepEqual(statuses, pass ? ['skipped', 'skipped', 'skipped'] : ['skipped', 'success', 'success']);
  }
  const docs = api.folders.filter(row => row.name === '文档' && row.parent === root.id);
  assert.equal(docs.length, 1);
  assert.equal(api.items.length, 3);
  assert.equal(api.items[0].id, oldId);
  assert.deepEqual(api.items[0].folders, [root.id, docs[0].id]);
  for (const item of api.items.slice(1)) assert.deepEqual(item.folders, [docs[0].id]);

  for (const layout of ['existing', 'create']) {
    const route = await destination(api, root.id, layout);
    for (const source of [
      { url: 'https://media.example/table.CSV?version=1' },
      { meta: { mimeType: 'text/plain; charset=UTF-8' } },
      { meta: { extension: '.JSON' } }
    ]) assert.equal(await route.forAsset({ node: { data: {} }, ...source }), docs[0].id);
    const docsTarget = await destination(api, docs[0].id, layout);
    assert.equal(await docsTarget.forAsset(assets[0]), docs[0].id);
  }
  assert.equal(api.folders.length, 4);
});

test('默认同步以所选 ID 为根，枚举素材前就补齐完整项目模板', async () => {
  const { destination, folderChoices } = await import('./eagle-folders.js');
  const api = mockEagle('unused');
  const root = await api.folder.create({ name: '本集' });
  api.folder.getById = async id => api.folders.find(f => f.id === id);
  const sibling = await api.folder.create({ name: '另一集' });
  await api.folder.createSubfolder(sibling.id, { name: '图片' });
  const link = 'http://localhost:41595/folder?id=' + root.id;
  const expected = [
    '图片', '图片/包装设计素材', '图片/图片素材', '导出', '导出/小样', '导出/成片',
    '视频', '视频/Aroll', '视频/Aroll/横屏', '视频/Aroll/竖屏', '视频/Broll', '视频/其他素材',
    '音频', '音频/BGM', '音频/音效', '文档'
  ];
  function projectPaths() {
    return folderChoices(api.folders).filter(f => f.path.startsWith('本集 / '))
      .map(f => f.path.split(' / ').slice(1).join('/')).sort();
  }
  const route = await destination(api, link);
  assert.deepEqual(projectPaths(), expected.sort());
  const before = api.folders.map(f => f.id);
  const reused = await destination(api, link);
  const clip = { kind: 'video', meta: { width: 720, height: 1280 }, node: { data: {} } };
  assert.equal(await route.forAsset(clip), await reused.forAsset(clip));
  assert.deepEqual(api.folders.map(f => f.id), before);
  const missing = api.folders.findIndex(f => f.name === '小样');
  const [removed] = api.folders.splice(missing, 1);
  let created = 0;
  const create = api.folder.createSubfolder.bind(api.folder);
  api.folder.createSubfolder = async (parent, options) => {
    assert.equal(parent, removed.parent);
    assert.equal(options.name, '小样');
    created++;
    return create(parent, options);
  };
  await destination(api, link);
  assert.equal(created, 1);
  assert.deepEqual(projectPaths(), expected);
});

test('最近六小时按节点时间筛选，包含边界与引用，超过十几个节点也不截断', async () => {
  const { filterNodesByAge } = await import('./libtv-client.js');
  const { inventory } = await import('./canvas-assets.js');
  const now = Date.now(), boundary = now - 6 * 3600000;
  const node = (i, time) => ({ nodeKey: 't-' + i, nodeType: 'text',
    data: { _updatedAtMs: time, content: ['台词 ' + i] } });
  const recent = Array.from({ length: 24 }, (_, i) => node(i, boundary + i));
  recent[0].data.params = { imageList: [{ nodeId: 'i-ref', url: 'https://media.example/ref.png' }] };
  const all = [...recent, node('old', boundary - 1), node('undated', 0)];
  const filtered = filterNodesByAge(all, 6, now);
  assert.deepEqual(filtered, recent);
  assert.equal(inventory(filtered, assert.fail).assets.length, 25);
});

test('自动接收分批补齐历史及四类新素材，只查询有限节点并重试失败项', { skip: process.platform === 'win32' }, async t => {
  const { checkAssets } = await import('./video-watch.js');
  const dir = await temporary(t), cli = path.join(dir, 'libtv');
  await fs.writeFile(cli, `#!/usr/bin/env node
const fs=require('node:fs'), path=require('node:path'), dir=__dirname;
const [cmd,key]=process.argv.slice(2);
const data=JSON.parse(fs.readFileSync(path.join(dir,'fixture.json')));
fs.appendFileSync(path.join(dir,'calls'),key+'\\n');
if (key==='list') console.log(JSON.stringify({projectUuid:'demo',scope:'all',count:data.length,nodes:data.map(n=>({id:n.nodeKey,type:n.nodeType,name:n.nodeKey}))}));
else console.log(JSON.stringify(data.find(n=>n.nodeKey===key)));
`, { mode: 0o700 });
  const rows = Array.from({length:262}, (_,i) => ({ nodeKey:'i-'+i, nodeType:'image', data:{} }));
  rows.push({nodeKey:'v-old',nodeType:'video',data:{url:['https://example.org/old.mp4']}});
  let binding = { cli, projectId:'demo' };
  const imported = [];
  let fail = false;
  async function run() {
    await fs.writeFile(path.join(dir,'fixture.json'),JSON.stringify(rows));
    await fs.writeFile(path.join(dir,'calls'),'');
    const result = await checkAssets(binding, async a => {
      if (fail && a.kind === 'video') throw Error('暂时不可用');
      imported.push(a); return 'success';
    });
    const calls = (await fs.readFile(path.join(dir,'calls'),'utf8')).trim().split('\n');
    assert.equal(calls[0],'list');
    assert.ok(calls.length <= 7);
    return result;
  }
  assert.equal((await run()).imported,1);
  const fresh = {nodeKey:'v-new',nodeType:'video',data:{taskInfo:{status:1}}};
  rows.push(fresh, {nodeKey:'a-song',nodeType:'audio',data:{url:['https://example.org/bgm.wav']}},
    {nodeKey:'i-photo',nodeType:'image',data:{url:['https://example.org/photo.jpg']}},
    {nodeKey:'t-note',nodeType:'text',data:{content:'文字',params:{imageList:[{url:'https://example.org/ref.jpg',label:'参考图'}]}}});
  assert.equal((await run()).imported,4);
  fresh.data = {url:['https://example.org/new.mp4'],taskInfo:{status:2}};
  fail=true;
  assert.equal((await run()).errors.length,1);
  fail=false;
  binding=JSON.parse(JSON.stringify(binding));
  assert.equal((await run()).imported,1);
  assert.equal((await run()).imported,0);
  fresh.data.url=['https://example.org/redo.mp4'];
  assert.equal((await run()).imported,1);
  assert.deepEqual(imported.map(a=>a.text ?? a.url.split('/').pop()).sort(),
    ['bgm.wav','new.mp4','old.mp4','photo.jpg','redo.mp4','ref.jpg','文字'].sort());
});

test('全画布缓存命中仍读取最新名单，先同步新节点；指定节点跳过列表', {skip:process.platform==='win32'}, async t => {
  const { enumerateNodes }=await import('./libtv-client.js');
  const dir=await temporary(t), cli=path.join(dir,'libtv');
  await fs.writeFile(cli,`#!/usr/bin/env node
const key=process.argv[3];
require('node:fs').appendFileSync(require('node:path').join(__dirname,'calls'),key+'\\n');
const nodes=['old','new'].map(id=>({id,name:id,type:'video'}));
console.log(JSON.stringify(key==='list'?{projectUuid:'demo',scope:'all',count:2,nodes}:{nodeKey:key,name:key,nodeType:'video',data:{}}));
`,{mode:0o700});
  const at=Date.now()-5000;
  let cached={at,nodes:[{nodeKey:'old',name:'old',nodeType:'video',data:{}}]};
  const seen=[];
  const options={cli,projectId:'demo',concurrency:1,cache:{get:()=>cached,set:v=>{cached=v}},onNode:n=>seen.push(n.nodeKey)};
  const scan = names=>enumerateNodes(names,options,()=>{},assert.fail);
  await scan(null); await scan(null); await scan(['new']);
  assert.deepEqual(seen,['new','old','old','new','new']);
  assert.equal(cached.at,at);
  assert.equal(await fs.readFile(path.join(dir,'calls'),'utf8'),'list\nnew\nlist\nnew\n');
});

test('Eagle 入库通知仅报告成功项，可汇总、静音或关闭，失败不会中断入库', async t => {
  const { importNotice } = await import('../plugins/eagle-libtv-sync/import-notice.js');
  const sent = [];
  let enabled = true;
  const api = { notification: { show: async options => { sent.push(options); } } };
  const receipt = importNotice(api, () => enabled, '第 1 集');
  receipt.record('已存在', 'skipped');
  receipt.record('未完成', 'failed');
  await receipt.flush();
  assert.equal(sent.length, 0);
  receipt.record('镜头 3', 'success');
  await receipt.flush();
  assert.equal(sent[0].body, '镜头 3 → 第 1 集');
  assert.equal(sent[0].mute, true);
  receipt.record('图片', 'success');
  receipt.record('音色', 'success');
  await Promise.all([receipt.flush(), receipt.flush()]);
  assert.equal(sent[1].title, 'LibTV 已入库 2 项素材');
  enabled = false;
  receipt.record('静音测试', 'success');
  await receipt.flush();
  enabled = true;
  await receipt.flush();
  assert.equal(sent.length, 2);
  api.notification.show = async () => { throw Error('unavailable'); };
  const warning = t.mock.method(console, 'warn', () => {});
  receipt.record('已保存', 'success');
  await receipt.flush();
  assert.equal(warning.mock.callCount(), 1);
});

test('册次、单元、页码和镜头规则定位已有 Eagle 目录；不匹配或多个候选走默认目录', async t => {
  const { assetDestination } = await import('./eagle-folders.js');
  const api = mockEagle(await temporary(t));
  const folder = async (parent, name) => (await api.folder.createSubfolder(parent, {name})).id;
  const fallback = await folder(null, '待归档'), shot = await folder(null, '单镜归档');
  const upper = await folder(null, '四上'), lower = await folder(null, '四下');
  const u5 = await folder(upper, 'U5-The-weather-and-us'), u6 = await folder(upper, 'U6-Other');
  const page = await folder(u5,'u5-p56-ep29'), p55 = await folder(u5,'u5-p55-ep28');
  const p5 = await folder(u5,'u5-p5-ep1');
  await folder(u6,'u6-p56-ep31');
  await folder(await folder(lower,'U5-unit'),'u5-p55-ep88');
  const five = await folder(await folder(await folder(null,'五年级下册'),'U5-unit'),'P55-new');
  api.folder.getById = async id => api.folders.find(f => f.id === id);
  const rules = '4a-p55-s04 = http://localhost:41595/folder?id=' + shot;
  const routes = await assetDestination(api, fallback, 'template', rules);
  const root = async name => (await routes.projectFor({name})).id;
  assert.equal(await root('4a-u5-p56-20261204144740-s01-v3'), page);
  assert.equal(await root('4a-P55-s040'), p55);
  assert.equal(await root('4a-U5-P55-20261204-S04-v3'), shot);
  assert.equal(await root('4A-P55-S04'), shot);
  assert.equal(await root('4A-P5-S04'), p5);
  assert.equal(await root('5b-p55-S01'), five);
  for (const name of ['全局参考图','4A-P56-S01','4A-U9-P55','5a-p55','4a-p550','4A-P55X']) assert.equal(await root(name),fallback);
  const targets = await Promise.all(['video','image','audio','text'].map(kind =>
    routes.forAsset({name:'4A-U5-P56-s01',kind,node:{data:{}},meta:{width:10,height:20}})));
  const fullPath = id => {
    const parts = [];
    while (id && id !== page) { const f=api.folders.find(f=>f.id===id); parts.unshift(f.name); id=f.parent; }
    assert.equal(id,page); return parts.join('/');
  };
  assert.deepEqual(targets.map(fullPath),['视频/Aroll/竖屏','图片/图片素材','音频/音效','文档']);
  await assert.rejects(assetDestination(api, fallback, 'template', '4a-p55 = missing'),/找不到/);
  await assert.rejects(assetDestination(api, fallback, 'template', rules+'\n'+rules),/重复/);
  api.folders.splice(api.folders.findIndex(f => f.id === shot),1);
  const restored = await assetDestination(api, fallback, 'template', rules, undefined, {validateRules:false});
  assert.equal((await restored.projectFor({name:'4a-p55-s04'})).id,fallback);
});

test('后台正在比对时点击更新，旧任务停止入库，新任务使用新 ID，错误配置保留上次绑定', async t => {
  const { bindAssetWatch } = await import('../plugins/eagle-libtv-sync/watch-controls.js');
  const dir = await temporary(t), api = mockEagle(dir);
  const cli = path.join(dir, 'libtv');
  if (process.platform === 'win32') return t.skip('测试 CLI 使用 shebang');
  await fs.writeFile(cli, `#!/usr/bin/env node
const key=process.argv[3];
console.log(JSON.stringify(key==='list'?{scope:'all',projectUuid:'demo',count:1,nodes:[{id:'t',type:'text',name:'note'}]}:{nodeKey:'t',name:'note',nodeType:'text',data:{content:['hello']}}));
`, {mode:0o700});
  const oldFolder = await api.folder.create({name:'旧'}), newFolder = await api.folder.create({name:'新'});
  api.folder.getById = async id => api.folders.find(f=>f.id===id);
  api.library = {path:'test-library'};
  let check;
  api.onPluginShow = fn => { check=fn; }; api.onPluginRun = () => {};
  const fields = new Map();
  const el = id => { if (!fields.has(id)) fields.set(id,{value:'',textContent:''}); return fields.get(id); };
  const storage = new Map();
  const globals = {eagle:api, document:{getElementById:el}, localStorage:{getItem:k=>storage.get(k)??null,
    setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}};
  t.after(()=>{if(el('watch').onclick && !el('update-watch').hidden) el('watch').onclick();});
  for (const [k,v] of Object.entries(globals)) {
    const desc = Object.getOwnPropertyDescriptor(globalThis,k);
    Object.defineProperty(globalThis,k,{configurable:true,value:v});
    t.after(()=>desc?Object.defineProperty(globalThis,k,desc):delete globalThis[k]);
  }
  el('project').value='demo'; el('cli').value=cli; el('placement').value='direct';
  let target=oldFolder.id;
  const delivered = [];
  const notices = name => ({record:()=>delivered.push(name),flush:()=>{}});
  const watch = bindAssetWatch({value:()=>target},()=>false,()=>'',notices);
  await el('watch').onclick();
  let signalEntered, unblock;
  const entered = new Promise(resolve => { signalEntered = resolve; });
  const released = new Promise(resolve => { unblock = resolve; });
  const get=api.item.get;
  api.item.get=async opts=>{signalEntered(); await released; return get(opts);};
  check();
  await entered;
  target=newFolder.id;
  const updating=el('update-watch').onclick();
  unblock(); await updating;
  assert.equal(watch.configuring(),false);
  assert.equal(api.items.length,0);
  check();
  for(let i=0;i<200 && !delivered.length;i++) await new Promise(r=>setTimeout(r,20));
  assert.deepEqual(delivered,['新']);
  assert.deepEqual(api.items[0].folders,[newFolder.id]);
  el('route-rules').value='invalid rule';
  await el('update-watch').onclick();
  assert.match(el('watch-config-message').textContent,/未应用/);
  assert.equal(JSON.parse(storage.get('libtv-sync.video-watch.v1')).folderId,newFolder.id);
});

test('截图同名同目录零下载；废纸篓、清空废纸篓后重新同步仅补回一次', async t => {
  const dir = await temporary(t), api = mockEagle(dir);
  const name = '4A-P56-S03-v1', leaf = 'p56-landscape';
  const url = 'http://media.example/clip.mp4';
  const asset = { name, nodeKey:'v-clip', nodeType:'video', data:{url:[url]} };
  const existing = path.join(dir, name+'.mp4');
  await fs.writeFile(existing, 'video');
  const imported = await api.item.addFromPath(existing, {name,folders:[leaf,'favorites'],tags:['手动精选']});
  const original = await api.item.getById(imported);
  original.ext = 'mp4'; original.annotation = '我的备注';
  let downloads = 0, adds = 0;
  const add = api.item.addFromPath;
  t.mock.method(api.item,'addFromPath',async (...args) => { adds++; return add(...args); });
  t.mock.method(http,'get',(_url, receive) => {
    downloads++;
    const req = new EventEmitter(); req.setTimeout = () => {};
    const res = Readable.from(['video']); res.statusCode = 200; res.headers = {};
    queueMicrotask(()=>receive(res)); return req;
  });
  const sync = () => remoteImporter(api, {projectId:'demo',folder:leaf})(asset);
  assert.equal(await sync(),'skipped');
  assert.deepEqual([downloads,adds,original.annotation],[0,0,'我的备注']);
  assert.equal(await remoteImporter(api, {projectId:'demo',folder:leaf,overwrite:true})(asset),'skipped');
  assert.deepEqual([downloads,adds],[0,0]);
  original.isDeleted = true; // Eagle still returns an item and a valid filePath for trash.
  assert.equal(await sync(),'success');
  assert.equal(await sync(),'skipped');
  assert.deepEqual([downloads,adds],[1,1]);
  const restored = api.items.at(-1);
  restored.isDeleted = true; // This copy has all the LibTV source and version tags.
  assert.equal(await sync(),'success');
  assert.deepEqual([downloads,adds],[2,2]);
  assert.deepEqual(api.items.at(-1).folders,[leaf]);
  api.items.splice(0);
  assert.equal(await sync(),'success');
  assert.equal(await sync(),'skipped');
  assert.deepEqual([downloads,adds],[3,3]);
});

test('并发同名不同来源只入库一次；同名其他目录、不同扩展名不占用目标位置', async t => {
  const dir = await temporary(t), api = mockEagle(dir);
  const name = '4A-P56-S03-v1', file = path.join(dir,'asset.txt');
  await fs.writeFile(file,'manual');
  await api.item.addFromPath(file,{name,folders:['other-page'],tags:[]});
  const image = path.join(dir,'asset.png');
  await fs.writeFile(image,'image');
  await api.item.addFromPath(image,{name,folders:['target'],tags:[]});
  const sync = remoteImporter(api,{projectId:'demo',folder:'target'});
  const assets = ['first','second','third'].map((key,i) => ({
    nodeKey:key,name:i === 1 ? name+'.txt' : name,nodeType:'text',data:{content:[key]}
  }));
  assert.deepEqual((await Promise.all(assets.map(sync))).sort(),['skipped','skipped','success']);
  assert.equal(api.items.length,3);
  assert.deepEqual(api.items.at(-1).folders,['target']);
});
