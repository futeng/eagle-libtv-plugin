# eagle-libtv-plugin

全量枚举 LibTV 画布，或扫描本地素材目录，只把缺少的素材同步到 Eagle，在右侧检查器查看、编辑提示词，直接预览提示词里引用的图片和音色。适用于 Eagle 4.0+，使用 MIT 协议。

## 在 Eagle 中加载

1. 保留整个仓库的目录结构。在仓库根目录执行下面的命令。开发与测试推荐 Node.js 20+，插件运行使用 Eagle 自带的 Node.js。
2. 在 Eagle 工具栏打开 **插件 → 开发者选项 → 导入本地项目**，依次选择 `plugins/eagle-libtv-sync` 和 `plugins/eagle-prompt-inspector`。如果对话框要求选择文件，选择对应目录的 `manifest.json`。两个开发目录都通过相对路径引用仓库内的 `shared/`。
3. 从插件菜单打开 **LibTV 素材同步**。在 Eagle 内单选一张图片或一个视频，右侧会出现 **Prompt 检查器**。窗口插件与 Inspector 各有独立的 manifest 和入口。

```sh
npm ci --prefix shared
npm test --prefix shared
```

无需构建或启动开发服务器。LibTV 拉取使用已经登录的本地 CLI。本地目录同步及 Inspector 可以独立使用。插件会查找用户目录下的标准 CLI 安装位置，也支持自定义路径。若 Eagle 找不到 CLI，在终端用 `command -v libtv` 查询位置，将可执行文件路径填入窗口。在 Windows 上应选择可由系统直接执行的 CLI 程序。

## 同步方式

| 来源 | 操作 | 重复同步 |
| --- | --- | --- |
| 整张 LibTV 画布（默认） | 粘贴完整画布 URL 或画布 ID，点击 **开始同步**。URL 中的 `projectId` 作为画布 ID，`spaceId` 作为所属工作区信息保留；同步范围以 `projectId` 为准。插件在无分组绑定的临时目录中执行 `node list`，校验返回的画布、范围和数量，再按 nodeKey 查询全部详情。 | 比对整个当前 Eagle 库及可选的本地下载目录，只下载缺少的媒体。重复运行显示实际下载数。 |
| 指定 LibTV 节点 | 选择 **指定节点**，每行填一个名称或 key。 | 使用同一套多产物枚举、引用提取、去重和修复流程。 |

本地目录扫描函数仍保留在 shared 层，供旧配置和测试兼容；当前插件界面聚焦 LibTV → Eagle 全量同步，不再显示独立的本地目录入口。

窗口记忆 Project ID、CLI 路径、目标目录。两个来源共享可调并发池，默认 4。进度面板展示完成数、汇总下载速率、成功/跳过/失败计数及逐项错误。CLI 查询和下载失败最多额外重试两次。重复执行能修复中断的 LibTV 导入。

**整画布会收集什么？** 图片、视频和音频节点的每一个成品都有独立条目，可分别打标。扫描还会收集镜头引用的图、音频和视频。同一个引用与画布成品重合时复用成品。文本节点导出 TXT；脚本与分镜节点未返回独立成品时，保存 CLI 返回的 JSON。空节点和纯分组参与枚举，进度面板单独显示没有独立文件的节点数。CLI 1.2.0 的查询契约只给出当前版本以及历史版本计数，本次全量范围为当前画布返回的数据。之后同步到的新版本会与已有版本分别保留。

**如何复用以前下载的文件？** 默认比对当前 Eagle 库。展开 **比对其他本地下载目录** 可选择一个目录，递归读取其中的媒体与同名 YAML。优先使用资源 ID、媒体来源 URL 或画布/节点/版本/产物序号识别；已知大小时会核对磁盘文件字节数。旧版插件入库的首个成品可以通过旧标签及伴生文档识别。缺失或大小异常的文件会优先从另一份有效本地副本修复，找不到才请求网络。不同节点或版本引用同一份媒体时可各自保存元数据和标签，并复用本地文件入库。

以前手动下载、缺少来源信息的文件，可勾选 **无伴生文件时，允许按唯一同名、同格式、同字节数复用**。该选项默认关闭。匹配要求远端给出文件大小，双方都只有一个候选。文件名与大小属于启发式判断，无法保证字节内容相同。勾选 **覆盖已存在版本** 会主动重新取媒体。日常增量同步保持该选项关闭。

本地扫描覆盖 mp4、mov、webm、mkv、png、jpg、jpeg、webp，保留空目录，忽略隐藏项和符号链接。同步按父级 ID 复用同名目录。本地源文件改名会产生新的来源 URL。删除源文件时保留 Eagle 中已经导入的素材。

## 同步到已有 Eagle 文件夹

在 Eagle 左侧复制目标**文件夹链接**，粘贴到同步窗口的「目标 Eagle 文件夹」。插件从链接中提取 ID，通过当前库的 `eagle.folder.getById()` 校验，并在进度面板显示已确认的名称与 ID。直接填写文件夹 ID 的行为相同；留空则读取 `eagle.folder.getSelected()`，需要侧栏恰好选中一个普通文件夹。无效链接、找不到的 ID 或未选文件夹都会中止本次同步。

| 素材存放位置 | 行为 |
| --- | --- |
| 复用已有分类（默认） | 在目标下面按父子 ID 寻找已有的图片、横竖屏视频、BGM 或音效分类；完整路径不存在时，直接放进目标文件夹。 |
| 全部直接放入目标文件夹 | 新素材与已入库素材都使用所选文件夹 ID；不查找或创建分类。 |
| 按类型分目录，补建缺少的分类 | 复用已有层级，只在对应父目录补齐缺失层级。同一父级已有多个同名候选时会提示选择具体链接。 |

也可填写库根目录下的相对路径，如 `单元5/第1集`；这种输入允许创建尚不存在的目标路径。单层英文目录名可写成 `./Shots`。同步会保留素材原有的其他文件夹归属，已有重复目录的清理由用户决定。

## 查看和编辑提示词

- 顶栏显示模型、分辨率、画幅、实际时长、文件大小和版本数。点开徽章条可查看项目、节点、资源、任务等追踪字段。
- 在提示词中悬停图片标签可查看原图预览与尺寸，点击音频标签可试听，再点一次暂停。展开底部参考资产条可查看未被正文引用的图片和音频。
- **复制原始 Prompt** 保留所有 `{{Node …}}` 标记。**复制纯文本** 把已知标记替换为标签名，并移除未匹配的标记。预览中的未匹配标记保留原文，便于定位缺失引用。
- 点击 **编辑** 可改 Prompt 或切换至完整 YAML。新素材可直接粘贴提示词或带 `schema_version: 1` 的文档。点击 **保存** 或按 **Cmd/Ctrl + S** 后，前 500 个 Unicode 字符会写入 Eagle 备注，供原生搜索使用。
- 保存时优先写入 Eagle 素材同目录的 `{原文件主名}.prompt.yaml`。本地来源还会写入源媒体旁边的同名 YAML。每个目标独立使用同目录临时文件和原子重命名。镜像失败会提示已完成的步骤，恢复目录写权限后可重新保存。
- 检查器优先读取库内伴生文件，兼容同名 `.prompt.md`，旧 Markdown 全文作为 Prompt 读取，编辑保存后生成 YAML。外部编辑本地原件后，再运行一次本地同步即可更新库内副本及备注。两个不同扩展名的原文件若共用主名，也会按约定共用源目录的伴生文件。

## 数据契约

`shared/prompt-schema.js` 定义并校验 v1 字段，读写保留多行提示词、引号、Unicode 和未知扩展字段。生成规格、媒体及版本信息中的未知数值使用 `null`。一个最小可粘贴文档如下。

```yaml
schema_version: 1
asset_file: scene.mp4
source: manual
prompt: |-
  镜头从廊下推向院落。
  {{Node i-courtyard}} 中的人物转身。
references:
  images:
    - node_id: i-courtyard
      label: 院落
      url: https://media.example/courtyard.png
      width: 2048
      height: 1152
```

| YAML 区域 | 数据来源与取值约定 |
| --- | --- |
| `prompt`、`negative_prompt` | 读取 `data.params` 的提示词；保留原始占位符和换行。 |
| `generation` | 合并 `params`、`settings`、`advancedSettings` 和 `taskInfo.tracking.commonParams`。时长优先取实际 `durationSec`，回退到设定时长。 |
| `media` | 按产物序号读取 `items[i]` 和 `data.url[i]`（可回退到对应的 `sourceUrl`）。 |
| `references` | 读取 `imageList` 和 `audioList`，按对应 Order 排序，余项保留原顺序。类型列表存在时优先使用；缺少相应类型列表时，画布下载枚举才参考混合列表。 |
| `libtv` | 保存项目、节点、版本、资源、任务、动作及更新时间。`libtv.raw_node` 额外保留完整 CLI 响应，包括相机参数、海报、混合列表及未来字段。 |
| `notes` | 用户笔记，可在完整 YAML 编辑器中修改。 |

CLI 调用为 `libtv node "<名称或 nodeKey>" -p <项目 ID>`，通过异步 `execFile` 独立传参。每个成品在 YAML 内记录 `libtv.output_index`，完整节点 JSON 保留在 `libtv.raw_node`。缺少版本 ID 时使用资源 ID、任务 ID 或来源标识生成回退标签。可识别的临时签名参数变化不会触发重复下载，图片变换等内容参数参与比对。

## 架构与性能

| 模块 | 职责 |
| --- | --- |
| `plugins/eagle-libtv-sync/` | 双 Tab 表单、目录选择、批次进度、配置记忆。 |
| `plugins/eagle-prompt-inspector/` | 单选生命周期、100 项 LRU、引用交互、Prompt/YAML 编辑。 |
| `shared/libtv-client.js`、`downloader.js` | 异步 CLI、队列、重试、按字节汇总进度；HTTP(S) 响应经带背压的 pipeline 写入临时文件。 |
| `shared/sync.js` | 本地目录复用与增量判断。通过导入返回的 ID 再取素材对象。同步状态存放在素材目录的 `libtv-sync-state.json`（本地模式）或导入期间的临时标签（LibTV 模式）。 |
| `shared/canvas-assets.js`、`remote-import.js` | 枚举成品及引用、索引 Eagle 与已有下载目录、按产物去重和修复。 |
| `shared/prompt-schema.js`、`sidecars.js`、`codec.js` | 字段映射、契约校验、异步 I/O、原子写入、后台 Worker 编解码。 |
| `shared/test-mapper.js` | Node 内建测试框架，使用临时目录、模拟 CLI、Eagle API 和 HTTP 响应流。 |

界面使用原生 ES Modules、HTML、CSS 和 Eagle 主题事件。唯一直接 npm 依赖是 `js-yaml`。检查器以素材 ID、伴生文件路径、mtimeMs 和大小定位缓存。命中时复用已解析文档，失效后才重新读取和解析。图片启用懒加载与异步解码，参考资产条展开时才创建缩略图，音频按需播放。

**性能验收口径**：16 ms 是已预热检查器切换素材的目标。冷启动、Eagle 的选择事件和 IPC、存储延迟、首次图片下载及显示器绘制应分别测量。可在右栏检查器的开发者工具中录制 Performance，交替选择已有伴生文件的素材，先预热一轮，再观察切换到下一次绘制的耗时。

**集成验收**：首次拉取一个带引用的视频，再次拉取应增加跳过数且下载速度保持零。勾选覆盖后应保持相同素材 ID。用包含中文、空格和多级目录的本地样本同步两次，再仅修改源 YAML，检查备注、目录与媒体数量。最后在 Inspector 修改 Prompt 并保存，核对源目录的 YAML 副本与 Eagle 搜索结果。

Eagle 官方参考：[文档索引](https://developer.eagle.cool/plugin-api/llms.txt) · [manifest](https://developer.eagle.cool/plugin-api/tutorial/manifest) · [Inspector](https://developer.eagle.cool/plugin-api/get-started/plugin-types/inspector) · [Item](https://developer.eagle.cool/plugin-api/api/item) · [Folder](https://developer.eagle.cool/plugin-api/api/folder)。

[MIT License](LICENSE)
