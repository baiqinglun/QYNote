# Zotero 连接：右键导入与模板生成笔记

## Goal

在 Zotero 中**右键条目 → 导入到 QYNote**：条目元数据（标题/作者/年份/摘要/标签/DOI）+ PDF 附件发送到 QYNote 本地接收服务；PDF 入资料库、生成文献元数据笔记；用户可选开启「自动执行默认流程管道」，让 AI 按模板从 PDF 生成结构化笔记。

## Background

- 「Zotero 右键导入」必须以 **Zotero 7 插件**（.xpi）实现：插件注册条目右键菜单，把条目元数据与最佳 PDF 附件路径 POST 到 QYNote 本地 HTTP 服务（127.0.0.1，仅本机）。插件代码与打包脚本随本仓库产出，用户在 Zotero「工具→插件」安装一次。
- 「按模板读 PDF 生成笔记」复用 **flow-pipeline** 任务（未实现，实现排其后）的执行器：`ai-template` 步骤（模板内容）+ `pdf-extract`。
- 导入完成 = PDF 入资料库 + 元数据笔记（占位）；随后**默认自动**执行内置「Zotero 文献导入」管道生成 AI 阅读笔记（2026-12-01 用户确认，取代原「半自动默认」）；AI 未配置或执行失败时保留元数据笔记并给出可见提示。手动触发路径（管道对话框选 PDF 执行）保留。

## Decisions（推荐默认，最终总结呈现）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 插件形态 | Zotero 7 bootstrap 插件（manifest.json + bootstrap.js），注册 `zotero-itemmenu` 右键项「导入到 QYNote」；多选条目逐个发送；无 PDF 附件的条目仅发元数据 |
| D2 | 传输 | 插件 POST `http://127.0.0.1:<port>/zotero/import`，JSON：条目字段 + `pdfPath`（本机路径，QYNote 读文件）；默认端口 23160，QYNote 设置可改（插件侧 Zotero 偏好可配，默认一致） |
| D3 | 服务 | `tiny_http` 轻量 HTTP（仅 127.0.0.1 绑定；请求体 ≤2MB；非 /zotero/import 一律 404）；启用开关存 app_settings；应用启动即起（启用时） |
| D4 | 导入产物 | ① PDF 复制入资料库（复用 resources 导入）② 文献元数据笔记（R4 固定结构占位；kind=long）——两者都走既有写路径（含记忆记录/恢复协议）；自动管道完成后元数据笔记**就地更新**为「链接行 + 元数据区 + 分隔线 + AI 阅读笔记」共存结构（2026-12-01 变更） |
| D5 | 自动模式 | 设置开关 `自动执行默认管道` **默认开**（存量配置一次性迁移置开）；默认管道未选时回退内置「Zotero 文献导入」；AI 未配置/管道缺失/已有运行 → 跳过并事件提示；执行失败 → 保留元数据笔记并事件提示。进度走既有 `pipeline://progress` |
| D6 | 元数据笔记标题 | 「文献：<条目标题>」；标签 = Zotero 条目标签原文 + `文献` 固定标签 |

## Requirements

### R1 Zotero 插件（仓库内 `zotero-plugin/`）

- manifest + bootstrap：启动注册右键菜单、关停清理；条目选择读取字段（title/creators/date/abstractNote/tags/DOI）；附件选择（第一个 PDF 附件，`getFilePath()`）；POST 失败给出 Zotero 侧提示（QYNote 未运行/服务未启用）。
- 打包脚本（PowerShell 或 Python zipfile）产出 `qynote-zotero.xpi`；README 安装说明（工具→插件→从文件安装）。
- 仓库不引入 Zotero 运行时依赖（纯 JS bootstrap，目标 Zotero 7）。

### R2 QYNote 本地接收服务

- `local-server` 模块：tiny_http 监听（启用开关 + 端口热生效——保存设置即重启监听）；仅 `/zotero/import` POST；JSON 解析失败/路径不存在/非 PDF → 400 带原因；成功 200 `{ok:true, noteId, resourceId}`。
- 导入处理：资源入库 → 元数据笔记 → （自动模式）管道执行。
- 自动管道未触发（AI 未配置/管道缺失/已有运行）或执行失败：发 `zotero://imported` 事件 `{noteId, status: "skipped"|"aborted"|"failed"|"done", reason?}`，元数据笔记保留；前端对 skipped/failed/aborted 给出可见提示。

### R3 设置（外观…同步…AI 等分区新增「集成」）

- Zotero 区块：启用本地服务（开关+当前端口展示）、自动执行默认管道（开关）、默认管道下拉（来自 usePipeline）。
- 关闭服务开关后端口释放；应用退出自然回收。

### R4 元数据笔记结构（固定模板，内置代码生成，非用户模板）

占位态（导入即生成；无 PDF 时省略 PDF 行）：

```markdown
<链接行（在 Zotero 中打开 / 打开 PDF 原文 / 文献网页，可能缺省）>

# 文献：<标题>

- **作者**：
- **年份**：
- **DOI**：
- **Zotero 导入**：<yyyy-MM-dd HH:mm>
- **PDF**：资料库《<资源名>》

## 摘要

<abstractNote 原文>
```

最终态（自动管道成功后**就地更新**，元数据区 + AI 阅读笔记共存，2026-12-01 确认）：

```markdown
<链接行>

# 文献：<标题>

- **作者**：…
- **年份**：…
- **DOI**：…
- **Zotero 导入**：…
- **PDF**：资料库《…》

## 摘要

<abstractNote 原文>

---

<AI 按「Zotero 文献阅读」模板填充的内容（可含内嵌原图页）>
```

## Out of Scope (v1)

- 双向同步回 Zotero（笔记改动写回条目）、集合/分类映射
- 非 PDF 附件（网页快照/EPUB）、多 PDF 附件全量导入（取第一个）
- Zotero 6 兼容、插件设置页（端口固定默认，QYNote 侧可改）
- 待处理队列 UI（半自动复用管道对话框）

## Acceptance Criteria

- [ ] 插件打包脚本产出可安装 .xpi；Zotero 7 安装后条目右键出现「导入到 QYNote」
- [ ] QYNote 运行且服务启用：右键导入 → 资料库出现 PDF、库里出现文献元数据笔记（字段齐全、标签含「文献」），资源引用正确
- [ ] 无 PDF 附件条目 → 仅生成元数据笔记；插件对「QYNote 未运行」给出可读提示
- [ ] 默认配置（服务启用、自动开）：导入后自动跑内置「Zotero 文献导入」管道，笔记正文更新为 R4 最终态（元数据区 + 分隔线 + AI 阅读笔记），进度事件可见
- [ ] AI 未配置 / 管道缺失 / 执行失败：元数据笔记保留且前端有可见提示（事件 skipped/failed/aborted）
- [ ] 自动模式手动关闭：导入完成即止，AI 笔记可经流程管道手动生成；一次性迁移只把存量 `autoRunPipeline=false` 置开一次，之后用户手动关闭不再被翻转
- [ ] 服务关闭时插件请求失败有提示；设置改端口热生效；仅 127.0.0.1 可达（本机外不可访问）
- [ ] 后端单测：JSON 解析/路径校验/导入处理（临时 PDF fixture → 资源+笔记断言）/400 语义
- [ ] `cargo test` 基线全绿+新增、`tsc`/`build` 全绿
