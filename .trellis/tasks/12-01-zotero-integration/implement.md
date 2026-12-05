# implement.md — Zotero 连接执行清单

> **次序约束**：排 flow-pipeline 收工之后（依赖执行器/usePipeline）；zotero-plugin/ 目录与前端区块可稍早并行（不碰冲突文件时）。

## Step 1 后端：接收服务与导入域

- [ ] `Cargo.toml`：新增 `tiny_http`
- [ ] `zotero/config.rs`：app_settings 读写 + 校验（端口范围）+ 缺省（启用=false/端口 23160/自动=关）
- [ ] `localserver/mod.rs`：tiny_http 生命周期（start/stop/热重启）+ 路由守卫 + body 限制；绑定失败降级 warn
- [ ] `zotero/import.rs`：payload 解析校验（全分支单测）+ 导入处理（tempdir 假 PDF fixture：资源入库+元数据笔记断言）
- [ ] `commands/zotero.rs`：get/save（保存热重启）+ lib.rs 注册

验证：`cargo test` && `cargo build`

## Step 2 插件与打包

- [ ] `zotero-plugin/`：manifest.json + bootstrap.js（右键注册/字段收集/附件选择/POST/错误提示/清理）+ build.ps1（产出 .xpi）+ README（安装与故障排查）
- [ ] 打包脚本本地跑一次产出 .xpi 供人工安装

## Step 3 前端：设置·集成分区

- [ ] `settings/IntegrationSection.tsx`（启用/端口/自动开关/默认管道下拉）+ SettingsDialog 分区表 + Icons 补插头图标（或复用 LinkIcon）
- [ ] `hooks/useZoteroConfig.ts` + index 导出
- [ ] 极简规范（图标钮 title+aria-label）

验证：`npx tsc --noEmit` && `npm run build`

## Step 4 全量检查

- [ ] `cargo test` + `tsc` + `build` 全绿
- [ ] PRD 验收清单逐条手动验证（真实 Zotero 安装插件走端到端）
- [ ] trellis-check → 提交

## 手动验收脚本

1. Zotero 7 安装 .xpi → 右键单条目「导入到 QYNote」→ 资料库 PDF + 文献元数据笔记核对
2. 多选 2 条目逐个导入；无 PDF 条目仅元数据笔记；QYNote 退出后右键 → Zotero 侧提示
3. 半自动：手动在管道对话框选该 PDF 跑 ai-template 管道 → 笔记生成
4. 自动模式开 + 默认管道 → 右键导入后自动出笔记（progress 事件可见）
5. 设置改端口 → 热生效（旧端口拒连、新端口通）；关闭服务 → 插件提示
