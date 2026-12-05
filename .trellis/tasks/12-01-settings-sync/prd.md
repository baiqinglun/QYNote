# 设置分区重构与 S3 双向同步

## Goal

1. 设置界面重构为**左侧导航 + 右侧内容区**：外观 / 文件夹 / 同步 / AI / 快捷键 分区显示。
2. 新增**阿里云 S3 兼容对象存储的双向同步**：笔记与资料在多台设备间互相同步，含文件级变更检测、冲突解决与 SQLite 元数据调和。

## Background（勘察结论）

- 笔记文件**不自包含**：`<uuid>.md` 只有正文；title/kind/status/tags 只在 SQLite（`notes`/`note_tags` 表）；`.info.md` 是版本历史文件而非元数据 sidecar（src-tauri/src/storage/files.rs:27）。
- 由此，双向同步必须引入**远端元数据清单**作为载体，否则设备 B 拉取的笔记无法正确入库。
- `note_links` 可从正文重新解析（links.rs），`note_revisions` 为纯本地数据。
- 现有 SettingsDialog 为单页滚动长表单（主题/文件夹/AI/记忆/标签配色混排）；ShortcutDialog 独立弹窗。
- `app_settings` 键值表已用于 AI 配置与记忆开关，同步配置沿用。

## Decisions（推荐默认，最终总结呈现）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 设置分区 | 左导航（外观/文件夹/同步/AI/快捷键）+ 右内容；外观=主题+标签配色+网格密度；文件夹=库位置；AI=连接配置+记忆开关；快捷键=折叠 ShortcutDialog 内容（rail 快捷键按钮改为打开设置并定位该分区） |
| D2 | 同步对象 | `notes/*.md` + `resources/*` 文件级同步；**`qynote.db` 不参与同步**（各端从文件+清单调和重建元数据）；版本历史（note_revisions）仅本地不迁移 |
| D3 | 元数据载体 | 远端与本地各持一份 `manifest.json`（存桶内 `<prefix>.qynote-sync/`）：文件清单 `{path, sha256, mtimeMs, meta, tombstone}`，meta 携带笔记 title/kind/status/tags/links 与资源 category/description |
| D4 | 冲突策略 | 默认**保留冲突副本**（败者落为 `<uuid>.conflict-<ts>.md`，调和时作为新笔记入库，不丢内容）；设置可切换**最新覆盖**（LWW，直接以较新方覆盖） |
| D5 | 触发 | 手动「立即同步」+ 定时自动（设置项，默认 10 分钟，可关）；应用启动不自动跑（等首个定时周期），避免与恢复流程叠加 |
| D6 | S3 接入 | S3 兼容协议，默认面向阿里云 OSS（endpoint 如 `https://oss-cn-hangzhou.aliyuncs.com`，bucket 可选 path-style/virtual-host）；配置项 endpoint/bucket/prefix/AK/SK，凭据存 `app_settings`（库本就本地私有） |
| D7 | 实现 | Rust 最小 SigV4 客户端（reqwest 手写签名，仅 ListObjectsV2/GetObject/PutObject/DeleteObject），**不引入 aws-sdk 重依赖** |

## Requirements

### R1 设置界面重构

- 弹窗改为左导航列表 + 右内容区；导航项带图标；当前分区高亮；窗口尺寸适度加宽。
- 原 SettingsDialog 全部既有功能保留并归入对应分区，无功能删减。
- NavigationRail「快捷键」按钮改为打开设置弹窗并直接定位快捷键分区（ShortcutDialog 退役或保留组件复用其内容）。
- 遵循 ui-minimalism 产出规范（图标按钮 title+aria-label、极简密度）。

### R2 同步配置（设置·同步分区）

- 表单：endpoint / bucket / prefix（默认空）/ AccessKeyId / AccessKeySecret / 冲突策略（保留副本｜最新覆盖）/ 自动同步间隔（分钟，0=关）。
- 「测试连接」：ListObjectsV2 校验凭据与桶可达，返回成功/失败信息。
- 首次连接引导文案：说明双向同步语义与冲突策略含义。

### R3 同步引擎

- 变更检测：本地扫描（notes/resources 文件 sha256+mtime）对比本地 manifest → 得出本地新增/修改/删除；拉取远端 manifest 对比上次同步基线 → 得出远端变更。
- 上传本地变更（含元数据入清单）、下载远端变更；同路径双方都改 → 按 D4 冲突策略处理；双方都删 → 保持删除（墓碑）。
- 下载应用后**元数据调和**：manifest.meta 与 SQLite 对账（新建缺失笔记、更新标题/标签/状态、清理已删笔记行、解析链接入 note_links）；资源表同理。
- 同步完成产出报告：上传/下载/冲突/删除计数与明细列表。
- 同步在后台异步执行，不阻塞 UI；与本地写路径的并发安全（调和批处理短暂持 `LibraryState` 锁）。

### R4 状态与反馈

- 同步分区显示：上次同步时间、本次报告；进行中进度文案（阶段：对比/上传/下载/调和）。
- 同步失败（网络/凭据）在面板给出错误，不弹全局打断。

## Out of Scope (v1)

- 实时文件监听触发同步；移动端；多端同时在线冲突实时提示
- 版本历史（note_revisions）跨端迁移
- 除阿里云 OSS 外的其他厂商预设（协议 S3 兼容即可手填 endpoint）
- 加密备份、增量打包（tar/zip 快照）

## Acceptance Criteria

- [ ] 设置弹窗左导航+右内容五分区可用，原功能全部可达（主题/配色/密度/文件夹/AI/记忆/快捷键逐一点验）
- [ ] rail「快捷键」按钮直达设置·快捷键分区
- [ ] 填入阿里云 OSS 凭据后「测试连接」通过；错误凭据给出可读错误
- [ ] 单设备：新建/修改/删除笔记与资源 → 立即同步 → 桶内出现对应对象与更新后的 manifest；再同步一次无变更报告
- [ ] 双设备模拟（本地目录 B 挂同一桶）：B 首次同步拉全量并正确入库（标题/标签/状态/链接齐全）；B 修改笔记 → 同步 → 设备 A 再同步获得 B 的修改与元数据
- [ ] 同一路径两端都改 → 默认策略生成冲突副本笔记（两端最终都保留两个版本）；切换 LWW 后以较新方覆盖
- [ ] 一端删除 → 另一端同步后对应笔记/资源被删、SQLite 行清理；对方期间又改过 → 走冲突策略而非误删
- [ ] 断网时同步失败有错误提示，本地数据不受影响；重试可恢复
- [ ] 新增 Rust 单测：manifest diff、冲突判定（副本/LWW）、SigV4 规范请求（对照已知测试向量）、调和 upsert 逻辑
- [ ] `cargo test`、`npx tsc --noEmit`、`npm run build` 全绿
