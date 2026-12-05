/**
 * QYNote 集成插件（Zotero bootstrap 插件，兼容 Zotero 7 / 8 / 9 / 10）。
 *
 * 功能：在 Zotero 文献库条目右键菜单中新增「导入到 QYNote」，收集条目元数据
 * 与第一个本地存在的 PDF 附件路径，POST 到 QYNote 本地接收服务
 * （http://127.0.0.1:<port>/zotero/import）。
 *
 * 菜单注册策略：
 * - Zotero 8 / 9 / 10：使用官方 `Zotero.MenuManager.registerMenu` + Fluent (.ftl)
 * - Zotero 7：回退至主窗口 `#zotero-itemmenu` XUL DOM 注入（含多窗口生命周期）
 *
 * 端口偏好：`extensions.qynote.port`（缺省 23160，需与 QYNote「设置 → 集成」一致）。
 */

/* global Zotero */

var DEFAULT_PLUGIN_ID = "qynote-integration@qynote.app";
var PREF_PORT = "extensions.qynote.port";
var DEFAULT_PORT = 23160;
var IMPORT_PATH = "/zotero/import";
var FTL_FILE = "qynote.ftl";
var MENU_L10N_ID = "qynote-import-menuitem";
var FALLBACK_LABEL = "导入到 QYNote";
var MENU_ID = "qynote-import-menu";
var DOM_MENU_ITEM_ID = "menuitem-qynote-import";

var pluginId = DEFAULT_PLUGIN_ID;
var registeredMenuId = null;
var usingMenuManager = false;

/** 记录插件调试日志。 */
function logDebug(message) {
  try {
    if (typeof Zotero !== "undefined" && typeof Zotero.debug === "function") {
      Zotero.debug(`[${pluginId}] ${message}`);
    }
  } catch (_err) {
    // 忽略日志异常
  }
}

/** 获取所有已打开的 Zotero 主窗口。 */
function getMainWindows() {
  try {
    if (typeof Zotero.getMainWindows === "function") {
      const wins = Zotero.getMainWindows();
      if (Array.isArray(wins) && wins.length > 0) {
        return wins;
      }
    }
    if (typeof Zotero.getMainWindow === "function") {
      const win = Zotero.getMainWindow();
      return win ? [win] : [];
    }
  } catch (_err) {
    // Zotero 未就绪
  }
  return [];
}

/** 获取当前活动主窗口 document。 */
function mainDocument() {
  try {
    const win =
      typeof Zotero.getMainWindow === "function"
        ? Zotero.getMainWindow()
        : getMainWindows()[0];
    return win ? win.document : null;
  } catch (_err) {
    return null;
  }
}

/** 兜底原生 alert 提示。 */
function notifyFallback(message) {
  const doc = mainDocument();
  if (doc && doc.defaultView && typeof doc.defaultView.alert === "function") {
    doc.defaultView.alert(message);
  }
}

/** 创建并显示 Zotero.ProgressWindow 悬浮通知（失败时返回 null）。 */
function createProgressWindow(headline, lines, closeMs) {
  try {
    if (typeof Zotero.ProgressWindow !== "function") {
      return null;
    }
    const pw = new Zotero.ProgressWindow({ closeOnClick: true });
    pw.changeHeadline(headline);
    if (Array.isArray(lines)) {
      for (const line of lines) {
        if (typeof line === "string" && line.trim() !== "") {
          pw.addDescription(line);
        }
      }
    }
    pw.show();
    if (typeof closeMs === "number" && closeMs > 0) {
      pw.startCloseTimer(closeMs);
    }
    return pw;
  } catch (err) {
    logDebug(`ProgressWindow 不可用，将回退到 alert：${err}`);
    return null;
  }
}

/** 非阻塞结果提示：优先 ProgressWindow，不可用时回退 alert。 */
function showResultNotice(headline, lines, closeMs) {
  const pw = createProgressWindow(headline, lines, closeMs);
  if (pw) {
    return;
  }
  const text = [headline].concat(lines || []).join("\n");
  notifyFallback(text);
}

/** 首次启动时补全默认端口偏好，便于用户在配置编辑器中直接看到。 */
function ensureDefaultPortPref() {
  try {
    if (Zotero.Prefs && typeof Zotero.Prefs.get === "function") {
      const existing = Zotero.Prefs.get(PREF_PORT, true);
      if (existing === undefined && typeof Zotero.Prefs.set === "function") {
        Zotero.Prefs.set(PREF_PORT, DEFAULT_PORT, true);
      }
    }
  } catch (err) {
    logDebug(`初始化端口偏好失败（已忽略）：${err}`);
  }
}

/** 读取端口偏好（有效整数范围 1024–65535，缺省 23160）。 */
function resolvePort() {
  try {
    const raw =
      Zotero.Prefs && typeof Zotero.Prefs.get === "function"
        ? Zotero.Prefs.get(PREF_PORT, true)
        : undefined;
    const value = Number(raw);
    if (Number.isInteger(value) && value >= 1024 && value <= 65535) {
      return value;
    }
  } catch (_err) {
    // 使用默认端口
  }
  return DEFAULT_PORT;
}

/** 读取当前选中条目（无面板上下文时返回空数组）。 */
function selectedItems() {
  try {
    const pane = Zotero.getActiveZoteroPane();
    const items = pane && pane.getSelectedItems ? pane.getSelectedItems() : [];
    return Array.isArray(items) ? items : [];
  } catch (_err) {
    return [];
  }
}

/**
 * 归一化右键/选中条目：
 * - 若选中子附件或子笔记，上溯至其父常规条目并按 item.id 去重；
 * - 独立 PDF 附件（无父条目）保留自身；
 * - 无父条目的独立笔记/批注跳过（避免发送无标题无效条目）。
 */
function normalizeItems(rawItems) {
  const result = [];
  const seen = new Set();

  for (const raw of rawItems || []) {
    if (!raw) {
      continue;
    }
    let target = raw;
    const isRegular =
      typeof raw.isRegularItem === "function" ? raw.isRegularItem() : true;
    if (!isRegular) {
      if (raw.parentItem) {
        target = raw.parentItem;
      } else {
        const isAttachment =
          typeof raw.isAttachment === "function" && raw.isAttachment();
        if (!isAttachment) {
          continue;
        }
      }
    }
    const key = target.id !== undefined ? String(target.id) : target;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(target);
  }
  return result;
}

/** 从 MenuManager context 或当前活动面板解析目标条目列表。 */
function resolveTargetItems(context) {
  const raw =
    context && Array.isArray(context.items) && context.items.length > 0
      ? context.items
      : selectedItems();
  return normalizeItems(raw);
}

/** 创作者格式化为 "Family, Given"（无 Given 时仅 Family）。 */
function formatCreators(creators) {
  if (!Array.isArray(creators)) {
    return [];
  }
  return creators
    .map((creator) => {
      if (!creator) {
        return "";
      }
      const family = (creator.lastName || "").trim();
      const given = (creator.firstName || "").trim();
      if (family && given) {
        return `${family}, ${given}`;
      }
      return family || given || (creator.creatorType || "");
    })
    .filter((name) => name !== "");
}

/** 提取条目标签字符串数组。 */
function collectTags(item) {
  try {
    const tags = item.getTags ? item.getTags() : [];
    return (tags || [])
      .map((entry) => (typeof entry === "string" ? entry : entry && entry.tag))
      .filter((tag) => typeof tag === "string" && tag.trim() !== "")
      .map((tag) => tag.trim());
  } catch (_err) {
    return [];
  }
}

/** 读取单个附件的本地 PDF 路径（仅返回真实存在的本地 PDF 文件）。 */
async function getAttachmentPdfPath(attachment) {
  try {
    if (
      !attachment ||
      typeof attachment.isFileAttachment !== "function" ||
      !attachment.isFileAttachment()
    ) {
      return null;
    }
    const path =
      typeof attachment.getFilePathAsync === "function"
        ? await attachment.getFilePathAsync()
        : typeof attachment.getFilePath === "function"
          ? await attachment.getFilePath()
          : null;
    if (typeof path !== "string" || path.trim() === "") {
      return null;
    }
    const isPdf =
      (typeof attachment.isPDFAttachment === "function" &&
        attachment.isPDFAttachment()) ||
      attachment.attachmentContentType === "application/pdf" ||
      /\.pdf$/i.test(path);
    if (!isPdf) {
      return null;
    }
    if (typeof attachment.fileExists === "function") {
      const exists = await attachment.fileExists();
      if (!exists) {
        logDebug(`跳过尚未下载到本地的 PDF 附件：${path}`);
        return null;
      }
    }
    return path;
  } catch (err) {
    logDebug(`读取附件 PDF 路径失败（已跳过）：${err}`);
    return null;
  }
}

/** 查找条目关联的第一个本地 PDF 附件路径（无则返回 null）。 */
async function findPdfPath(item) {
  try {
    if (typeof item.isAttachment === "function" && item.isAttachment()) {
      return await getAttachmentPdfPath(item);
    }
    const attachmentIds = item.getAttachments ? item.getAttachments() : [];
    for (const id of attachmentIds || []) {
      const attachment = Zotero.Items.get(id);
      const pdfPath = await getAttachmentPdfPath(attachment);
      if (pdfPath) {
        return pdfPath;
      }
    }
  } catch (_err) {
    // 附件读取失败不阻断元数据导入
  }
  return null;
}

/** 安全提取独立文件名（去除 .pdf 后缀），作为独立 PDF 附件无 title 时的兜底标题。 */
function stripPdfExtension(name) {
  return String(name || "")
    .trim()
    .replace(/\.pdf$/i, "");
}

/** 收集单条目导入 payload（对齐 QYNote `ZoteroImportPayload`）。 */
async function collectPayload(item) {
  const getField = (name) => {
    try {
      return item.getField ? item.getField(name) || "" : "";
    } catch (_err) {
      return "";
    }
  };
  const creators = (() => {
    try {
      return item.getCreators ? item.getCreators() : [];
    } catch (_err) {
      return [];
    }
  })();

  const pdfPath = await findPdfPath(item);
  let title = String(getField("title") || "").trim();
  if (!title && typeof item.isAttachment === "function" && item.isAttachment()) {
    const baseName =
      item.attachmentFilename ||
      (pdfPath ? pdfPath.replace(/\\/g, "/").split("/").pop() : "");
    title = stripPdfExtension(baseName);
  }

  return {
    item: {
      title,
      selectUri: item.libraryID === Zotero.Libraries.userLibraryID
        ? `zotero://select/library/items/${item.key}`
        : `zotero://select/groups/${Zotero.Groups.getGroupIDFromLibraryID(item.libraryID)}/items/${item.key}`,
      itemType: Zotero.ItemTypes.getName(item.itemTypeID) || "",
      publication: String(getField("publicationTitle") || getField("bookTitle") || "").trim(),
      url: String(getField("url") || "").trim(),
      creators: formatCreators(creators),
      date: String(getField("date") || "").trim(),
      abstractNote: String(getField("abstractNote") || "").trim(),
      doi: String(getField("DOI") || "").trim(),
      tags: collectTags(item),
    },
    pdfPath,
  };
}

/** 解析 QYNote 错误响应文本，优先提取 JSON `.message`。 */
function extractErrorMessage(status, text) {
  let message = text || "";
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.message === "string" && parsed.message.trim()) {
      message = parsed.message.trim();
    }
  } catch (_err) {
    // 非 JSON 响应按原样展示
  }
  return `QYNote 返回 ${status}${message ? `：${message}` : ""}`;
}

/** 发送单条目到 QYNote 本地接收服务。 */
async function postImport(payload) {
  const port = resolvePort();
  const url = `http://127.0.0.1:${port}${IMPORT_PATH}`;
  const body = JSON.stringify(payload);
  const connectionError = () =>
    new Error(
      `无法连接 QYNote（127.0.0.1:${port}），请确认 QYNote 已运行并在「设置 → 集成」中开启本地接收服务。`,
    );

  if (Zotero.HTTP && typeof Zotero.HTTP.request === "function") {
    let xhr;
    try {
      xhr = await Zotero.HTTP.request("POST", url, {
        headers: { "Content-Type": "application/json" },
        body,
        timeout: 15000,
        successCodes: false,
      });
    } catch (err) {
      if (err && typeof err.status === "number" && err.status > 0) {
        const errText =
          err.xmlhttp && typeof err.xmlhttp.responseText === "string"
            ? err.xmlhttp.responseText
            : err.message || "";
        throw new Error(extractErrorMessage(err.status, errText));
      }
      throw connectionError();
    }
    const status = typeof xhr.status === "number" ? xhr.status : 0;
    const text = typeof xhr.responseText === "string" ? xhr.responseText : "";
    if (status === 0) {
      throw connectionError();
    }
    if (status < 200 || status >= 300) {
      throw new Error(extractErrorMessage(status, text));
    }
    return text;
  }

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
  } catch (_err) {
    throw connectionError();
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(extractErrorMessage(response.status, text));
  }
  return text;
}

/** 菜单命令处理：逐条导入并汇总结果。 */
async function onImportCommand(items) {
  const targets = normalizeItems(
    Array.isArray(items) && items.length > 0 ? items : selectedItems(),
  );
  if (!targets.length) {
    showResultNotice("QYNote 导入", ["请先在 Zotero 中选中至少一个文献条目。"], 4000);
    return;
  }

  const pendingWin = createProgressWindow("QYNote 导入", [
    `正在发送 ${targets.length} 条文献到 QYNote…`,
  ]);

  let ok = 0;
  const failures = [];
  for (const item of targets) {
    try {
      const payload = await collectPayload(item);
      if (!payload.item.title) {
        failures.push("(无标题)：条目缺少标题");
        continue;
      }
      await postImport(payload);
      ok += 1;
    } catch (err) {
      failures.push(err && err.message ? err.message : String(err));
    }
  }

  if (pendingWin && typeof pendingWin.close === "function") {
    try {
      pendingWin.close();
    } catch (_err) {
      // 忽略关闭异常
    }
  }

  if (failures.length > 0) {
    const lines = [`成功 ${ok} 条，失败 ${failures.length} 条。`].concat(
      failures.slice(0, 5),
    );
    showResultNotice("QYNote 导入结果", lines, 8000);
  } else {
    showResultNotice("QYNote 导入完成", [`已成功导入 ${ok} 条到 QYNote。`], 4000);
  }
}

/** 向主窗口注入 Fluent 本地化文件（菜单标签）。 */
function injectFTL(win) {
  try {
    if (
      win &&
      win.MozXULElement &&
      typeof win.MozXULElement.insertFTLIfNeeded === "function"
    ) {
      win.MozXULElement.insertFTLIfNeeded(FTL_FILE);
    }
  } catch (err) {
    logDebug(`注入 FTL 失败（已忽略）：${err}`);
  }
}

/** 从主窗口移除 Fluent 本地化链接。 */
function removeFTL(win) {
  try {
    const doc = win && win.document;
    if (!doc) {
      return;
    }
    const link = doc.querySelector(`link[href="${FTL_FILE}"]`);
    if (link && link.parentNode) {
      link.parentNode.removeChild(link);
    }
  } catch (_err) {
    // 忽略清理异常
  }
}

/** Zotero 7 兜底：向窗口 `#zotero-itemmenu` 注入 XUL menuitem。 */
function addDomMenuToWindow(win) {
  try {
    const doc = win && win.document;
    if (!doc) {
      return;
    }
    const menu = doc.getElementById("zotero-itemmenu");
    if (!menu || doc.getElementById(DOM_MENU_ITEM_ID)) {
      return;
    }
    const menuItem =
      typeof doc.createXULElement === "function"
        ? doc.createXULElement("menuitem")
        : doc.createElement("menuitem");
    menuItem.id = DOM_MENU_ITEM_ID;
    menuItem.setAttribute("data-l10n-id", MENU_L10N_ID);
    menuItem.setAttribute("label", FALLBACK_LABEL);
    menuItem.addEventListener("command", () => {
      void onImportCommand(selectedItems());
    });
    menu.appendChild(menuItem);
  } catch (err) {
    logDebug(`DOM 菜单注入失败：${err}`);
  }
}

/** Zotero 7 兜底：移除窗口注入的 menuitem。 */
function removeDomMenuFromWindow(win) {
  try {
    const doc = win && win.document;
    if (!doc) {
      return;
    }
    const existing = doc.getElementById(DOM_MENU_ITEM_ID);
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }
  } catch (_err) {
    // 忽略清理异常
  }
}

/**
 * Zotero 8 / 9 / 10 官方 Plugin API：`Zotero.MenuManager.registerMenu`。
 * target "main/library/item" = 主窗口文献库条目右键菜单。
 */
function registerWithMenuManager() {
  try {
    const manager = Zotero.MenuManager;
    if (!manager || typeof manager.registerMenu !== "function") {
      return false;
    }
    registeredMenuId = manager.registerMenu({
      menuID: MENU_ID,
      pluginID: pluginId,
      target: "main/library/item",
      menus: [
        {
          menuType: "menuitem",
          l10nID: MENU_L10N_ID,
          onShowing: function (_event, context) {
            try {
              const items = resolveTargetItems(context);
              const visible = items.length > 0;
              if (context && typeof context.setVisible === "function") {
                context.setVisible(visible);
              } else if (context && context.menuElem) {
                context.menuElem.hidden = !visible;
              }
              if (
                context &&
                context.menuElem &&
                !context.menuElem.getAttribute("label")
              ) {
                context.menuElem.setAttribute("label", FALLBACK_LABEL);
              }
            } catch (err) {
              logDebug(`onShowing 异常：${err}`);
            }
          },
          onCommand: function (_event, context) {
            void onImportCommand(resolveTargetItems(context));
          },
        },
      ],
    });
    return Boolean(registeredMenuId);
  } catch (err) {
    logDebug(`MenuManager 注册失败：${err}`);
    return false;
  }
}

function install() {}

async function startup({ id } = {}) {
  pluginId = id || DEFAULT_PLUGIN_ID;
  if (Zotero.initializationPromise) {
    await Zotero.initializationPromise;
  }
  ensureDefaultPortPref();

  for (const win of getMainWindows()) {
    injectFTL(win);
  }

  usingMenuManager = registerWithMenuManager();
  if (usingMenuManager) {
    logDebug("启动完成：已通过 Zotero.MenuManager 注册右键菜单");
    return;
  }

  for (const win of getMainWindows()) {
    addDomMenuToWindow(win);
  }
  logDebug("启动完成：已通过 #zotero-itemmenu DOM 注入注册右键菜单");
}

function onMainWindowLoad({ window } = {}) {
  if (!window) {
    return;
  }
  injectFTL(window);
  if (!usingMenuManager) {
    addDomMenuToWindow(window);
  }
}

function onMainWindowUnload({ window } = {}) {
  if (!window) {
    return;
  }
  removeDomMenuFromWindow(window);
  removeFTL(window);
}

function shutdown() {
  if (
    registeredMenuId &&
    Zotero.MenuManager &&
    typeof Zotero.MenuManager.unregisterMenu === "function"
  ) {
    try {
      Zotero.MenuManager.unregisterMenu(registeredMenuId);
    } catch (err) {
      logDebug(`MenuManager 注销失败（已忽略）：${err}`);
    }
  }
  registeredMenuId = null;
  usingMenuManager = false;

  for (const win of getMainWindows()) {
    removeDomMenuFromWindow(win);
    removeFTL(win);
  }
}

function uninstall() {}

this.install = install;
this.startup = startup;
this.onMainWindowLoad = onMainWindowLoad;
this.onMainWindowUnload = onMainWindowUnload;
this.shutdown = shutdown;
this.uninstall = uninstall;
