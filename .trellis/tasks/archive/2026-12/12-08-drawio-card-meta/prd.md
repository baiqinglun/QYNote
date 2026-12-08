# drawio 卡片预览与元数据（标签/状态/命名）

## Goal

drawio 列表卡片对齐手绘卡片体验：**内容预览**（保存时从编辑器 embed export 生成缩略图）+ **命名**（既有改名）+ **标签与状态**可添加/修改。元数据存伴随文件 `<name>.drawio.meta.json`（drawio XML 内塞扩展键会被编辑器保存时丢弃，实测不安全）。

前置验证已完成（宿主页实机）：`{action:"export",format:"png"}` → `{event:"export",format:"png",data:"data:image/png;base64,..."}`，load 后即可用。

## Requirements

### R1 后端伴随元数据

- `<root>/drawio/<name>.drawio.meta.json`：`{ "tags": string[], "status": string, "thumb": string(dataURL，可缺省) }`。
- `list_drawios` 返回项扩展为 `{fileName, sizeBytes, updatedAt, tags, status, thumb?}`：无伴随文件时 tags=`[]`、status=`draft` 兜底（照 sketches 兜底语义）；thumb 缺省不传。
- 新命令 `drawio_meta_save({fileName, tags?, status?, thumb?})`：缺省字段沿用伴随文件既有值（sketches save 同语义），原子写。
- `rename_drawio` / `delete_drawio` 级联处理伴随文件（改名跟随、删除清掉；删除伴随失败不影响主文件删除结果）。
- `drawio_get` 不变。

### R2 缩略图生成（前端）

- 编辑态：xml 防抖落盘完成后，向 iframe 请求 `{action:"export",format:"png"}`（JSON 字符串），收到 `{event:"export"}` → 以 `drawio_meta_save` 合并写入 thumb（不覆盖用户改过的 tags/status）。
- 退出 flush：xml 保存优先，thumb 导出尽力而为（不阻塞关闭，超时 ~1.5s 放弃本轮）。
- 从未打开过的文件（导入后未编辑）无 thumb：卡片显示占位图。

### R3 卡片 UI（对齐 SketchGridCard）

- 卡片：预览图（有 thumb 显示图、无则占位）+ 名称 + 标签胶囊 + 状态徽标。
- 标签/状态可直接在卡片上编辑（交互控件照 SketchGridCard 既有形态，含标签输入与状态选择）；改名仍走右键菜单。
- 列表刷新后预览与元数据即时反映；删除/改名后元数据一致。

### R4 红线

- 手绘/sketches 域零改动；既有 drawio 五命令的行为对老调用保持兼容（list 返回字段只增不改名）。
- 12-06 在途文件集不碰；不新增 npm 依赖；public/drawio 产物不动。

## Acceptance Criteria

- [ ] 打开一张 drawio 图编辑并停顿（防抖）→ 返回列表卡片出现内容预览；改图后预览随之更新。
- [ ] 卡片上添加标签、修改状态 → 重进视图/重启后保留；伴随文件内容正确。
- [ ] 改名后预览/标签/状态跟随；删除后伴随文件消失。
- [ ] 无 thumb 卡片显示占位，不报错。
- [ ] sketches 域与既有 drawio 五命令调用零回归。
- [ ] cargo（--skip 既有三项）+ npm build/test 全绿；新逻辑有单测（meta 合并/级联/兜底）。

## Notes

- 涉及：后端 `drawio/store.rs` + `commands/drawio.rs` + `lib.rs`；前端 `DrawIOView/DrawioGridCard/DrawioEditor`、`useDrawios.ts`、`types/api/drawioEmbed`。
- export 已实机验证；状态取值集合照 sketches 现状。
