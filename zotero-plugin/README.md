# QYNote 集成插件（Zotero 7–10）

在 Zotero 中右键文献条目 →「导入到 QYNote」，把**条目元数据 + 第一个本地 PDF 附件**发送到 QYNote 本地接收服务：

- PDF 复制进 QYNote 资料库
- 生成一条「文献」笔记（标题 / 作者 / 年份 / DOI / 摘要 / 标签）
- 若在 QYNote「设置 → 集成」里开启了「自动执行默认管道」，导入后会自动用该管道跑 PDF 解析 → AI 模板填充 → 生成结构化笔记
- 导入成功后 QYNote 界面自动即时刷新笔记、标签与资料库列表

## 兼容性

| Zotero 版本 | 菜单注册方式 |
|---|---|
| 8.x / 9.x / 10.x | 官方新 Plugin API（`Zotero.MenuManager.registerMenu` + Fluent `.ftl`） |
| 7.x | 主窗口 `#zotero-itemmenu` XUL DOM 注入兜底 |

插件 `manifest.json` 声明 `applications.zotero.id` 为 `qynote-integration@qynote.app`，兼容范围为 `strict_min_version: "7.0"` 至 `strict_max_version: "10.*"`，满足 Zotero 10 正式版的版本区间校验。

> **从旧版升级提示**：如果你之前安装过旧版测试插件（例如 `qynote-import-v2@qynote`），请先在 Zotero「工具 → 插件」中卸载旧版并重启 Zotero，再安装新版 `qynote-zotero.xpi`，避免 Zotero 缓存旧 manifest 或出现重复菜单。
> 若遇到安装异常提示，可在 **Zotero → 工具 → 开发者 → 错误控制台** 查看具体报错。

## 安装

1. 打包插件（仓库根执行；仓库内已预打包最新 `.xpi`，改动插件源码后可重跑）：

   ```bash
   python zotero-plugin/build.py
   ```

   产出 `zotero-plugin/qynote-zotero.xpi`。

2. 在 Zotero 10 中安装：菜单「工具 → 插件」→ 右上齿轮「⚙」→ **Install Plugin From File…** → 选择 `zotero-plugin/qynote-zotero.xpi` → 按提示启用（必要时重启 Zotero）。

3. 在 QYNote 中开启接收：设置 → 集成 → 勾选「启用本地接收服务」（默认端口 **23160**）并点击「保存」。

## 使用

- 选中一个或多个常规文献条目（或直接在文献条目下的 PDF 附件上右键）→ 右键 →「导入到 QYNote」
- 多个条目会逐条导入，单条失败不影响其余，完成后通过右下角通知（`ProgressWindow`）展示汇总结果
- 无本地 PDF 附件（或 PDF 尚未下载到本地）的条目会自动降级为仅导入元数据笔记

## 端口不一致怎么办

插件默认连 `127.0.0.1:23160`（由 `prefs.js` 初始化 `extensions.qynote.port`）。若在 QYNote 里改了端口，需在 Zotero 中同步：

- 打开 Zotero「设置 → 高级 → 配置编辑器（Config Editor）」→ 搜索 `extensions.qynote.port` → 修改为与 QYNote 一致的端口号（1024–65535）。

## 故障排查

| 现象 | 原因与处理 |
|---|---|
| 右键没有「导入到 QYNote」 | 插件未启用或安装失败；确认使用的是本仓库最新 `qynote-zotero.xpi`，必要时重启 Zotero |
| 提示「无法连接 QYNote（127.0.0.1:23160）」 | QYNote 未运行，或「设置 → 集成」中本地接收服务未开启/未点保存 |
| 提示「QYNote 返回 404」 | 端口不是 QYNote 实际监听端口；核对 `extensions.qynote.port` 与 QYNote 设置 |
| 提示「条目标题不能为空」 | 该条目 title 字段为空，Zotero 侧需补全标题 |
| PDF 未导入 | 条目没有 PDF 附件、附件为链接型，或该 PDF 仅在云端尚未下载到本地 |

## 目录

```text
zotero-plugin/
  manifest.json         插件清单（strict_min_version 7.0 / strict_max_version 10.*）
  bootstrap.js          生命周期钩子、MenuManager 注册、字段收集与 HTTP 发送
  prefs.js              默认偏好（extensions.qynote.port = 23160）
  icon.png              插件图标
  locale/
    zh-CN/qynote.ftl    中文菜单文案
    en-US/qynote.ftl    英文菜单文案
  build.py              打包与清单校验脚本（产出 qynote-zotero.xpi）
  qynote-zotero.xpi     打包产物
  README.md             本文件
```
