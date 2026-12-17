//! Stored, schema-checked observations shared by the AI cache and read-only
//! review snapshots. They are never accepted as a merge or removal instruction.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Category {
    Review,
    Variant,
    Exclusive,
    Extra,
    Same,
    Aligned,
    Waiting,
    Unavailable,
    Over,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Observation {
    pub(crate) side: char,
    pub(crate) number: u32,
    pub(crate) peer: Option<u32>,
    pub(crate) category: Category,
    pub(crate) confidence: u8,
    pub(crate) reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Finding {
    pub(crate) category: Category,
    pub(crate) reason: String,
    pub(crate) ai: bool,
    #[serde(default)]
    pub(crate) model: Option<String>,
    pub(crate) tokens: Option<u64>,
    pub(crate) pages: Vec<Observation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) readability: Option<Verdict>,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Choice {
    Existing,
    Incoming,
    Tie,
    Unsure,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Verdict {
    pub(crate) samples: Vec<(u32, u32)>,
    pub(crate) choice: Choice,
    pub(crate) confidence: u8,
    pub(crate) reason: String,
    pub(crate) model: String,
    pub(crate) tokens: Option<u64>,
}
