# implement.md — PicGo 图床集成执行清单

> **次序约束**：排 `12-01-pdf-figure-screenshot` 实现完成之后（同改 NoteEditor/App/MarkdownPreview/IntegrationSection）。

## Step 1 后端：picgo 模块与命令

- [ ] `src-tauri/src/picgo/mod.rs`：PicgoConfig 读写/默认/校验 + reqwest 客户端（upload_data_uri / test_connection，30s 超时，错误文案归一）
- [ ] `src-tauri/src/commands/picgo.rs`：get/save/upload_picgo_image/test_picgo_connection + lib.rs 注册；upload 校验资源存在且为图片
- [ ] 单测：配置全分支；tiny_http 假服务断言请求体/响应解析（success / success:false / 非 JSON / 超时）/ 非图片拒绝 / 测试连接两态

验证：`cargo test` && `cargo clippy --all-targets -- -D warnings`（仅限新增代码 0 告警）

## Step 2 前端设置：图床区块

- [ ] types.ts（PicgoConfigPublic/Input）+ api.ts 4 方法 + usePicgoConfig（normalize 容错）
- [ ] IntegrationSection 追加「图床（PicGo）」：地址输入、粘贴行为下拉、测试连接（就地反馈）、随既有保存流落库

验证：`npx tsc --noEmit` && `npm run build`

## Step 3 粘贴管线

- [ ] NoteEditor onPaste：识别剪贴板图片 → 统一先入库 → 按模式决定保留 resource:// 或上传后替换云端 URL → 失败回退提示
- [ ] 粘贴命名 `粘贴-<yyyyMMdd-HHmmss>.<ext>`；文本粘贴行为不变

验证：`npx tsc --noEmit` && `npm run build`

## Step 4 批量上传按钮

- [ ] 替换纯函数抽到 lib（保留 alt/`|尺寸`、首次出现、多引用）
- [ ] 编辑器顶部「图片上传图床」按钮：扫描→逐张上传→精确替换→汇总提示（成功 n/失败清单）；运行中禁用
- [ ] 非图片资源计入失败清单（不上传）

验证：`npx tsc --noEmit` && `npm run build`

## Step 5 预览悬浮单张上传

- [ ] ResourceMarkdownImage hover「上传」角标：单张上传→仅替换该处→成功/失败提示

验证：`npx tsc --noEmit` && `npm run build`

## Step 6 全量检查

- [ ] `cargo test` + `npx tsc --noEmit` + `npm run build` 全绿
- [ ] PRD AC 逐条人工验证（本机 PicGo 运行）
- [ ] trellis-check → 提交

## 人工验收脚本

1. PicGo 开启 Server：编辑器「图片上传图床」→ 全部图片替换为云端 URL；资料库资源仍在；预览可见图
2. 断开 PicGo 再批量上传 → 失败清单提示，原引用保留
3. 预览悬浮单张上传 → 仅该张替换
4. 默认粘贴截图 → 资源库 + resource:// 引用；设置切「直接上传」→ 粘贴后自动变云端 URL；关闭 PicGo 再粘贴 → 回退资源库 + 右下角提示
5. 设置「测试连接」：在线 → 可达（显示 PicGo message）；离线 → 不可达提示
