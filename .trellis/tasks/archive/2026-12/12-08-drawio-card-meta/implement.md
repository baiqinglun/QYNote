# Implement：drawio 卡片预览与元数据

单代理顺序执行（后端小改 + 前端中改，契约耦合紧）。

## Phase A：后端
- [ ] drawio/store.rs：meta read/write/merge helpers + list 扩展 + rename/delete 级联 + meta_save 校验
- [ ] commands/drawio.rs：drawio_meta_save + list/get 形态扩展（design §1）
- [ ] lib.rs 注册
- [ ] Rust 单测（design §3 后端清单）
- [ ] `CARGO_TARGET_DIR=target/drawio-meta cargo check` + `cargo test drawio` + 全量 --skip 三项

## Phase B：前端
- [ ] types/api/useDrawios：类型扩展 + drawiosMetaSave + mutation
- [ ] drawioEmbed：buildDrawioExportAction + parse "export" 事件 + 测试
- [ ] DrawioEditor：persist 后 export→thumb 回写（超时保护 + 卸载代数守卫）
- [ ] DrawioGridCard：预览/标签/状态 UI 照 SketchGridCard；DrawIOView 接 onUpdateMeta
- [ ] 验证：npm run build + npm run test:frontend

## Phase E
- [ ] 四连全绿；冒烟（人工）：编辑出预览、改标签状态持久、改名删除级联

## 回滚点
后端单提交可回退（meta 是伴随文件，主文件不受影响）；前端独立回退。
