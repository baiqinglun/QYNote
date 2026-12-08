//! 流程管道域模型（迁移 v9 `pipelines` / `pipeline_runs`）。
//!
//! serde 全部 `rename_all = "camelCase"`，与前端 `src/lib/types.ts` 对齐；
//! `PipelineStep` 为 tagged enum（`tag = "type"`），JSON 形态示例：
//!
//! ```json
//! [
//!   { "type": "save-resource", "category": "document" },
//!   { "type": "pdf-extract" },
//!   { "type": "ai-template", "templateFileName": "读书笔记.md", "extraInstruction": "要点式" },
//!   { "type": "create-note", "kind": "long", "tags": ["读书"] }
//! ]
//! ```

use serde::{Deserialize, Serialize};

use crate::jobs::model::PeriodSources;
use crate::notes::model::NoteKind;
use crate::resources::model::ResourceCategory;

/// 步骤类型字面量（进度事件 `stepType` 与错误提示共用）。
pub const STEP_SAVE_RESOURCE: &str = "save-resource";
pub const STEP_PDF_EXTRACT: &str = "pdf-extract";
pub const STEP_AI_TEMPLATE: &str = "ai-template";
pub const STEP_CREATE_NOTE: &str = "create-note";
pub const STEP_COLLECT_PERIOD: &str = "collect-period";
pub const STEP_WRITE_DIARY: &str = "write-diary";

/// 运行来源（迁移 v16 `pipeline_runs.source` 列；管道运行的触发方）。
pub const RUN_SOURCE_MANUAL: &str = "manual";
pub const RUN_SOURCE_ZOTERO: &str = "zotero";
pub const RUN_SOURCE_SCHEDULED: &str = "scheduled";

/// 管道步骤（design.md §1）：四类 tagged enum，`tag = "type"`。
/// serde rename 需字面量（常量仅用于代码内引用，二者一致性由单测守护）；
/// 容器级 rename_all 不作用到 struct variant 字段，每个 variant 单独声明 camelCase。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum PipelineStep {
    /// 原件存入资料库（category 缺省按扩展名自动归纳，pdf → document）。
    #[serde(rename = "save-resource", rename_all = "camelCase")]
    SaveResource {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        category: Option<ResourceCategory>,
    },
    /// PDF 提取文本（仅文本层；扫描件该文件失败）。
    #[serde(rename = "pdf-extract")]
    PdfExtract,
    /// 文本 + 笔记模板 → LLM 按模板结构填充为 markdown。
    #[serde(rename = "ai-template", rename_all = "camelCase")]
    AiTemplate {
        /// 模板磁盘文件名（含 `.md`，来自 `templates_list` 的 fileName）。
        template_file_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extra_instruction: Option<String>,
    },
    /// 内容 → 笔记（标题 = 文件名去扩展名；tags = 步骤 tags ∪ 模板 tags 去重）。
    #[serde(rename = "create-note", rename_all = "camelCase")]
    CreateNote {
        kind: NoteKind,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        tags: Vec<String>,
    },
    /// 收集时段内容（任务 12-07 R3）：定时/运行对话框注入的时间窗内的
    /// 日记 / 已完成待办 / 笔记动态 → 合成 Markdown（ai-template 的输入）。
    /// 必须为管道第一步；`sources` 缺省全 true。
    #[serde(rename = "collect-period", rename_all = "camelCase")]
    CollectPeriod {
        #[serde(default)]
        sources: PeriodSources,
    },
    /// 写入日记（任务 12-07 R4）：上游 ai-template 产物写入目标日记的
    /// `## {heading}` 小节（存在则整节替换，否则文末追加）；前置必须有
    /// ai-template。目标日取 PeriodContext.diaryTargetDate。
    #[serde(rename = "write-diary", rename_all = "camelCase")]
    WriteDiary {
        /// 小节标题（缺省「AI 归纳」）。
        #[serde(default = "default_write_diary_heading")]
        heading: String,
    },
}

/// write-diary 的缺省小节标题（serde default）。
fn default_write_diary_heading() -> String {
    "AI 归纳".to_string()
}

impl PipelineStep {
    /// 步骤类型字面量（进度事件 `stepType`）。
    pub fn step_type(&self) -> &'static str {
        match self {
            PipelineStep::SaveResource { .. } => STEP_SAVE_RESOURCE,
            PipelineStep::PdfExtract => STEP_PDF_EXTRACT,
            PipelineStep::AiTemplate { .. } => STEP_AI_TEMPLATE,
            PipelineStep::CreateNote { .. } => STEP_CREATE_NOTE,
            PipelineStep::CollectPeriod { .. } => STEP_COLLECT_PERIOD,
            PipelineStep::WriteDiary { .. } => STEP_WRITE_DIARY,
        }
    }

    /// 是否产生内容（create-note 的内容来源，design.md §3.3）。
    pub(crate) fn produces_content(&self) -> bool {
        matches!(
            self,
            PipelineStep::PdfExtract | PipelineStep::AiTemplate { .. }
        )
    }
}

/// 管道定义（`pipelines` 行的 IPC 形态，`steps_json` 存取）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineDef {
    pub id: String,
    pub name: String,
    pub steps: Vec<PipelineStep>,
    pub updated_at: String,
}

/// `pipeline_save` 入参：`id` 空 = 新建（自动生成 uuid，名称冲突自动 `-2` 去重）；
/// 有值 = 更新该管道（名称与他人冲突时同样自动 `-2`）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavePipelineInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub steps: Vec<PipelineStep>,
}

/// `pipeline_runs` 行的 IPC 形态（`summary_json` 解析为结构化数组）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineRunRecord {
    pub id: String,
    /// 管道已删除时为 `None`（无外键，历史仍列）。
    pub pipeline_id: Option<String>,
    /// 快照名（管道删除后历史仍可读）。
    pub pipeline_name: String,
    /// running | done | aborted | failed
    pub status: String,
    pub total_files: i64,
    pub ok_files: i64,
    pub summary: Vec<RunSummaryItem>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
}

/// 运行历史中每文件结果（`summary_json` 元素，camelCase）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummaryItem {
    pub file_name: String,
    pub ok: bool,
    #[serde(default)]
    pub note_ids: Vec<String>,
    #[serde(default)]
    pub error: String,
}

/// `pipeline_delete` 返回：不存在时 `deleted = false`（幂等）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub deleted: bool,
}

/// `pipeline_run` 可选时间窗入参（design §9.4）：管道含 `collect-period`
/// 时，前端以时间窗替代文件选择（手动运行定时型管道）。手动运行不带
/// 调度语义：`diary_target_date` = windowEndDate（手动日报语义），
/// `report_title` = None（合成作业名「时段内容」，避免误建周报标题）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunPeriodInput {
    /// 本地自然日窗口起（含头，`YYYY-MM-DD`）。
    pub window_start_date: String,
    /// 本地自然日窗口止（含尾，`YYYY-MM-DD`）。
    pub window_end_date: String,
    /// 来源开关（缺省全 true，与 collect-period 步骤配置取交集生效）。
    #[serde(default)]
    pub sources: crate::jobs::model::PeriodSources,
}

/// `pipeline_run` 返回：后台运行 id（进度经 `pipeline://progress` 事件推送）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStarted {
    pub run_id: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn step_type_constants_match_serde_tags() {
        // serde rename 需字面量，此处守护常量与字面量一致
        assert_eq!(STEP_SAVE_RESOURCE, "save-resource");
        assert_eq!(STEP_PDF_EXTRACT, "pdf-extract");
        assert_eq!(STEP_AI_TEMPLATE, "ai-template");
        assert_eq!(STEP_CREATE_NOTE, "create-note");
        assert_eq!(STEP_COLLECT_PERIOD, "collect-period");
        assert_eq!(STEP_WRITE_DIARY, "write-diary");
        let steps = vec![
            PipelineStep::SaveResource { category: None },
            PipelineStep::PdfExtract,
            PipelineStep::AiTemplate {
                template_file_name: "t.md".to_string(),
                extra_instruction: None,
            },
            PipelineStep::CreateNote {
                kind: NoteKind::Card,
                tags: vec![],
            },
            PipelineStep::CollectPeriod {
                sources: Default::default(),
            },
            PipelineStep::WriteDiary {
                heading: "AI 归纳".to_string(),
            },
        ];
        for (step, constant) in steps.iter().zip([
            STEP_SAVE_RESOURCE,
            STEP_PDF_EXTRACT,
            STEP_AI_TEMPLATE,
            STEP_CREATE_NOTE,
            STEP_COLLECT_PERIOD,
            STEP_WRITE_DIARY,
        ]) {
            assert_eq!(step.step_type(), constant);
        }
    }

    #[test]
    fn steps_serialize_with_type_tag_and_camel_case() {
        let steps = vec![
            PipelineStep::SaveResource {
                category: Some(ResourceCategory::Document),
            },
            PipelineStep::PdfExtract,
            PipelineStep::AiTemplate {
                template_file_name: "读书笔记.md".to_string(),
                extra_instruction: Some("要点式".to_string()),
            },
            PipelineStep::CreateNote {
                kind: NoteKind::Long,
                tags: vec!["读书".to_string()],
            },
        ];
        let json = serde_json::to_value(&steps).unwrap();
        assert_eq!(json[0]["type"], "save-resource");
        assert_eq!(json[0]["category"], "document");
        assert_eq!(json[1]["type"], "pdf-extract");
        assert_eq!(json[2]["type"], "ai-template");
        assert_eq!(json[2]["templateFileName"], "读书笔记.md");
        assert_eq!(json[2]["extraInstruction"], "要点式");
        assert_eq!(json[3]["type"], "create-note");
        assert_eq!(json[3]["kind"], "long");
        assert_eq!(json[3]["tags"], serde_json::json!(["读书"]));
        // 缺省参数省略
        assert!(json[1].get("category").is_none());
        assert!(json[3].get("extraInstruction").is_none());
    }

    #[test]
    fn steps_deserialize_tolerates_omitted_optionals() {
        let steps: Vec<PipelineStep> = serde_json::from_str(
            r#"[
                {"type":"save-resource"},
                {"type":"pdf-extract"},
                {"type":"ai-template","templateFileName":"t.md"},
                {"type":"create-note","kind":"card"}
            ]"#,
        )
        .unwrap();
        assert_eq!(
            steps,
            vec![
                PipelineStep::SaveResource { category: None },
                PipelineStep::PdfExtract,
                PipelineStep::AiTemplate {
                    template_file_name: "t.md".to_string(),
                    extra_instruction: None,
                },
                PipelineStep::CreateNote {
                    kind: NoteKind::Card,
                    tags: vec![],
                },
            ]
        );
        // 非法 type 拒绝
        assert!(serde_json::from_str::<Vec<PipelineStep>>(r#"[{"type":"ocr"}]"#).is_err());
    }

    #[test]
    fn period_steps_serialize_with_defaults_and_roundtrip() {
        // collect-period：sources 缺省全 true；write-diary：heading 缺省「AI 归纳」
        let steps: Vec<PipelineStep> = serde_json::from_str(
            r#"[
                {"type":"collect-period"},
                {"type":"write-diary"}
            ]"#,
        )
        .unwrap();
        assert_eq!(steps[0].step_type(), STEP_COLLECT_PERIOD);
        assert_eq!(steps[1].step_type(), STEP_WRITE_DIARY);
        let PipelineStep::CollectPeriod { sources } = &steps[0] else {
            panic!("collect-period variant");
        };
        assert_eq!(*sources, crate::jobs::model::PeriodSources::default());
        let PipelineStep::WriteDiary { heading } = &steps[1] else {
            panic!("write-diary variant");
        };
        assert_eq!(heading, "AI 归纳", "heading serde default");

        // 显式字段序列化为 camelCase 且 tag 正确
        let explicit = vec![
            PipelineStep::CollectPeriod {
                sources: crate::jobs::model::PeriodSources {
                    diary: true,
                    todos: false,
                    notes: true,
                },
            },
            PipelineStep::WriteDiary {
                heading: "本周小结".to_string(),
            },
        ];
        let json = serde_json::to_value(&explicit).unwrap();
        assert_eq!(json[0]["type"], "collect-period");
        assert_eq!(json[0]["sources"]["todos"], false);
        assert_eq!(json[1]["type"], "write-diary");
        assert_eq!(json[1]["heading"], "本周小结");

        // 非法 sources 键由 PeriodSources 自身的 serde 拒绝是不成立的（bool 宽松），
        // 但 tag 路径必须严格
        assert!(
            serde_json::from_str::<PipelineStep>(r#"{"type":"write-diary","heading":""}"#).is_ok(),
            "空 heading 允许（由 validate/执行层决定语义）"
        );
    }

    #[test]
    fn run_record_roundtrips_through_json() {
        let record = PipelineRunRecord {
            id: "r1".to_string(),
            pipeline_id: None,
            pipeline_name: "快照".to_string(),
            status: "done".to_string(),
            total_files: 2,
            ok_files: 1,
            summary: vec![
                RunSummaryItem {
                    file_name: "a.pdf".to_string(),
                    ok: true,
                    note_ids: vec!["n1".to_string()],
                    error: String::new(),
                },
                RunSummaryItem {
                    file_name: "b.pdf".to_string(),
                    ok: false,
                    note_ids: vec![],
                    error: "无可提取文本（扫描件不支持）".to_string(),
                },
            ],
            created_at: "c".to_string(),
            finished_at: Some("f".to_string()),
        };
        let json = serde_json::to_string(&record).unwrap();
        assert!(json.contains("\"pipelineName\""));
        assert!(json.contains("\"noteIds\""));
        let back: PipelineRunRecord = serde_json::from_str(&json).unwrap();
        assert_eq!(back, record);
    }
}
