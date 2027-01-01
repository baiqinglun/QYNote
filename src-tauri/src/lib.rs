//! Tauri 应用入口：Builder、managed state、setup（读配置/建目录 → 迁移 → 恢复）。

mod ai;
mod canvas;
mod commands;
mod diary;
mod drawio;
mod error;
mod excallibs;
mod flowcharts;
mod jobs;
mod knowledge;
mod mcp;
mod notes;
mod picgo;
mod pipeline;
mod resources;
mod sketches;
mod storage;
mod sync;
mod templates;
mod todos;
mod zotero;

use std::sync::{Arc, Mutex};

use tauri::Manager;

use ai::agent::AbortRegistry;
use notes::model::RecoveryReport;
use pipeline::executor::PipelineRunGuard;
use resources::preview_server::ResourcePreviewServerState;
use storage::library::{LibraryRuntime, LibraryState};
use sync::engine::SyncRunGuard;

/// 启动恢复结果，供 `get_recovery_report` 查询（design.md §6）。
pub struct RecoveryState(pub Mutex<RecoveryReport>);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            // 默认库根：app_data_dir()/QYNote，可由 qynote-config.json 覆盖
            let data_dir = app.path().app_data_dir()?;
            let (mut runtime, report) = LibraryRuntime::init(&data_dir)?;
            // AI 记忆目录惰性初始化（打开库即可见模板；失败不阻断启动）
            if let Err(err) = ai::memory::ensure_dir(&runtime.paths.ai_memory_dir) {
                log::warn!("初始化 AI 记忆目录失败（已忽略）: {err}");
            }
            // 流程图目录惰性初始化（失败不阻断启动）
            if let Err(err) = flowcharts::store::ensure_dir(&runtime.paths.flowcharts_dir) {
                log::warn!("初始化流程图目录失败（已忽略）: {err}");
            }
            // 笔记模板目录惰性初始化（失败不阻断启动）
            if let Err(err) = templates::store::ensure_dir(&runtime.paths.templates_dir) {
                log::warn!("初始化笔记模板目录失败（已忽略）: {err}");
            }
            // 手绘白板目录惰性初始化（失败不阻断启动）
            if let Err(err) = sketches::store::ensure_dir(&runtime.paths.sketches_dir) {
                log::warn!("初始化手绘目录失败（已忽略）: {err}");
            }
            // 日记目录惰性初始化（失败不阻断启动）
            if let Err(err) = diary::store::ensure_dir(&runtime.paths.diary_dir) {
                log::warn!("初始化日记目录失败（已忽略）: {err}");
            }
            // 待办目录惰性初始化（失败不阻断启动）
            if let Err(err) = todos::store::ensure_dir(&runtime.paths.todos_dir) {
                log::warn!("初始化待办目录失败（已忽略）: {err}");
            }
            // DrawIO 图目录惰性初始化（失败不阻断启动）
            if let Err(err) = drawio::store::ensure_dir(&runtime.paths.drawio_dir) {
                log::warn!("初始化 DrawIO 目录失败（已忽略）: {err}");
            }
            // 旧格式网页资源自愈（V1 过渡期 `web-<uuid>` 无载体文件行 → 补 `<id>.web`；失败不阻断启动）
            match resources::service::heal_legacy_web_resources(
                &mut runtime.conn,
                &runtime.paths.resources_dir,
            ) {
                Ok(0) => {}
                Ok(count) => log::info!("已自愈 {count} 条旧格式网页资源（补写载体文件）"),
                Err(err) => log::warn!("网页资源自愈失败（已忽略）: {err}"),
            }

            app.manage(LibraryState(Mutex::new(runtime)));
            app.manage(RecoveryState(Mutex::new(report)));
            app.manage(AbortRegistry::new());
            app.manage(SyncRunGuard::new());
            commands::backup::spawn_daily(app.handle().clone());
            app.manage(PipelineRunGuard::new());
            // Zotero 本地接收服务状态（生命周期独立于库锁，绑定失败仅记状态不影响启动）
            app.manage(zotero::localserver::LocalServerState::new());
            // Excalidraw 素材市场 catalog 内存缓存（惰性拉取，应用启动不联网）
            app.manage(excallibs::catalog::CatalogCache::new());
            // 启用 Zotero 服务时随应用启动监听（PRD D3：应用启动即起）
            {
                let config = {
                    let library = app.state::<LibraryState>();
                    // 先把结果落到局部变量：match 临时值（锁守卫）随语句结束释放，
                    // 避免守卫活到块末尾与 library 的析构顺序冲突
                    let loaded = match library.0.lock() {
                        Ok(runtime) => Some(zotero::config::load_zotero_config(&runtime.conn)),
                        Err(_) => {
                            log::warn!("Zotero 服务启动检查失败：库状态不可用");
                            None
                        }
                    };
                    loaded.unwrap_or_default()
                };
                if config.enabled {
                    let handle = app.handle().clone();
                    let server = app.state::<zotero::localserver::LocalServerState>();
                    let handler = commands::zotero::import_handler(&handle);
                    if let Err(err) =
                        zotero::localserver::start_server(&server, config.port, handler)
                    {
                        log::warn!("Zotero 本地接收服务启动失败（应用不受影响）: {err}");
                    }
                }
            }
            // MCP 服务状态（生命周期独立于库锁，绑定失败仅记状态不影响启动）
            app.manage(mcp::server::McpServerState::new());
            // 启用 MCP 服务时随应用启动监听（PRD D1：默认关，开启即起）
            {
                let config = {
                    let library = app.state::<LibraryState>();
                    let loaded = match library.0.lock() {
                        Ok(runtime) => Some(mcp::config::load_mcp_config(&runtime.conn)),
                        Err(_) => {
                            log::warn!("MCP 服务启动检查失败：库状态不可用");
                            None
                        }
                    };
                    loaded.unwrap_or_default()
                };
                if config.enabled {
                    let handle = app.handle().clone();
                    let server = app.state::<mcp::server::McpServerState>();
                    let handler = commands::mcp::rpc_handler(&handle);
                    if let Err(err) = mcp::server::start_server(&server, config.port, handler) {
                        log::warn!("MCP 服务启动失败（应用不受影响）: {err}");
                    }
                }
            }
            // 定时自动同步（读取配置周期检查；应用启动不自动跑，等首个定时周期）
            sync::engine::spawn_auto_sync(app.handle().clone());
            // 管道定时调度（任务 12-07）：30s 轮询到期调度并自动运行管道
            //（无头运行，不依赖前端窗口；错过触发走补跑策略）
            jobs::engine::spawn_scheduler(app.handle().clone());

            // 资料库本地流式预览服务（支持任意大小 PDF Range 预览与超大图片加载；启动失败不阻断应用）
            let preview_server = ResourcePreviewServerState::new();
            let preview_app = app.handle().clone();
            if let Err(err) = preview_server.start(Arc::new(move |id| {
                let state = preview_app.state::<LibraryState>();
                let rt = state
                    .0
                    .lock()
                    .map_err(|_| crate::error::AppError::Storage("数据库连接不可用".to_string()))?;
                resources::service::resolve_resource_file_info(
                    &rt.conn,
                    &rt.paths.resources_dir,
                    id,
                )
            })) {
                log::warn!("资料预览服务启动失败（小文件将自动回退内嵌预览）: {err}");
            }
            app.manage(preview_server);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::ai::get_ai_config,
            commands::ai::save_ai_config,
            commands::ai::test_ai_connection,
            commands::ai::ai_agent_start,
            commands::ai::ai_agent_abort,
            commands::ai::ai_chat_save,
            commands::ai::ai_chat_list,
            commands::ai::ai_chat_get,
            commands::ai::ai_memory_read,
            commands::ai::ai_memory_consolidate,
            commands::ai::open_ai_memory_dir,
            commands::ai::get_ai_memory_enabled,
            commands::ai::set_ai_memory_enabled,
            commands::library::get_library_info,
            commands::library::pick_library_folder,
            commands::library::set_library_folder,
            commands::library::reset_library_folder,
            commands::library::open_library_folder,
            commands::fonts::list_system_fonts,
            commands::notes::create_note,
            commands::notes::import_notes,
            commands::notes::list_notes,
            commands::notes::list_note_cards,
            commands::notes::get_note,
            commands::notes::save_note,
            commands::drafts::store_draft,
            commands::drafts::list_drafts,
            commands::drafts::export_draft,
            commands::backup::backup_list,
            commands::backup::backup_create,
            commands::backup::backup_restore,
            commands::history::list_deleted_notes,
            commands::history::restore_deleted_note,
            commands::history::list_note_snapshots,
            commands::history::get_note_snapshot,
            commands::notes::delete_note,
            commands::notes::get_recovery_report,
            commands::notes::list_note_links,
            commands::notes::get_note_changelog,
            commands::notes::update_revision_summary,
            commands::notes::open_note_changelog,
            commands::notes::reveal_note_changelog,
            commands::notes::list_tags,
            commands::notes::list_tags_with_count,
            commands::notes::create_tag,
            commands::notes::rename_tag,
            commands::notes::delete_tag,
            commands::notes::list_property_keys,
            commands::pipeline::pipelines_list,
            commands::pipeline::pipeline_save,
            commands::pipeline::pipeline_delete,
            commands::pipeline::pipeline_run,
            commands::pipeline::pipeline_abort,
            commands::pipeline::pipeline_runs_list,
            commands::schedule::schedules_list,
            commands::schedule::schedule_save,
            commands::schedule::schedule_delete,
            commands::schedule::trigger_runs_list,
            commands::canvas::canvas_get,
            commands::canvas::canvas_create_item,
            commands::canvas::canvas_upsert_items,
            commands::canvas::canvas_delete_items,
            commands::canvas::canvas_strokes_get,
            commands::canvas::canvas_save_strokes,
            commands::canvas::canvas_delete_strokes,
            commands::canvas::canvas_list,
            commands::canvas::canvas_create,
            commands::canvas::canvas_rename,
            commands::canvas::canvas_update_meta,
            commands::canvas::canvas_delete,
            commands::flowcharts::flowcharts_list,
            commands::flowcharts::flowcharts_get,
            commands::flowcharts::flowcharts_save,
            commands::flowcharts::flowcharts_create,
            commands::flowcharts::flowcharts_delete,
            commands::flowcharts::flowcharts_rename,
            commands::flowcharts::flowcharts_update_meta,
            commands::sketches::sketches_list,
            commands::sketches::sketches_get,
            commands::sketches::sketches_save,
            commands::sketches::sketches_create,
            commands::sketches::sketches_delete,
            commands::sketches::sketches_rename,
            commands::sketches::sketches_update_meta,
            commands::drawio::drawio_list,
            commands::drawio::drawio_get,
            commands::drawio::drawio_save,
            commands::drawio::drawio_delete,
            commands::drawio::drawio_rename,
            commands::drawio::drawio_meta_save,
            commands::diary::diary_list,
            commands::diary::diary_get,
            commands::diary::diary_save,
            commands::diary::diary_delete,
            commands::diary::diary_templates_list,
            commands::diary::diary_templates_save,
            commands::diary::diary_templates_rename,
            commands::diary::diary_templates_delete,
            commands::todos::todos_list,
            commands::todos::todos_upsert,
            commands::todos::todos_delete,
            commands::excallibs::excallibs_search,
            commands::excallibs::excallibs_download,
            commands::excallibs::excallibs_list,
            commands::excallibs::excallibs_get,
            commands::excallibs::excallibs_delete,
            commands::templates::templates_list,
            commands::templates::templates_upsert,
            commands::templates::templates_delete,
            commands::ai::ai_prompt_templates_list,
            commands::ai::ai_prompt_templates_save,
            commands::ai::ai_prompt_templates_delete,
            commands::resources::add_resource,
            commands::resources::add_resource_from_path,
            commands::resources::pick_resource_files,
            commands::resources::list_resources,
            commands::resources::update_resource,
            commands::resources::delete_resource,
            commands::resources::resource_reference_counts,
            commands::resources::delete_unreferenced_resource,
            commands::resources::read_resource_preview,
            commands::resources::open_resource,
            commands::resources::open_external_link,
            commands::resources::reveal_resource,
            commands::resources::list_resource_backlinks,
            commands::resources::add_web_resource,
            commands::resources::update_web_resource,
            commands::resources::fetch_web_page_title,
            commands::sync::get_sync_config,
            commands::sync::save_sync_config,
            commands::sync::test_sync_connection,
            commands::sync::sync_now,
            commands::sync::get_sync_status,
            commands::zotero::get_zotero_config,
            commands::zotero::save_zotero_config,
            commands::mcp::get_mcp_config,
            commands::mcp::save_mcp_config,
            commands::picgo::get_picgo_config,
            commands::picgo::save_picgo_config,
            commands::picgo::upload_picgo_image,
            commands::picgo::test_picgo_connection,
            commands::filters::get_saved_filters,
            commands::filters::save_saved_filters,
        ])
        .run(tauri::generate_context!())
        .expect("QYNote 启动失败");
}
