# 技术设计：日记功能（自定义模板 + 左下角日历）

## 0. 架构决策

**选择「纯文件域」（file-based domain），零 DB 迁移。**

- 先例：`flowcharts/`（权威先例，见 `.trellis/spec/backend/tauri-rust.md` 的 file-based domains 场景）。日记按日期一篇，文件名天然唯一（`YYYY-MM-DD.md`），无需 `-2` 去重；模板数量少、无查询需求，文件系统枚举足够。
- 对比过 DB 方案（canvas 先例）：会引入迁移、schema 测试改动与 notes 式保存协议，收益为零（无跨表查询、无版本冲突面需求），故弃用。
- **不复用 templates 域**：模板 frontmatter `kind` 是强类型 `NoteKind`（card/long/table），强加 `diary` 会渗入 notes 表 CHECK 约束与笔记建流。日记模板是独立子存储 `diary/templates/`。
- 日记条目与模板均为**纯 markdown，无 frontmatter**：条目元数据 = 文件名日期 + mtime；模板名 = 文件名。解析面为零。

## 1. 数据格式

```
<库根>/diary/
  2026-12-07.md            # 一篇日记：纯 markdown 正文，文件名=日期
  templates/
    晨间复盘.md            # 日记模板：纯 markdown 正文，文件名=模板名
```

## 2. 后端（src-tauri）

### 2.1 目录注册 — `storage/library.rs`

`LibraryPaths` 增加 `diary_dir`（`<root>/diary`），镜像 `flowcharts_dir` 的构造与移动库迁移测试（该测试需补 diary 断言）。`lib.rs` setup 中惰性 `ensure_dir`（失败仅 warn，照 templates 先例 lib.rs:52）。

### 2.2 域模块 — `diary/store.rs`

纯文件 IO，镜像 `flowcharts/store.rs` 的原子写（tmp + fsync + `storage::files::replace_file`）与容错读取：

```rust
pub fn ensure_dir(dir: &Path) -> AppResult<()>
pub fn list_entries(dir: &Path) -> AppResult<Vec<DiaryEntryMeta>>   // 仅顶层 YYYY-MM-DD.md，跳过 templates/ 子目录与非日期文件名（容错忽略）
pub fn get_entry(dir: &Path, date: NaiveDate) -> AppResult<DiaryEntry>          // 不存在 → exists:false + 空 content
pub fn save_entry(dir: &Path, date: NaiveDate, content: &str) -> AppResult<DiaryEntryMeta>  // 原子写
pub fn delete_entry(dir: &Path, date: NaiveDate) -> AppResult<bool>             // 幂等
pub fn list_templates(dir: &Path) -> AppResult<Vec<DiaryTemplate>>              // templates/*.md → { name, content, updatedAt }
pub fn save_template(dir: &Path, name: &str, content: &str) -> AppResult<DiaryTemplate>  // sanitize + 重名 -2
pub fn rename_template(dir: &Path, name: &str, new_name: &str) -> AppResult<DiaryTemplate>// 冲突 -2；源不存在 → InvalidInput
pub fn delete_template(dir: &Path, name: &str) -> AppResult<bool>               // 幂等
```

- **日期校验先行**：命令层入口 `parse_entry_date(&str) -> AppResult<NaiveDate>`——先 `^\d{4}-\d{2}-\d{2}$` 正则，再 `NaiveDate::parse_from_str`；失败 `AppError::InvalidInput`。任何路径构造之前执行（AC6）。
- 模板名 sanitize 照 flowcharts（非法字符过滤，空名回退默认「日记模板」）+ `-2` 后缀去重。
- mtime → `updatedAt`（ms epoch，camelCase serde，同 flowcharts）。

### 2.3 类型 — `diary/model.rs`（或并入 store.rs，跟 flowcharts 布局走）

```rust
#[serde(rename_all = "camelCase")] DiaryEntryMeta { entry_date: String, updated_at: f64/u64 ms }
#[serde(rename_all = "camelCase")] DiaryEntry     { entry_date, exists: bool, content: String, updated_at }
#[serde(rename_all = "camelCase")] DiaryTemplate  { name: String, content: String, updated_at }
```

TS 镜像写入 `src/lib/types.ts`（字段逐一对照，两端同文件对照修改规则）。

### 2.4 命令 — `commands/diary.rs`（薄锁转发，全部 `Result<T, AppError>`）

```rust
diary_list() -> Vec<DiaryEntryMeta>
diary_get(entry_date: String) -> DiaryEntry
diary_save(input: SaveDiaryInput { entry_date, content }) -> DiaryEntryMeta
diary_delete(entry_date: String) -> DeleteResult          // { deleted }
diary_templates_list() -> Vec<DiaryTemplate>
diary_templates_save(input: SaveDiaryTemplateInput { name, content }) -> DiaryTemplate
diary_templates_rename(name: String, new_name: String) -> DiaryTemplate
diary_templates_delete(name: String) -> DeleteResult
```

接线：`commands/mod.rs` + `lib.rs` `mod diary;` + `generate_handler!` 追加 8 条。

### 2.5 sync 接入 — `sync/manifest.rs` 三处 + 测试（AC5，spec 强制清单）

1. `scan_local`：新增 diary 段——递归扫 `diary/**/*.md`（跳过 `.tmp`），`meta=None`，照 sketches 段（manifest.rs:205 附近）；
2. `validate_sync_path`（manifest.rs:373）：白名单加 `path.starts_with("diary/")`；现有拒绝测试（:1427）补 `diary/` 正/反断言；
3. `conflict_copy_path`（manifest.rs:483 附近）：`diary/templates/` 前缀 → `diary/templates/conflict-<uuid>.md`；`diary/` → `diary/conflict-<uuid>.md`。
4. 测试：照 `scan_local_includes_sketches_with_meta_none` 三件套补 diary 版本（scan meta=None、conflict 落本目录、validate 越界拒绝）。

## 3. 前端（src）

### 3.1 数据层

- `lib/types.ts`：`DiaryEntryMeta` / `DiaryEntry` / `DiaryTemplate` / `SaveDiaryInput` / `SaveDiaryTemplateInput`（camelCase 镜像）。
- `lib/api.ts`：`api.diaryList / diaryGet / diarySave / diaryDelete / diaryTemplatesList / diaryTemplatesSave / diaryTemplatesRename / diaryTemplatesDelete`（唯一 invoke 站点）。
- `hooks/useDiary.ts`：`DIARY_QUERY_KEY = ["diary"] as const`、`DIARY_TEMPLATES_QUERY_KEY = ["diary-templates"]`；`useDiaryList()`、`useDiaryTemplates()`、`useDiarySaveMutation/DeleteMutation/TemplatesMutations`（onSuccess invalidate 对应 key），照 `useTemplates.ts` 模式，从 `hooks/index.ts` 再导出。

### 3.2 占位符 — `lib/diaryTemplate.ts`（纯函数 + `diaryTemplate.test.ts`）

```ts
applyDiaryTemplate(template: string, date: Date, now?: Date): string
// {{date}} → YYYY-MM-DD；{{weekday}} → 星期日..星期六；{{time}} → HH:mm（本地时区）
// 未知占位符原样保留；重复出现全部替换
```

测试照 `webResource.test.ts`（vitest）。

### 3.3 组件 — `components/diary/`

- **`CalendarWidget.tsx`**：紧凑月网格（周一起始）；props `{ entries: Map<date, true>, onSelectDate(date) }`；内部月份游标 state；今日高亮（accent 环）、有日记日期标记点；折叠开关（chevron），展开状态存 `localStorage("qynote.diary.calendarExpanded")`。样式全用语义 token（`bg-rail`/`bg-elevated`/`text-fg-muted`/`border-border-subtle`/`accent`）。
- **`DiaryView.tsx`**（主视图）：顶栏「‹ 2026-12-07 ›」日期切换 + 「今天」快捷键 + 编辑/预览切换；正文用现有 `editor/CmEditor` + `MarkdownPreview`；**防抖自动保存**（~800ms，无 baseVersion——file 域无冲突面）；打开无内容日期时显示模板选择条（空白 + 模板列表，选中即 `applyDiaryTemplate` 填充）；侧栏内嵌模板管理弹层（列表/新建/编辑/删除/改名），对话框模式照 `AddWebResourceDialog`（`useDialogFocus`、Esc、行内错误）。
- **`Icons.tsx`**：新增 `DiaryIcon`（书/笔造型）与复用/新增 `CalendarIcon`，照现有 `Svg` 包装约定。

### 3.4 壳层接线

- `lib/constants.ts`：`WorkspaceSection` 加 `"diary"`（:63）。
- `App.tsx`：`lazy` 分支挂 `DiaryView`；App 持 `diaryFocusDate` state；传给 NavigationRail 的回调 `onDiaryDateSelect(date)` = setState + `switchSection("diary")`；`DiaryView` 收 `focusDate` prop（外部定位 > 内部游标）。
- `NavigationRail.tsx`：导航列表加「日记」项；**CalendarWidget 挂在滚动列表容器结束（~:699）与底部页脚（~:702）之间的固定区**，仅桌面 rail 显示（CompactDialog 移动端不放，v1）。

## 4. 错误与边界

| 条件 | 结果 |
| --- | --- |
| 日期串非 `YYYY-MM-DD` 或非真实日期 | `InvalidInput`（路径构造前） |
| 读取损坏/非日期文件名 | list/get 容错跳过（不报错） |
| 删除不存在的日记/模板 | `{ deleted: false }` 幂等 |
| 模板重名保存/改名 | 自动 `-2`，返回最终名 |
| sync 路径越界 | `validate_sync_path` 拒绝 |

## 5. 兼容与回滚

- 兼容：不改 notes/templates/sketches 任何现有行为；老版本 manifest 无 diary 条目 → 首次 sync 全量上传，属常规新增；库移动迁移测试补 diary_dir 断言。
- 回滚点：单 commit revert 即可；`diary/` 目录残留对旧版本无影响（不被扫描、不参与校验）。

## 6. 测试要求

- store 层：save→list→get→overwrite→delete 全链路；`2026-13-40`/`abc`/`../escape` 拒绝且无文件写出；原子写无 `.tmp` 残留；templates CRUD + `-2` + sanitize；`templates/` 子目录不混入 entry list。
- manifest 层：scan 收录 `diary/*.md` 与 `diary/templates/*.md`（meta=None）、conflict 副本两条路径、validate 正/反断言。
- library：移动库后 `diary_dir` 存在（并入现有测试）。
- 前端：`diaryTemplate.test.ts` 占位符替换（含重复/未知占位符/时区无关断言）。
