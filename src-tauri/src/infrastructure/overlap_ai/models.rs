//! Fixed first-party endpoints only. A model ID owns its protocol, credentials
//! and billing hint. Never accept an endpoint, price or vendor from the webview.
use super::Error;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub(super) enum Provider {
    OpenAI,
    Google,
    Anthropic,
}

impl Provider {
    pub fn endpoint(self) -> &'static str {
        match self {
            Self::OpenAI => "https://api.openai.com/v1/chat/completions",
            Self::Google => "https://generativelanguage.googleapis.com/v1beta/interactions",
            Self::Anthropic => "https://api.anthropic.com/v1/messages",
        }
    }

    pub fn key_id(self) -> &'static str {
        match self {
            Self::OpenAI => "openai",
            Self::Google => "google",
            Self::Anthropic => "anthropic",
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Preset {
    pub id: &'static str,
    pub provider: Provider,
    pub name: &'static str,
    pub tier: &'static str,
    // Standard USD / 1M tokens, small requests, 2026-12-16. Estimates only.
    pub input_rate: f64,
    pub output_rate: f64,
    // Approximate portrait-page budget at 512px or selected Gemini resolution.
    pub image_tokens: u32,
    // Per-request output allowance including reasoning, plus the page budget.
    pub output_base: usize,
    pub output_per_image: usize,
}

pub(super) const LEGACY_MODEL: &str = "gpt-5.4-mini";
pub(super) const MODELS: &[Preset] = &[
    Preset {
        id: "gpt-6-luna",
        provider: Provider::OpenAI,
        name: "GPT-6 Luna",
        tier: "가성비",
        input_rate: 0.10,
        output_rate: 0.50,
        image_tokens: 230,
        output_base: 128,
        output_per_image: 128,
    },
    Preset {
        id: "gpt-6.1-terra",
        provider: Provider::OpenAI,
        name: "GPT-6.1 Terra",
        tier: "정밀",
        input_rate: 1.0,
        output_rate: 5.0,
        image_tokens: 230,
        output_base: 128,
        output_per_image: 128,
    },
    Preset {
        id: LEGACY_MODEL,
        provider: Provider::OpenAI,
        name: "GPT-5.4 mini",
        tier: "기존",
        input_rate: 0.75,
        output_rate: 4.50,
        image_tokens: 230,
        output_base: 128,
        output_per_image: 128,
    },
    Preset {
        id: "gemini-3.5-flash-lite",
        provider: Provider::Google,
        name: "Gemini 3.5 Flash-Lite",
        tier: "가성비",
        input_rate: 0.30,
        output_rate: 2.50,
        image_tokens: 280,
        output_base: 384,
        output_per_image: 128,
    },
    Preset {
        id: "gemini-4-carbon",
        provider: Provider::Google,
        name: "Gemini 4 Carbon",
        tier: "정밀",
        input_rate: 4.0,
        output_rate: 20.0,
        image_tokens: 560,
        output_base: 1152,
        output_per_image: 128,
    },
    Preset {
        id: "claude-haiku-5-5",
        provider: Provider::Anthropic,
        name: "Claude Haiku 5.5",
        tier: "가성비",
        input_rate: 0.10,
        output_rate: 0.50,
        image_tokens: 250,
        output_base: 128,
        output_per_image: 128,
    },
    Preset {
        id: "claude-opus-5-5",
        provider: Provider::Anthropic,
        name: "Claude Opus 5.5",
        tier: "정밀",
        input_rate: 4.0,
        output_rate: 20.0,
        image_tokens: 250,
        output_base: 1152,
        output_per_image: 128,
    },
];

pub(super) fn preset(id: &str) -> Result<&'static Preset, Error> {
    MODELS
        .iter()
        .find(|m| m.id == id)
        .ok_or("목록에서 사용할 AI 모델을 선택하세요.")
}
