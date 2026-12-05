# implement.md — 设置分区重构与 S3 双向同步执行清单

> **次序约束**：Step A（sync 后端）可立即开工（src-tauri 空闲）；Step B（设置 UI）涉及 App.tsx，必须等 infinite-canvas 前端代理收工后再实施。
> 每步可编译可测试；回滚点 = git checkout 对应文件。

## Step A 后端：同步引擎（可立即并行）

- [ ] `sync/config.rs`：SyncConfig（endpoint/bucket/prefix/ak/sk/conflictStrategy/autoSyncMinutes）+ `app_settings` 读写 + 缺省未配置态
- [ ] `sync/s3.rs`：SigV4 签名纯函数 + 4 操作（list/get/put/delete），path-style，超时与重试；**测试向量单测**
- [ ] `sync/manifest.rs`：结构体与序列化、本地扫描（notes/*.md 与 resources/*，sha256+mtime；跳过 `.qynote-sync/`、`*.tmp`）、三方 diff、冲突判定（副本/LWW）、墓碑；**五类场景 × 两策略单测**
- [ ] `sync/reconcile.rs`：meta ↔ SQLite 调和（事务批）；**单测**
- [ ] `sync/engine.rs`：编排 + `sync://progress` 事件 + SyncReport；`run_sync` 互斥（进行中拒绝重入）；**假 S3 trait 全流程单测**（首拉/单端变更/冲突/断连不落盘）
- [ ] `commands/sync.rs`：5 个命令 + `lib.rs` 注册；`get_sync_config` 脱敏 sk（返回 bool hasSecret 而非明文回传）
- [ ] `Cargo.toml`：仅允许新增 `hmac`（如 sha2/hex 已有则不重复）
- [ ] 基线保持：`cargo test`（当前 78 绿）全绿 + 新增

验证：`cargo test` && `cargo build`

## Step B 前端：设置重构与同步面板（等画布前端收工）

- [ ] `SettingsDialog.tsx` 重构：左导航（图标+文案，当前高亮）+ 右内容；分区组件拆分（Appearance/Folder/Sync/Ai/Shortcuts），原功能逐一迁入无删减；弹窗加宽
- [ ] `ShortcutsSection`：复用 ShortcutDialog 的快捷键数据渲染；ShortcutDialog 弹窗与 rail 打开入口改造为深链（openSettings + section=shortcuts）；App.tsx 相应传参
- [ ] `SyncSection` + `useSync.ts`：配置表单（sk 只写不读，hasSecret 展示）、测试连接、冲突策略/自动间隔选择、「立即同步」按钮（进行中禁用+阶段文案）、上次同步时间与报告列表（上传/下载/冲突/删除明细）、首次引导文案
- [ ] `sync://progress` 事件订阅（模式参照 useAi 的 `ai://stream`）
- [ ] 极简规范：全部图标钮 title+aria-label

验证：`npx tsc --noEmit` && `npm run build`

## Step C 全量检查

- [ ] `cargo test` + `tsc` + `build` 全绿
- [ ] PRD 验收清单逐条手动验证（含双设备模拟：两本地目录挂同一桶）
- [ ] trellis-check → spec 更新 → 提交

## 手动验收脚本

1. 五分区切换、原功能点验、rail 快捷键深链
2. 配置 OSS 凭据 → 测试连接（故意填错一次看报错）
3. 单设备：改笔记/资源 → 立即同步 → 桶对象与 manifest 核对 → 二次同步零变更
4. 模拟设备 B（另一本地目录 + 同桶）：首拉全量入库核对元数据；B 改 → A 拉到 B 的修改
5. 冲突：同笔记两端各改 → 默认策略出冲突副本；切 LWW 验证覆盖
6. 删除传播与墓碑收敛；断网报错与重试
