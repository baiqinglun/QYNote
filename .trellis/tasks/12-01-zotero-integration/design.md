# design.md — Zotero 连接

## 1. 架构总览

```
Zotero 7                          QYNote (src-tauri)
┌────────────────┐  POST /zotero/import  ┌──────────────────────┐
│ zotero-plugin/ │ ──(127.0.0.1:23160)──▶│ local-server (tiny_http) │
│ 右键菜单+收集    │   {item, pdfPath}     │  └▶ zotero::import    │
└────────────────┘                       │     ├▶ resources 导入  │
                                         │     ├▶ 元数据笔记       │
                                         │     └▶ (自动)pipeline  │──▶ pipeline://progress
                                         └──────────────────────┘
```

## 2. 模块划分

| 位置 | 职责 |
|---|---|
| `zotero-plugin/`（仓库新目录） | manifest.json、bootstrap.js、build.ps1、README 安装说明 |
| `src-tauri/src/localserver/mod.rs` | tiny_http 监听生命周期（启动/停止/端口热切换）、路由（仅 /zotero/import） |
| `src-tauri/src/zotero/mod.rs` + `import.rs` | ZoteroImportPayload 解析校验、导入处理（资源/元数据笔记/自动管道触发） |
| `src-tauri/src/zotero/config.rs` | app_settings 键 `zotero_config`（enabled/port/autoRunPipeline/defaultPipelineId） |
| `src-tauri/src/commands/zotero.rs` | `get_zotero_config` / `save_zotero_config`（保存即热重启监听） |
| `src/components/settings/IntegrationSection.tsx` | 设置·集成分区（Zotero 区块） |
| `src/components/SettingsDialog.tsx` | 分区表加「集成」项 |
| `src/hooks/useZoteroConfig.ts` | 配置读写 |

## 3. 关键设计

### 3.1 插件（Zotero 7 bootstrap）

- manifest：`{ id: "qynote-integration@qynote", type: "plugin", ... minimal }`。
- bootstrap `startup`：取主窗口 doc → 建 menuitem（label「导入到 QYNote」）插入 `#zotero-itemmenu`；点击回调：
  - `Zotero.getActiveZoteroPane().getSelection()` 逐条目收集：
    - 字段：`item.getField('title'|'date'|'abstractNote'|'DOI')`、`item.getCreators()`、`item.getTags()`
    - 附件：`item.getAttachments()` 找第一个 `attachment.isFileAttachment() && path.endsWith('.pdf')` → `await attachment.getFilePath()`
  - `fetch("http://127.0.0.1:"+port+"/zotero/import", {POST, JSON})`；非 2xx/网络错误 → `Zotero.toast` 或 window.alert 提示
- `shutdown`：移除菜单节点。端口读 Zotero prefs（扩展名分支缺省 23160，v1 不做偏好页）。
- build.ps1：`Compress-Archive` 打包为 .xpi（或 python zipfile 脚本，取本仓库工具链更顺者）。

### 3.2 接收服务

- `tiny_http`（新依赖，轻量无 tokio 耦合）；`Server::http("127.0.0.1:<port>")` + 工作线程循环；**绑定失败（端口占用）→ log::warn + 设置面板展示错误**，不影响应用其余功能。
- 请求处理在锁外（文件 IO），入库/建笔记短暂持 `LibraryState` 锁；自动管道触发复用 flow-pipeline 的内部启动函数（`pipeline::executor::run_pipeline(...)` 后台 spawn）。
- 安全：仅 127.0.0.1 绑定（外网不可达）；body ≤2MB；pdfPath 必须存在且 `.pdf` 后缀；其余路径 404。

### 3.3 导入处理（zotero::import）

1. 校验 payload（title 非空；pdfPath 可选但存在则校验）
2. PDF → `resources::service` 导入（name = `<条目标题>.pdf`，category="literature"？——resources 现有分类体系取"文档"类或新增分类，实施时按现有枚举最小改）
3. 元数据笔记 → `notes::service::create_note`（kind=long，PRD R4 占位结构，标签 = Zotero tags + 「文献」）
4. 自动模式（enabled && autoRun，默认开；管道 = `default_pipeline_id`，未选时按名称回退内置「Zotero 文献导入」；AI 配置有效）：组装 FileJob（该 PDF）+ 管道定义 + `JobSeedContext.metadata_note_md`（R4 占位正文）→ 后台 `run_pipeline`；任一前置缺失 → 发 `{status:"skipped", reason}` 事件仅 log，导入本身已成功
5. `CreateNoteStep` 组合规则（2026-12-01 变更）：`job.metadata_note_md` 存在时最终正文 = `链接行 + metadata_note_md + "\n\n---\n\n" + AI 填充内容`，经 `update_note_in_place` 就地写回目标笔记；字段缺省（手动管道运行）保持原行为
6. 响应 `{ok, noteId, resourceId}`

### 3.4 设置集成

- 分区表追加「集成」（PlugIcon 图标）；区块内：启用开关、端口输入（保存时校验 1024–65535）、自动执行开关（**默认开**，文案说明导入后自动生成 AI 阅读笔记需已配置 AI）、默认管道下拉（缺省显示「内置：Zotero 文献导入」语义，数据来自 usePipelines）。
- 一次性迁移（`storage/library.rs` 初始化处，紧邻 `ensure_literature_pipeline`）：marker `zotero_auto_pipeline_default_on` 缺失时，若存量配置 `autoRunPipeline=false` 则置开保存；写 marker（此后用户手动关闭不再翻转）。
- 保存 → `save_zotero_config` → 后端热重启监听 → 返回生效状态。

## 4. 次序与回滚

- **实现排 flow-pipeline 之后**（依赖其执行器与 usePipeline）；插件目录与 tiny_http 依赖在其时点引入。
- 回滚：服务模块删除 + app_settings 孤儿键无碍；插件不装即不存在。
- 风险：Zotero 7 插件 API 细节（菜单 id、getFilePath 异步性）以官方样例为准，插件代码保守写法 + 手动验收兜底；仓库无法自动化测试 Zotero 侧——验收清单显式包含人工安装验证。

## 5. 测试策略

- 后端：payload 校验全分支单测；导入处理（tempdir 假 PDF → 资源+笔记断言；坏路径 400）；config 热重启（启停端口变化）；config 默认 autoRun=true 与一次性迁移（迁移后手动关闭不再翻转）；executor `metadata_note_md` 组合路径（假 LLM registry：最终正文含元数据区+分隔线+AI 内容，无 seed 时保持原行为）
- 插件：无自动化——README + 验收脚本人工验证（安装、右键、无 PDF 条目、QYNote 停机提示）
- 前端 tsc + build；设置区块手动验收
