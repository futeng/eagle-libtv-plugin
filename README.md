# eagle-libtv-plugin

> 高性能的 Eagle 4.0+ 插件套件：将 **LibTV** 画布节点、视频与全量元数据高速同步至 Eagle，并在右侧检查器中交互式透视 `{{Node}}` 提示词、参考图与音色。

![Eagle](https://img.shields.io/badge/Eagle-4.0%2B-blue)
![License](https://img.shields.io/badge/License-MIT-green)
![Node.js](https://img.shields.io/badge/Node.js-18%2B-brightgreen)

## 为什么做这个插件？

在使用 LibTV 批量生成 AI 短剧/视频素材时，原生工作流存在两个痛点：
1. **资产管理割裂**：视频下载到本地后，提示词、生成参数、参考图和音色信息全部丢失，回溯和复现极难。
2. **选片与剪辑低效**：在 Finder / 资源管理器里肉眼翻找几十个视频效率极低，而 Eagle 的悬停预览 + 拖入剪映体验极佳，但缺少与 LibTV 的直接打通。

**`eagle-libtv-plugin`** 将 Eagle 变成你的 LibTV 本地视觉中枢：**一键拉取入库 → 右侧透视提示词与参考资产 → 悬停选片直接拖进剪映**。

---

## 核心特性

### 1. 高速同步插件（`eagle-aigc-sync`）
- **LibTV 节点批量拉取**：通过本地 `libtv` CLI 异步并发获取节点全量属性（支持按节点名或 `nodeKey` 批量输入）。
- **流式下载 + 并发池**：基于 Node.js `stream.pipeline` 流式落盘，30MB+ 视频零内存溢出，默认 4 并发队列 + 失败自动重试。
- **版本级秒级去重**：通过 `libtv:key` 与 `libtv:ver` 标签自动识别已入库版本，跳过重复下载。
- **本地多级目录镜像**：支持递归扫描本地 N 级媒体文件夹，在 Eagle 左侧自动复刻完全一致的目录树。

### 2. 提示词透视检查器（`eagle-prompt-inspector`）
- **原生右侧栏集成**：选中任意视频或图片，毫秒级加载同目录伴生文件 `同名.prompt.yaml`（内置 LRU 内存缓存，切图零卡顿）。
- **`{{Node ...}}` 智能解析**：
  - 将提示词中的 `{{Node i-xxx}}` 自动渲染为参考图胶囊，**鼠标悬停即时预览高清参考图**。
  - 将 `{{Node a-xxx}}` 自动渲染为音色胶囊，**点击直接在面板内试听参考音频**。
- **一键复制**：支持「复制原始 Prompt（保留 `{{Node}}` 标记）」与「复制纯文本 Prompt」。
- **双向编辑与全局检索**：支持在 Eagle 右侧直接新建/修改提示词（`Cmd/Ctrl + S` 原子写入 `.prompt.yaml`），并自动同步摘要至 Eagle 原生备注（`annotation`），实现在 Eagle 顶部搜索框直接搜提示词。

---

## 界面预览

> *(建议在此处放入 2 张演示截图或 GIF，存放在 `docs/images/` 目录)*
> - `docs/images/sync-demo.png`：LibTV 批量并发拉取进度面板
> - `docs/images/inspector-demo.png`：Eagle 右侧栏 `{{Node}}` 提示词透视与参考图悬停预览

---

## 目录结构

```text
eagle-libtv-plugin/
├── LICENSE                           # MIT 协议
├── README.md
├── shared/                           # 共享核心模块
│   ├── package.json                  # 仅依赖轻量级 js-yaml
│   ├── prompt-schema.js              # .prompt.yaml 读写、校验与 LibTV JSON 映射
│   ├── libtv-client.js               # 异步封装 libtv CLI 调用
│   └── downloader.js                 # 流式下载与并发控制池
└── plugins/
    ├── eagle-aigc-sync/              # 插件 1：Window Plugin（LibTV 拉取 + 本地目录同步）
    └── eagle-prompt-inspector/       # 插件 2：Inspector Plugin（右侧栏提示词透视与编辑）
