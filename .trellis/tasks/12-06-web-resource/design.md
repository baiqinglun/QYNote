# 网页资源（URL 收藏）— 技术设计

> 契约遵循 `.trellis/spec/backend/tauri-rust.md`：serde 全 camelCase、`lib/api.ts` 唯一 invoke 站点、
> AppError 线格式 `{ code, message }`、UUID 先校验后碰路径、SQL 一律绑定参数。
> 调研依据见本目录 `research.md`（行号地图）。

## 1. IPC 契约（冻结面）

### 1.1 新增命令

```rust
// commands/resources.rs — 全部 Result<T, AppError>，薄锁转发 service
add_web_resource(input: AddWebResourceInput) -> ResourceItem
update_web_resource(input: UpdateWebResourceInput) -> ResourceItem
fetch_web_page_title(url: String) -> Option<String>   // async；网络/解析失败一律 Ok(None)

// model.rs（serde rename_all = camelCase）
AddWebResourceInput    { title: String, url: String, description: Option<String>, tags: Vec<String> }
UpdateWebResourceInput { id: String, title: String, url: String, description: String, tags: Option<Vec<String>> }
// description: add 侧 Option（缺省空串）；update 侧 String（与既有 UpdateResourceInput 的 description: String 对位）
// tags: update 侧 Option<Vec<String>>，None 保留旧值（与既有 update_resource 对位）
```

### 1.2 既有契约扩展（只增不改）

```rust
// model.rs
ResourceCategory::Web           // as_str "web"，FromStr 接受 "web"
ResourceItem { ..., url: String }  // 文件型恒 ""；serde camelCase → 前端 url: string
```

### 1.3 前端镜像（types.ts，逐字段对齐）

```ts
ResourceItem        { ..., url: string }
AddWebResourceInput    { title: string; url: string; description?: string; tags?: string[] }
UpdateWebResourceInput { id: string; title: string; url: string; description: string; tags?: string[] }
```

api.ts：`addWebResource(input)` / `updateWebResource(input)`，invoke 名 `add_web_resource` / `update_web_resource`。

### 1.4 错误矩阵

| 条件 | 结果 |
| --- | --- |
| `url` trim 后空 / 非 `http://`、`https://` 前缀 / 含空白 / 长度 > 2048 | `InvalidInput`（服务层校验，先于任何 DB 写入） |
| `title` trim 后空 | `InvalidInput` |
| `id` 非 UUID | `InvalidInput`（照 `require_valid_resource_id` 先例，先于路径构造） |
| web 行调用 `open_resource` | `InvalidInput`「网页资源请通过打开网址操作」 |
| web 行调用 `read_resource_preview` | `InvalidInput`「网页资源没有本地文件可预览」 |
| `fetch_web_page_title` 入参 url 非法 | `InvalidInput`（复用 `require_valid_http_url`）；网络超时/DNS 失败/非 2xx/解析不出标题 → `Ok(None)`（前端静默降级） |
| `delete_unreferenced_resource` 命中被引用 web 行 | 照既有语义拒绝（`storage` 或既有错误码，以现实现为准） |
| update 目标不存在 / 非 web 行传 `update_web_resource` | `ResourceNotFound` / `InvalidInput`（非 web 行不允许走 web 更新通道） |

## 2. 数据与存储

- **无新表**。SCHEMA_V14 一条 DDL：`ALTER TABLE resources ADD COLUMN url TEXT NOT NULL DEFAULT ''`，追加 `SCHEMA_V14` 常量并登记 `db.rs migrations()`。
- web 行字段取值（**§9 D12 修订**：载体文件落盘后以本行为准）：`category='web'`、`extension='web'`、`mime_type=''`、`stored_name = "<id>.web"`（真实载体文件名）、`url=<校验后 URL>`、`sha256`/`size_bytes` 取载体文件真实值、`source_path=NULL`。
- tags 走既有链：`normalize_resource_tags` → 存 `tags_json` → `register_shared_tags` 全局词表。
- 时间戳 `now_rfc3339()`（UTC ISO-8601）。

## 3. 服务层函数（resources/service.rs）

```rust
fn require_valid_http_url(raw: &str) -> Result<String, AppError>   // trim + 前缀 + 空白 + 长度检查，返回 trim 后 URL
pub fn add_web_resource(conn: &Connection, input: AddWebResourceInput) -> Result<ResourceItem, AppError>
pub fn update_web_resource(conn: &Connection, input: UpdateWebResourceInput) -> Result<ResourceItem, AppError>

// D10 自动识别标题（async 命令，commands/resources.rs 用 async fn，模式照 commands/ai.rs）
pub async fn fetch_web_page_title(url: String) -> Result<Option<String>, AppError>
fn extract_html_title(html: &str) -> Option<String>                // 纯函数，可单测
```

- `add_web_resource`：校验 → INSERT → 返回 `query_resource_by_id` 结果（若现查询函数不区分列，直接构造 `ResourceItem`）。
- `update_web_resource`：校验 → 确认存在且 `category='web'` → UPDATE（tags None 保留旧值语义，SQL 条件更新或先读后写，以 `update_resource` 现实现为模板）。
- `row_to_resource_item`（或现有行映射函数）：补 `url` 列读取。
- `delete_resource`：入口读 category，`Web` → 仅 DELETE 行（跳过 `remove_file` 分支）。
- `open_resource` / `read_resource_preview`：web 分支提前返回 `InvalidInput`（防御；正常流程前端不会触达）。
- `query_resource_with_path`：web 行直接 `InvalidInput`（它被 preview/open/reveal 共用，web 分支在上游入口挡住后此处为兜底）。
- `fetch_web_page_title` 实现（D10）：
  - reqwest 0.12（Cargo.toml 既有，rustls-tls）：`Client::builder().timeout(10s).connect_timeout(5s).user_agent("QYNote/0.1")` 每次调用新建 client（量小，无连接复用需求）；
  - `GET` 跟随默认重定向，`bytes()` 读响应，截断前 512 KiB 再 `String::from_utf8_lossy`；
  - `extract_html_title`（regex crate 既有）：优先 `<title>…</title>`（大小写不敏感、取第一个），回退 `<meta property="og:title" content="…">`（content 与 property 属性顺序都兼容，`og:site_name` 不用）；基础 HTML 实体解码（`&amp; &lt; &gt; &quot; &#39; &nbsp;` 与 `&#NNN;` 数字实体）、连续空白折叠、trim、截断 200 字符；空结果 → None；
  - 客户端构建失败 / 请求失败 / 非 2xx / 提取失败 → 全部 `Ok(None)`；仅 url 非法走 `InvalidInput`。
- 不动：`list_resources`（category 过滤天然支持）、`list_resource_backlinks`、`resource_reference_counts`、链接提取链。

## 4. 数据流（关联闭环）

```
用户在资料库「添加网页」→ addWebResource → resources 行(category=web, url)
NoteEditor LinkPickerPopover（资料页签，listResources 已含 web 项）
  → 插入 [标题](resource://<web-uuid>)
保存笔记 → links.rs 提取 resource:// → insert_resource_links 全量替换 note_resource_links
  → web 详情面板 useResourceBacklinks 展示「引用位置」（现成 UI）
  → 笔记侧「引用资料」区点击 → App.openResource → category==="web" ? openExternalLink(url) : 既有文件路径
```

笔记删除 → `note_resource_links` ON DELETE CASCADE → 反链自动消失，web 行保留（resource_id 无外键，语义与文件型一致）。

## 5. 同步与 MCP

- **sync**：manifest `scan_local` 只扫盘上文件，web 行无文件 → 天然不进 manifest（D3 仅本地）。仅 `sync/config.rs default_resource_sync_rules` 补 `("web", enabled=true, max_mib=0)` key + 既有配置测试断言补 key（防御 category 回退 other 规则）。
- **MCP** `mcp/tools.rs read_resource_text`：按行 category 分支，web 返回文本 `# {name}\n{url}\n\n{description}`；`is_text_resource` web 行视为可读。`list_resources` 输出行自然带上 category=web（无需改）。AI 附件入口（AiAttachments）不经本任务（v1 不抓网页内容）。

## 6. 前端设计

### 6.1 新增文件
- `src/lib/webResource.ts`：`validateHttpUrl(url): string | null`（null=合法，否则错误文案）；`normalizeUrlInput(url): string`（无协议时补 `https://`，纯展示辅助——提交仍以 validate 结果为准）。+ `webResource.test.ts`（自研 runner 风格：裸 assert）。

### 6.2 改动点（最小侵入，全部为追加分支）
| 文件 | 改动 |
| --- | --- |
| `constants.ts` | `RESOURCE_CATEGORY_LABELS`/`OPTIONS` 增 `web: "网页"` |
| `ResourceLibraryView.tsx` | 工具栏「添加网页」按钮 + 表单对话框（CompactDialog 模式，四字段：网址*/标题*/标签 TagInput/备注 textarea）；`getCategoryIcon` web 分支；网格与列表项 web 分支（标题 + URL 行 + 标签 + 备注摘要；点击 → openExternalLink；隐藏大小/扩展名徽标） |
| `ResourceDetailPanel.tsx` | `item.category === "web"` 分支：URL 区块（打开网页 + 复制 URL）替代文件预览；名称/网址/标签/备注编辑表单（`updateWebResource`）；隐藏文件属性表；保留反链 + 删除 |
| `useResources.ts` | `useAddWebResource` / `useUpdateWebResource`（失效键同现有：`["resources"]`、`["tags"]`、`["note-links"]`） |
| `App.tsx` | `openResource` action 内 web 分支 → `openExternalLink`（统一覆盖笔记引用面板 / NoteProperties / AiAttachments 的跳转入口） |
| `LinkPickerPopover.tsx` | 资料项副标题：web 显示 URL，文件型维持现状 |
| 表单对话框（C2 内） | URL 校验通过 → 调 `fetchWebPageTitle` → 标题空且未手输时回填；获取中加载态；失败静默 |

### 6.3 交互细节
- 表单提交顺序：`normalizeUrlInput` → `validateHttpUrl` → 失败行内红字提示；标题空同样拦截。
- 卡片 URL 行 `truncate` + `title` 悬浮完整 URL；点击卡片主体 = 打开网页（与文件型「点击=打开」语义对齐）；卡片上的既有操作（详情/删除入口）保留。
- 详情面板「复制 URL」复用现有剪贴板写法（与「复制引用语法」同款）。

## 7. 兼容性与回滚

- **兼容**：V14 为加列 + 默认值，旧库无损升级；`ResourceItem.url` 为新增字段，MCP/前端旧调用方不受影响（字段只增）。文件型资料所有路径行为不变（web 分支全部前置拦截）。
- **回滚**：后端提交单元（schema+model+service+commands+mcp+sync config）与前端提交单元（types/api/hooks/webResource/视图）各自独立 revert；V14 列残留无害（SQLite 加列无需回滚 DDL）。

## 8. 测试设计

后端（resources/service.rs `#[cfg(test)]`，照 setup() 模式）：
1. add_web_resource 快乐路径：行字段（category/extension/web stored_name/url/tags_json + 载体文件存在）+ 全局 tags 表登记；
2. URL 校验矩阵：空、`ftp://`、含空格、超长 → InvalidInput 且无行写入；
3. update_web_resource：改 url/title/tags 生效；tags=None 保留旧值；对文件型行调用 → InvalidInput；
4. delete_resource(web 行)：行删 + 载体文件删、无残留；delete_unreferenced_resource 对被笔记引用的 web 行拒绝；
5. open_resource / read_resource_preview 对 web 行 → InvalidInput；
6. list_resources(category="web") 过滤正确；
7. v14 迁移：v13 库升级后旧资料行 url=""、新列可写（照 db.rs v11 专测模式）；
8. sync config：default_resource_sync_rules 含 web key + 旧配置归一化；
9. MCP read_resource_text web 分支返回标题/URL/备注文本；
10. `extract_html_title` 纯函数矩阵：基本 title、大小写混合、实体解码、og:title 回退、无 title 返回 None、超长截断。网络路径不做自动化测试（依赖外部网络），靠冒烟覆盖。

## 9. 资料库信息同步（D12，修订 §2 存储与 D3）

> 原则：**不改造同步引擎主体**，web 资源搭既有"文件 + manifest meta + reconcile"管道。

- **载体文件**：`<root>/resources/<id>.web`，内容 JSON：`{"url":"…","version":1}`（仅同步载体与人工诊断用途；行数据以 manifest meta 为准）。文件几百字节。
- **行字段修订**：`stored_name = "<id>.web"`（真实文件名，不再是 `web-<uuid>` 合成值）；`sha256`/`size_bytes` 取载体文件真实值；`extension = "web"`。
- **写入路径**：
  - `add_web_resource`：写载体文件（tmp + fsync + replace，照 files::replace_file 纪律）→ INSERT 行（commit 失败清盘删除文件，照 commit_prepared_resource 模式）；
  - `update_web_resource`：UPDATE 行 + 原子重写载体文件（hash/mtime 变化 → 同步自动拾取）；
  - `delete_resource` web 分支：删行 + 删载体文件（恢复既有"先删行再删文件"路径，移除跳过分支）。
- **meta 扩展**：`manifest.rs load_resource_meta` 输出增 `url` 字段（Option/缺省空串，向后兼容旧 manifest）；`reconcile.rs` 建行 INSERT/UPDATE 补 `url` 列。web 文件 scan 自然入 manifest（`resources/` 前缀已放行，仅排除 .tmp）。
- **同步规则（D13）**：`default_resource_sync_rules` 中 web = enabled、max_mib=0（无上限）；engine 过滤时 web 不受大小上限约束（规则校验处对 web 跳过 size 检查，或依赖默认无上限——以实现最简者为准，但设置 UI 必须不显示 web 大小输入）。
- **旧格式自愈**：此前测试产生的 web 行（stored_name=`web-<uuid>`、无载体文件）在 resources 服务初始化（或 list 前一次性）自愈：按行数据生成 `<id>.web`、修 stored_name/sha256/size。实现为幂等函数 + setup 调用一次。
- **冲突副本**：web 文件走既有 resources 冲突副本机制；reconcile 对 `conflict-*.web` 之类无法解析 id 的文件按现有容错路径处理（不 panic、不建行）。

## 10. 分类调整（D14）

- **枚举**：`ResourceCategory` 移除 `Code`；`Media` 拆为 `Audio` + `Video`。终态：`Document | Image | Audio | Video | Archive | Other | Web`（as_str：`"audio"` / `"video"`）。
- **classify_category**：代码类扩展名（js/ts/py/rs/go/java/c/cpp/h/rs/toml/yaml/json/… 以现表为准）→ `Other`；音频扩展名（mp3/wav/flac/ogg/m4a/aac/wma/opus）与 `audio/*` MIME → `Audio`；视频扩展名（mp4/mkv/avi/mov/webm/wmv/flv/m4v）与 `video/*` MIME → `Video`；其余照旧。
- **SCHEMA_V15 迁移**（追加 V15 常量 + migrations 登记）：
  ```sql
  UPDATE resources SET category='other' WHERE category='code';
  UPDATE resources SET category=CASE
    WHEN lower(extension) IN ('mp3','wav','flac','ogg','m4a','aac','wma','opus') THEN 'audio'
    WHEN lower(extension) IN ('mp4','mkv','avi','mov','webm','wmv','flv','m4v') THEN 'video'
    WHEN lower(mime_type) LIKE 'audio/%' THEN 'audio'
    WHEN lower(mime_type) LIKE 'video/%' THEN 'video'
    ELSE 'other' END
  WHERE category='media';
  ```
- **sync config**：默认规则移除 code、增 audio/video；**加载归一化**：旧配置含 `media` 键 → 其 enabled/max 复制给 audio 与 video；含 `code` 键 → 并入 other；未知键丢弃。归一化放 config 加载处（一次性、幂等），不动已保存文件原样（或回写均可，以现 config 持久化模式为准）。
- **设置 UI**：资源同步规则分类清单更新（代码移除、音频/视频新增、网页固定启用无大小输入——D13）。
- **前端**：`RESOURCE_CATEGORY_LABELS/OPTIONS`、`getCategoryIcon`（音频/视频新图标、代码图标移除）、分类计数/筛选/卡片与详情展示全链路；`categoryCounts` Record 类型随枚举更新。
- **MCP**：`list_resources` category 过滤值注释更新（新增 audio/video，移除 code/media）。
- **测试**：V15 迁移专测（code→other、media 按扩展名拆分、按 MIME 兜底、未知→other）；classify 矩阵；config 归一化；既有 code/media 相关测试全量改写；sync engine/manifest 对新类目的规则命中测试。
