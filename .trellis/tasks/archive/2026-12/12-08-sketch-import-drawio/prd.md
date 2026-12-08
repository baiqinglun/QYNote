# 手绘导入 excalidraw 与新增 drawio 域

## Goal

两部分（用户已确认合成一个任务，drawio 编辑器采用**本地打包离线编辑**方案）：

1. **手绘导入**：SketchView 支持导入 `.excalidraw` 场景文件，导入即新建一张手绘并打开。
2. **新增 drawio 域**：左侧导航「手绘」之下新增「DrawIO」独立视图；`<root>/drawio/*.drawio` 文件域；本地打包 drawio 官方静态资源（Apache-2.0）实现**离线编辑**；支持新建空白图与导入 `.drawio` 文件；编辑经 iframe embed 协议 postMessage 加载/保存 XML 回写。

## Requirements

### R1 手绘导入 .excalidraw

- SketchView 顶部工具区加「导入」入口：文件选择（复用仓库既有文件选择惯例）→ 解析 `.excalidraw`（JSON，excalidraw 官方场景结构）→ **导入即新建**一张手绘（不覆盖当前画布），命名为所选文件名（去扩展名，重名按 sketches 既有重名规则处理）→ 打开新画布。
- 场景字段映射按 research 结论执行（elements/files/appState 透传为项目存储格式的对应字段）；损坏/非 JSON 文件 → 明确错误提示（沿用现有 notice 通道），不产生半成品文件。

### R2 drawio 域（后端）

- `<root>/drawio/` 目录（library.rs paths 注册 + ensure_dir），文件 `*.drawio`（XML 文本）。
- 命令镜像 sketches 域：`drawio_list / drawio_get / drawio_save / drawio_delete / drawio_rename`（命名与 sketches/flowcharts 现有命令风格对齐），lib.rs 注册；列表项含 文件名/大小/更新时间。
- 保存为整文件覆写（XML 文本），原子写（tmp+rename，照 sketches 惯例）；改名冲突与重名规则照既有域。

### R3 drawio 域（前端）

- 导航「DrawIO」入口在手绘之下；App 接线镜像 sketches section（switchSection / 懒加载渲染 / workspace tab 语义）。
- DrawIOView：列表（网格卡片，风格照 FlowchartGridCard/SketchGridCard）+ 新建空白图 + 导入 `.drawio` + 打开编辑器 + 改名/删除（删除有确认）。
- **编辑器**：本地打包 drawio 静态资源，iframe 加载（embed 参数 proto=json 等），与宿主经 postMessage 双向通信：打开时 load XML，编辑器 save 事件 → 宿主防抖写回后端；关闭/切换前 flush（复用退出保存注册表模式）。
- 打开编辑态的视图切换/关闭：静默保存（与全局退出保存行为一致），无弹窗。

### R4 drawio 资源打包

- drawio 官方 webapp 静态资源裁剪打包进应用（离线可用），落点按 research/design 定（public/ 或自定义协议）；语言资源至少含 zh-CN 与 en；不联网即可新建/编辑/保存。
- 包体增量在 design 中记录；不得拖累主应用首屏（iframe 懒加载，进入 DrawIO 编辑态才加载）。

### R5 兼容与红线

- 手绘既有功能（画/改/删/导出？/库面板）零回归；sketches 域存储格式不变。
- 不修改 12-06 在途文件集（resources/sync/ai/mcp/commands 那批）；新增代码不引入新 npm 依赖（drawio 资源为静态拷贝，非 npm 包）。

## Acceptance Criteria

- [ ] 导入 .excalidraw：选择合法场景文件 → 新建手绘并打开，元素完整可见可继续编辑；损坏文件报错且不落盘。
- [ ] 导航出现「DrawIO」且位于手绘之下；切换/切回正常。
- [ ] 断网状态下：新建空白 drawio → iframe 编辑器正常加载 → 画几个元素 → 保存（关视图再开内容还在）→ 全程无网络请求失败影响。
- [ ] 导入 .drawio：合法文件 → 新建并打开可见图形；多页 mxfile 至少首页可编辑显示（页签支持为加分项，不作硬验收）；损坏文件报错不落盘。
- [ ] 编辑保存回写：iframe 内改动经 postMessage 回宿主 → `*.drawio` 文件更新（磁盘可见 XML 变化）。
- [ ] drawio 列表/改名/删除可用，重名与删除确认行为与 sketches 一致。
- [ ] 手绘导入后原 sketches 域行为零回归（既有测试全绿）。
- [ ] `cargo check/test`（jobs 相关 --skip 三项 12-06 既有问题）与 `npm run build`/`npm run test:frontend` 通过；新纯函数有单测。

## Notes

- 预期涉及（后端）：storage/library.rs、src-tauri/src/drawio/（新）、commands/drawio.rs（新）、lib.rs；（前端）：SketchView.tsx、NavigationRail、App.tsx、constants.ts、新 src/components/drawio/ 与 src/lib/drawio*.ts、public/（或自定义协议）drawio 资源。
- 竞态红线：12-06 在途文件集不得触碰；notes/service.rs、App.tsx 之外的本会话文件可正常改（均已提交）。
- design.md 待 research.md 回来后定稿（iframe 落点、资源裁剪清单、postMessage 协议细节、scene 映射表）。
