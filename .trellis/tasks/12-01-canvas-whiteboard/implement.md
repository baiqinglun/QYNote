# implement.md — 画布白板手绘层执行清单

> **次序约束**：Step 1（后端）等 settings-sync Step A 收工；Step 2（前端）等 settings-sync Step B 收工。两步可在各自前置完成后并行。

## Step 1 后端：canvas_strokes（等 Step A 后）

- [ ] `storage/schema.rs`：迁移 v7（design.md §3 SQL）+ `storage/db.rs` 登记
- [ ] `canvas/service.rs`：strokes 独立函数区（get/save 三态 upsert/delete），传输绝对坐标点列、后端零几何处理
- [ ] `commands/canvas.rs`：`canvas_strokes_get` / `canvas_save_strokes` / `canvas_delete_strokes` + `lib.rs` 注册（追加式）
- [ ] 单测：CRUD、三态语义（缺省/null/有值）、删除计数、迁移 v7 存在性

验证：`cargo test`（基线全绿+新增）&& `cargo build`

## Step 2 前端：绘制层（等 Step B 后）

- [ ] `types.ts`/`api.ts`：CanvasStroke + StrokePatch（三态）+ 三命令封装
- [ ] `canvasMath.ts`：`simplifyPoints`（距离阈值+RDP）、`strokeBBox`、`pointToPolylineDistance`
- [ ] `Icons.tsx`：MousePointer2/Pen/Eraser/Undo/Redo（Type 已有）
- [ ] 新建 `src/hooks/useStrokes.ts`：副本/模式/颜色粗细/undo 栈/防抖保存/flush
- [ ] 新建 `src/components/CanvasToolbar.tsx`（从 CanvasView 拆出工具条）+ 模式组 + 属性浮层
- [ ] `CanvasView.tsx`：模式路由 pointer 处理（§5.1 状态机）、笔画 SVG 层（按色分组 path + `<text>`）、空格/中键平移、Esc 退出模式
- [ ] `src/hooks/index.ts` 导出；ShortcutDialog 数据源补 Ctrl+Z/Ctrl+Y 条目（含 settings 深链处，视 Step B 产物而定）
- [ ] 单测：canvasMath 三个纯函数

验证：`npx tsc --noEmit` && `npm run build`

## Step 3 全量检查

- [ ] `cargo test` + `tsc` + `build` 全绿
- [ ] PRD 验收清单逐条手动验证
- [ ] trellis-check → spec 更新 → 提交

## 手动验收脚本

1. 四模式切换；pen 模式下卡片上方按下能画、select 恢复后卡片拖拽正常
2. 画线平滑度（缩放 300% 看锯齿）；换色换粗细即时生效
3. 橡皮划过多笔逐个消失；text 创建→改→Esc 取消
4. 连续画三笔→橡皮擦一笔→Ctrl+Z（恢复一笔）→Ctrl+Z（笔画回来）→Ctrl+Y（再删）
5. 平移缩放跟随；重启应用笔画还原；笔画在卡片层下（卡片遮盖验证）
6. 旧库打开迁移无损；切视图 flush 后数据完整
