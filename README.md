<p align="center">
  <img src="src-tauri/icons/128x128.png" width="96" alt="QYNote 图标">
</p>

<h1 align="center">QYNote</h1>

<p align="center">用卡片记录想法，用标签连接知识</p>

QYNote 是一个本地优先的卡片笔记工作区。把阅读、研究和日常工作中的想法拆成一张张卡片，写下自己的理解，再用标签和笔记链接把相关内容连接起来。记录时不必纠结应该放在哪个文件夹：之后可以通过标签、搜索和关联找到它。

![QYNote 功能概览：笔记、表格、画布、资料、AI 和同步](docs/images/overview.svg)

> 上图为功能示意图，不是软件界面截图。项目仍在持续开发中，各平台的支持程度可能有所不同。

## 从一张卡片开始

1. **记录一个想法**：为卡片起一个容易理解的标题，用自己的语言写下结论、问题或灵感。
2. **添加标签**：给卡片添加如 `#阅读`、`#研究方法` 或 `#灵感` 的标签。一张卡片可以属于多个主题，不必被固定在单一目录中。
3. **建立联系**：将相关笔记链接起来，也可以把 PDF 等资料与笔记关联，保留想法的来源。
4. **检索与回顾**：通过搜索、标签和关联笔记重新发现内容，在持续整理中逐步形成自己的知识网络。

例如，读到一篇论文时，可以分别记录“作者提出了什么方法”“这个方法适用什么问题”和“我的疑问”，再为它们添加共同的主题标签。下次围绕同一主题思考时，这些卡片就能一起被找到。

仓库中的[演示素材](docs/demo/README.md)包含几张示例卡片，以及流程图、手绘和表格示例，内容均为虚构数据。

## 功能介绍

- **笔记编辑**：使用 Markdown 编写卡片和长笔记，支持标签、属性、公式、代码和链接。
- **版本修改说明**：为笔记创建新版本时记录修改摘要，在笔记信息面板中查看和编辑已有版本的说明。普通保存不会自动新增版本记录。
- **表格**：在笔记中管理表格、编辑行和列，按现有列创建并保存筛选器，也可以将表格存为模板。
- **资料库**：集中管理资料和 PDF，查看资料的引用情况，筛选和清理未引用的资源。
- **画布与可视化**：通过画布、手绘和流程图组织想法与内容。
- **AI 助手**：配置 OpenAI 兼容接口，在对话中使用提示词模板和参数；支持按需开启知识库记忆。
- **同步与集成**：提供 S3 兼容对象存储同步，以及 Zotero、PicGo 和本地只读 MCP 服务等集成入口。

### Excel 导入

表格支持导入 `.xlsx` 文件。导入时读取**第一个工作表**，将首行作为列名，其余内容按文本导入；原有格式和公式不会保留。确认导入后，当前表格的列和行会被替换，请提前确认内容。

## 开始使用

1. 安装并打开 QYNote，在工作区创建一张卡片笔记。
2. 写下想法并添加标签，之后用搜索或标签找回它。
3. 按需要创建表格、流程图或手绘，并在设置中配置同步、AI 或其他集成。

Windows 安装包和 Android APK 通过下方的构建命令生成。Android 构建示例面向 **arm64-v8a** 设备；安装前请确认 APK 使用的签名与已安装版本一致，以便覆盖更新。

## 开发环境

项目使用 React、TypeScript、Vite、Tauri 2、Rust 和 SQLite。

准备好 Node.js / npm、Rust 工具链，以及对应平台的 Tauri 2 构建依赖后，在项目根目录执行：

```bash
npm install
npm run tauri -- dev
```

仅运行前端开发服务器可使用 `npm run dev`；涉及本地文件、数据库和系统集成的功能需要在 Tauri 应用中运行。

### 检查与测试

```bash
npm run build
npm run test:frontend
cargo test --manifest-path src-tauri/Cargo.toml
```

### 构建 Windows 安装包

在已配置 Windows 构建环境的机器上执行：

```bash
npm run tauri -- build --features custom-protocol --bundles nsis
```

NSIS 安装程序默认输出到 `src-tauri/target/release/bundle/nsis/`。正式构建需要启用 `custom-protocol`，使前端资源嵌入应用；仅运行前端构建不会生成安装程序。

### 构建 Android arm64-v8a APK

先安装并配置 Android SDK、NDK、JDK 和 Rust 的 Android 目标，再运行：

```bash
npm run tauri -- android build --apk --target aarch64 --ci --features custom-protocol
```

APK 默认输出到 `src-tauri/gen/android/app/build/outputs/apk/` 下。发布 APK 还需要使用自己的签名密钥完成签名；调试签名仅适合测试。

## 项目结构

```text
QYNote/
├── src/                 React 界面、组件和前端逻辑
├── src-tauri/           Tauri 配置、Rust 后端和平台资源
├── scripts/             辅助脚本和前端测试入口
├── docs/                项目文档与图片
└── zotero-plugin/       Zotero 集成插件
```

Zotero 插件的使用说明请参阅 [插件文档](zotero-plugin/README.md)。
