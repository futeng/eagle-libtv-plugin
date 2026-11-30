# LibTV 素材同步 · Eagle

把 LibTV 画布里的镜头、参考图、音频和文档整理进 Eagle。重复同步只补缺项；选中镜头，就能在右侧查看、编辑提示词，预览参考图或试听音色。

![LibTV 素材同步窗口](docs/images/libtv-sync-home.png)

## 开始使用

1. **登录 LibTV。** 安装 [LibTV CLI](https://www.liblib.tv/plugin)，在终端运行 `libtv login web --open`，再用 `libtv account info` 确认账户。插件沿用本机登录，无需填写密钥。当前无社区水印下载需要会员。
2. **加载插件。** 下载并解压本仓库，在根目录运行 `npm ci --prefix shared`（推荐 Node.js 20+）。在 Eagle 4.0+ 的「插件 → 开发者选项 → 导入本地项目」依次选择 `plugins/eagle-libtv-sync` 和 `plugins/eagle-prompt-inspector`，保留同级的 `shared/`。
3. **开始同步。** 粘贴 LibTV 画布编辑页链接。在 Eagle 侧栏选中项目文件夹后将目标框留空，或右键目标文件夹「复制链接」并粘贴。点「开始同步」。

## 默认项目目录

参考**飓风影视的视频存储目录结构**设计，并增加同级的「文档」。所选 Eagle 文件夹就是项目根目录。每次同步先复用已有目录、补齐缺项，再按类型归档素材。

```text
u5-p52-ep25-weather-like/
├── 图片
│   ├── 包装设计素材
│   └── 图片素材
├── 导出
│   ├── 小样
│   └── 成片
├── 视频
│   ├── Aroll
│   │   ├── 横屏
│   │   └── 竖屏
│   ├── Broll
│   └── 其他素材
├── 音频
│   ├── BGM
│   └── 音效
└── 文档
```

**只同步最近 6 小时**：在「高级选项 → 最近更新（小时）」填 `6`。插件重新查询画布，筛选近期更新的节点及其产物、引用；已有文件会跳过。命中 0 项也会补齐目录。进度面板分别显示命中节点、素材和实际下载数。

[归档规则](docs/folder-template.md) · [MIT 协议](LICENSE)
