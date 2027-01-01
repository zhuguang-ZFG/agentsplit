use agentsplit_protocol::ErrorResponse;
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub body: Box<ErrorResponse>,
}
pub type ApiResult<T> = Result<T, ApiError>;
impl ApiError {
    pub fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            body: Box::new(ErrorResponse::new(code, message)),
        }
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(400, "INVALID_ARGUMENTS", message)
    }
    pub(crate) fn bad_request(message: impl Into<String>) -> Self {
        let mut error = Self::invalid(message);
        error.body.code = None;
        error
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(500, "INTERNAL_ERROR", message)
    }
    pub(crate) fn method_not_allowed(allowed: &str) -> Self {
        let mut error = Self::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法");
        error.body.allowed = Some(allowed.to_owned());
        error
    }
    pub fn not_found() -> Self {
        Self::new(404, "NOT_FOUND", "资源不存在")
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(self.body)).into_response()
    }
}
impl std::fmt::Display for ApiError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.body.error.fmt(formatter)
    }
}
impl std::error::Error for ApiError {}
impl From<agentsplit_persistence::StoreError> for ApiError {
    fn from(error: agentsplit_persistence::StoreError) -> Self {
        Self::new(error.status, error.code, error.to_string())
    }
}
impl From<agentsplit_terminal::TerminalError> for ApiError {
    fn from(error: agentsplit_terminal::TerminalError) -> Self {
        Self::new(error.status, error.code, error.message)
    }
}
impl From<agentsplit_projects::ProjectError> for ApiError {
    fn from(error: agentsplit_projects::ProjectError) -> Self {
        let mut api = Self::new(error.status, error.code, error.message);
        api.body.details = error.details;
        api
    }
}
impl From<std::io::Error> for ApiError {
    fn from(error: std::io::Error) -> Self {
        Self::new(500, "IO_ERROR", error.to_string())
    }
}
impl From<tokio::task::JoinError> for ApiError {
    fn from(error: tokio::task::JoinError) -> Self {
        Self::new(500, "WORKER_ERROR", error.to_string())
    }
}
