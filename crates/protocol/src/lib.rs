//! Wire contracts shared by the native service and its clients.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const PROTOCOL_VERSION: u32 = 1;
pub const WS_PROTOCOL_VERSION: u32 = 2;
pub const SERVER_EVENTS: &[&str] = &[
    "hello",
    "sync",
    "presence",
    "replay",
    "output",
    "pane",
    "pane-removed",
    "pane-reset",
    "clipboard-write",
    "clipboard-read",
    "error",
    "input-rejected",
];
pub const CLIENT_EVENTS: &[&str] = &["attach", "input", "resize", "ping", "hello"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ErrorResponse {
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed: Option<String>,
}

impl ErrorResponse {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            error: message.into(),
            code: Some(code.into()),
            details: None,
            allowed: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    InvalidArguments,
    NotFound,
    MethodNotAllowed,
    InsufficientScope,
    PatchConflict,
    VerifyCommandForbidden,
    PlanSchema,
    PlanInvalid,
    PlanNotApproved,
    GoalNotFound,
    RunNotFound,
    RunConflict,
    DecisionNotFound,
    DecisionClosed,
    MemorySecret,
    StoreVersion,
}

impl ErrorCode {
    pub const ALL: &[Self] = &[
        Self::InvalidArguments,
        Self::NotFound,
        Self::MethodNotAllowed,
        Self::InsufficientScope,
        Self::PatchConflict,
        Self::VerifyCommandForbidden,
        Self::PlanSchema,
        Self::PlanInvalid,
        Self::PlanNotApproved,
        Self::GoalNotFound,
        Self::RunNotFound,
        Self::RunConflict,
        Self::DecisionNotFound,
        Self::DecisionClosed,
        Self::MemorySecret,
        Self::StoreVersion,
    ];

    pub const fn status(self) -> u16 {
        match self {
            Self::NotFound | Self::GoalNotFound | Self::RunNotFound | Self::DecisionNotFound => 404,
            Self::MethodNotAllowed => 405,
            Self::InsufficientScope => 403,
            Self::PatchConflict
            | Self::PlanNotApproved
            | Self::RunConflict
            | Self::DecisionClosed
            | Self::StoreVersion => 409,
            Self::PlanInvalid => 422,
            _ => 400,
        }
    }

    pub const fn message(self) -> &'static str {
        match self {
            Self::InvalidArguments => "参数无效",
            Self::NotFound => "资源不存在",
            Self::MethodNotAllowed => "不支持的请求方法",
            Self::InsufficientScope => "令牌权限不足",
            Self::PatchConflict => "补丁上下文不匹配，无法安全应用",
            Self::VerifyCommandForbidden => "验证命令包含不允许的操作",
            Self::PlanSchema => "计划格式无效",
            Self::PlanInvalid => "计划未通过校验",
            Self::PlanNotApproved => "计划尚未批准",
            Self::GoalNotFound => "目标不存在",
            Self::RunNotFound => "运行实例不存在",
            Self::RunConflict => "运行状态不允许该操作",
            Self::DecisionNotFound => "决策不存在",
            Self::DecisionClosed => "决策已处理",
            Self::MemorySecret => "记忆内容疑似包含密钥或凭据，已拒绝",
            Self::StoreVersion => "数据版本不兼容",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub service: String,
    pub protocol_version: u32,
}

impl Default for HealthResponse {
    fn default() -> Self {
        Self {
            ok: true,
            service: "agentsplit".into(),
            protocol_version: PROTOCOL_VERSION,
        }
    }
}

/// Preserve the legacy wire shape, including clipboard replies and heartbeat payloads.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum ClientMessage {
    Attach {
        #[serde(default)]
        seqs: BTreeMap<String, u64>,
    },
    Input {
        #[serde(rename = "paneId")]
        pane_id: String,
        data: String,
        #[serde(
            rename = "processGeneration",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        process_generation: Option<u64>,
    },
    Resize {
        #[serde(rename = "paneId")]
        pane_id: String,
        cols: u16,
        rows: u16,
    },
    Ping {
        #[serde(default)]
        t: Value,
    },
    Hello {
        #[serde(rename = "wsProtocolVersion")]
        ws_protocol_version: u32,
        #[serde(default)]
        capabilities: Vec<String>,
    },
    ClipboardReply {
        #[serde(rename = "paneId")]
        pane_id: String,
        text: String,
        #[serde(default)]
        selection: Option<String>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn identifiers_match_frozen_legacy_protocol() {
        let baseline: Value =
            serde_json::from_str(include_str!("../../../docs/rewrite/r0/ws-protocol.json"))
                .unwrap();
        assert_eq!(baseline["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(baseline["wsProtocolVersion"], WS_PROTOCOL_VERSION);
        assert_eq!(baseline["serverEvents"], json!(SERVER_EVENTS));
        assert_eq!(baseline["clientEvents"], json!(CLIENT_EVENTS));
        assert_eq!(
            baseline["errorCodes"].as_object().unwrap().len(),
            ErrorCode::ALL.len()
        );
        for code in ErrorCode::ALL {
            let key = serde_json::to_value(code).unwrap();
            let entry = &baseline["errorCodes"][key.as_str().unwrap()];
            assert_eq!(entry["status"], code.status());
            assert_eq!(entry["message"], code.message());
        }
    }

    #[test]
    fn legacy_client_messages_round_trip() {
        for raw in [
            json!({"type":"attach","seqs":{"p1":42}}),
            json!({"type":"input","paneId":"p1","data":"你好\r","processGeneration":3}),
            json!({"type":"resize","paneId":"p1","cols":120,"rows":40}),
            json!({"type":"ping","t":12345}),
            json!({"type":"hello","wsProtocolVersion":2,"capabilities":["replay"]}),
            json!({"type":"clipboard-reply","paneId":"p1","text":"copied","selection":"c"}),
        ] {
            let message: ClientMessage = serde_json::from_value(raw.clone()).unwrap();
            assert_eq!(serde_json::to_value(message).unwrap(), raw);
        }
    }

    #[test]
    fn reject_invalid_message_types_and_dimensions() {
        for raw in [
            json!({"type":"resize","paneId":"p1","cols":-1,"rows":24}),
            json!({"type":"resize","paneId":"p1","cols":80.5,"rows":24}),
            json!({"type":"input","paneId":12,"data":"test"}),
            json!({"type":"unknown"}),
        ] {
            assert!(serde_json::from_value::<ClientMessage>(raw).is_err());
        }
    }
}
