# Design：drawio 卡片预览与元数据

前置实机验证：embed export 可用（`{action:"export",format:"png"}`（JSON 字符串）→ `{event:"export",format,data:dataURL}`）。状态模型照 sketches：`"draft" | "archived"`（NoteStatus）。

## 1. 后端（drawio 域扩展）

### 伴随文件
- 路径：`<drawio_dir>/<stem>.drawio.meta.json`（stem = sanitize 后主名）。JSON：`{ "tags": string[], "status": "draft"|"archived", "thumb": string }`（thumb = dataURL，字段可缺省）。
- 读写 helper：`read_meta(dir, stem) -> Option<DrawioMetaFile>`（解析失败视为无）；`write_meta(dir, stem, meta)`（tmp+rename 原子写）；`merge_meta(existing: Option, patch)` —— patch 中 `None` 字段沿用既有值、`Some([])` 允许清空 tags。

### 命令面变化
- `list_drawios` → `DrawioMeta` 扩展：`{ fileName, sizeBytes, updatedAt, tags: Vec<String>, status: String, thumb: Option<String> }`（camelCase；无伴随文件 → tags=[]、status="draft"、thumb=None；thumb >64KB 时返回 `thumb: None` 防列表爆炸——单卡超限属异常图，打开即重新生成）。
- 新命令 `drawio_meta_save({ input: { fileName, tags: Option<Vec<String>>, status: Option<String>, thumb: Option<String> } }) -> { fileName }`：合并语义 + 原子写；主文件不存在时仍可写 meta？**否**——校验主文件存在，不存在 InvalidInput。
- `rename_drawio`：伴随文件跟随改名（旧 sidecar 迁移；无则跳过）。
- `delete_drawio`：伴随文件尽力删除（失败仅 log，不改变主文件删除结果）。
- lib.rs 注册 `drawio_meta_save`。
- 兼容：既有五命令入参不变；`drawio_get` 不变。

## 2. 前端

### 类型与 API（types.ts / api.ts / useDrawios.ts）
- `DrawioListItem` 加 `tags: string[]; status: NoteStatus; thumb?: string`；新 `DrawioMetaSaveInput` + `api.drawiosMetaSave(input)`；`useSaveDrawioMeta` mutation（invalidate `["drawios"]`）。

### 缩略图链路（DrawioEditor.tsx + drawioEmbed.ts）
- drawioEmbed：加 `buildDrawioExportAction(format: "png")` 与 parse 侧 `"export"` 事件（`{event:"export", format, data}`）。
- 保存链：xml 防抖 persist 成功后 → 发 export 请求 → 收 export 事件 → 调 `drawiosMetaSave({fileName, thumb})`（只传 thumb，tags/status 不传=沿用）。export 请求带 1.5s 超时保护（超时放弃本轮，不影响 xml 已落盘）。
- 卸载/退出 flush：只保证 xml 落盘；thumb 尽力（在途 export 响应到达且组件已卸载则丢弃，避免状态错乱——用请求 id/代数守卫）。

### 卡片 UI（DrawioGridCard.tsx，对齐 SketchGridCard）
- 布局照 SketchGridCard：预览区（thumb 有则 `<img>`、无则占位图标）+ 名称行 + 标签胶囊行 + 状态徽标。
- 编辑：照 SketchGridCard 的 `onUpdateMeta({tags, status})` 形态接 `DrawioGridCard`（标签输入控件与状态菜单照抄 sketches 卡片的既有组件/交互）。
- 右键菜单：打开/重命名/删除 保留。

## 3. 测试

- Rust：meta 合并（缺省沿用/显式清空 tags/status 设置/thumb 写读）、rename/delete 级联、list 兜底（无伴随文件）、thumb 超限置 None、损坏 meta.json 容错。
- 前端：drawioEmbed export 动作构造与 export 事件解析断言（字符串形态）。
- 全量四连（cargo --skip 既有三项）。

## 4. 红线

- sketches/手绘零改动；既有五命令入参不变（list 返回只增字段）；12-06 在途集不碰；无新 npm 依赖；public/drawio 不动。
