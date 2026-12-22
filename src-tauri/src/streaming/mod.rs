pub mod browser;
pub(crate) mod browser_compat;
pub mod browser_extension;
#[cfg(test)]
mod browser_ipc_tests;
pub mod browser_merge;
pub mod browser_store;
mod browser_video_ads;
pub mod chat;
pub mod chat_assets;
pub mod chat_store;
pub mod commands;
pub mod model;
pub mod original_player;
pub mod provider;
pub mod replay;
pub mod replay_assets;
pub(crate) mod relay_ingress;
pub(crate) mod relay_hls;
pub(crate) mod relay_status;
pub(crate) mod startup;
mod viewer_metrics;

impl From<model::StreamError> for crate::interface::ApiError {
    fn from(error: model::StreamError) -> Self {
        Self {
            code: error.code,
            message: error.message,
            retryable: error.retryable,
            action: Some(if error.retryable {
                crate::interface::ApiAction::Retry
            } else {
                crate::interface::ApiAction::None
            }),
            details: None,
        }
    }
}
