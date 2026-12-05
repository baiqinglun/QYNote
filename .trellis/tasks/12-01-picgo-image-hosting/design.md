# design.md — PicGo 图床集成

## 1. 架构总览

```
设置→集成「图床」区块 ──get/save/test──▶ commands/picgo.rs ──▶ picgo::config（app_settings JSON）
                                                            └─▶ picgo::client（reqwest → PicGo /upload）
NoteEditor onPaste ──image──┬─ library 模式 ─▶ api.addResource ─▶ 插入 resource:// 语法
                            └─ upload 模式 ──▶ api.uploadPicgoImage ─成功▶ 插入云端 URL
                                              └─失败/未配置▶ 回退 library + 提示
编辑器「图片上传图床」按钮 ─扫描 resourceImage 引用─▶ 逐张 uploadPicgoImage ─▶ 精确替换 src ─▶ 汇总提示
MarkdownPreview 悬浮「上传」 ─单张 uploadPicgoImage ─▶ 仅替换该处
```

## 2. 模块划分

| 位置 | 内容 |
|---|---|
| `src-tauri/src/picgo/mod.rs` | config（`PicgoConfig`：server_url/paste_image_mode，默认 `http://127.0.0.1:36677` / `library`；校验 URL 形态）+ client（`upload_data_uri(server_url, data_uri, timeout) -> Result<String, PicgoError>`；`test_connection`） |
| `src-tauri/src/commands/picgo.rs` | `get_picgo_config` / `save_picgo_config`（校验+落库）/ `upload_picgo_image(resource_id)`（读资源→data URI→上传→`{url}`）/ `test_picgo_connection`；lib.rs 注册 |
| `src/lib/types.ts` + `api.ts` | `PicgoConfigPublic/Input`（camelCase）+ 4 个方法 |
| `src/hooks/usePicgoConfig.ts` | 查询/保存/normalize 容错（照 useZoteroConfig 模式） |
| `src/components/settings/IntegrationSection.tsx` | 「图床（PicGo）」区块：地址输入、粘贴行为下拉、测试连接、保存走既有保存流 |
| `src/components/NoteEditor.tsx` | onPaste 图片管线（模式分流 + 回退）；编辑器顶部「图片上传图床」按钮（批量上传状态机） |
| `src/components/MarkdownPreview.tsx` | ResourceMarkdownImage 悬浮「上传」按钮（hover 半透明角标，上传中/失败态） |
| `src/lib/markdown.ts` | 如需导出「收集 resourceImage 引用（含原文位置或精确 src 串）」的辅助函数 |

## 3. 关键设计

### 3.1 PicGo 客户端（后端）
- 请求：`POST {server_url}/upload`，JSON `{ "list": ["data:image/png;base64,…" ] }`，`Content-Type: application/json`，30s 超时。
- 响应：`{"success":true,"result":["https://…"]}` → 取 result[0]（空数组视为失败）；`success:false` → 透传 `message`；非 JSON/连接失败/超时 → 归一错误文案（含「请确认 PicGo 已运行并开启 Server」）。
- data URI 的 ext→mime 映射：png/jpg→jpeg/gif/webp/svg；未知扩展按 image/png 兜底由 PicGo 侧识别。
- 测试连接：POST 空 `list`（PicGo 返回 success:false + message，能解析响应即视为「可达」），返回可达/不可达 + message。

### 3.2 上传与替换（前端）
- 资源校验前置：仅 `ResourceCategory.image`（或 mime image/*）可上传，其余按钮禁用/跳过并计入失败清单。
- 精确替换：对该引用取其完整原文串 `![alt](resource://<id>)`（含可能的 `|尺寸` 后缀语法——markdown.ts 已支持 `![alt|400](src)`，替换时保留 alt/尺寸部分只换 src），在正文中做**首次出现**替换；同图多引用各替换一次（逐张循环时按引用而非按资源遍历）。
- 批量流程状态机：`idle → uploading(第 i/n 张) → done(汇总)`；中途失败不中断后续；全程在内存中改内容字符串，结束一次性走既有 onChange/保存路径（避免逐张触发多版本保存）。

### 3.3 粘贴管线
- `onPaste`：`clipboardData.items` 中找 `type.startsWith("image/")` 的文件 → `getAsFile()` → FileReader base64；`preventDefault` 仅在识别到图片时。
- library 分支：`addResource({ name: 粘贴-<时间戳>.<ext>, dataBase64, category: image })` → 插入 `![资源名](resource://<id>)`。
- upload 分支：`uploadPicgoImage` 需要已入库资源——**统一先入库再上传**（保证本地资源库始终有底档，与 D3「本地保留」一致），上传成功后再把刚插入的 resource:// 引用替换为云端 URL；上传失败保留 resource:// 引用 + 右下角提示。这样粘贴逻辑与批量上传共享同一替换函数。
- 光标插入复用 NoteEditor 既有的 textarea selectionStart 插入路径。

### 3.4 配置与容错
- `picgo_config` 单键 JSON（camelCase）存 `app_settings`；读取失败回退默认；前端 normalize 对漂移字段容错。
- `pasteImageMode` 前端消费：编辑器挂载时已随配置查询缓存可用（`usePicgoConfig(true)` 常开或 App 级拉取一次）。

## 4. 次序与回滚

- **实现排 pdf-figure-screenshot 实现完成之后**（同文件冲突面：NoteEditor/App/MarkdownPreview/IntegrationSection）。
- 回滚：移除按钮/粘贴分支/设置区块即可；picgo 模块删除无残留（app_settings 孤儿键无碍）。

## 5. 测试策略

- 后端单测：配置默认/校验/roundtrip；上传全分支（tiny_http 假服务：success/失败 message/非 JSON/超时/非图片资源拒绝）；测试连接两态。
- 前端：tsc + build 全绿；替换函数（保留 alt/尺寸、首次出现、多引用）抽纯函数置于 `lib/` 便于后续补测。
- 人工验收：PRD AC 逐条（需本机 PicGo 运行）。
