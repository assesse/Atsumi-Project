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
    Local,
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
#[serde(deny_unknown_fields)]
pub(crate) struct SceneScore {
    pub(crate) scene: usize,
    pub(crate) comparable: bool,
    pub(crate) a: u8,
    pub(crate) b: u8,
}

/// Compare the same set of readable scenes. Comparing sums avoids rounding
/// away a one-point difference in one of two samples.
pub(crate) fn score_choice(scores: &[SceneScore], expected: usize) -> Option<Choice> {
    use std::cmp::Ordering;
    if !(1..=2).contains(&expected) || scores.len() != expected {
        return None;
    }
    let mut delta = 0_i32;
    let mut any = false;
    for (i, score) in scores.iter().enumerate() {
        if score.scene != i + 1 || score.a > 100 || score.b > 100 {
            return None;
        }
        if !score.comparable {
            if score.a != 0 || score.b != 0 {
                return None;
            }
            continue;
        }
        if score.a == 0 && score.b == 0 {
            return None;
        }
        any = true;
        delta += i32::from(score.a) - i32::from(score.b);
    }
    if !any {
        return Some(Choice::Unsure);
    }
    Some(match delta.cmp(&0) {
        Ordering::Greater => Choice::Existing,
        Ordering::Less => Choice::Incoming,
        Ordering::Equal => Choice::Tie,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Verdict {
    pub(crate) samples: Vec<(u32, u32)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) scores: Option<Vec<SceneScore>>,
    pub(crate) choice: Choice,
    pub(crate) confidence: u8,
    pub(crate) reason: String,
    pub(crate) model: String,
    pub(crate) tokens: Option<u64>,
}

impl Verdict {
    // Only legacy, inconclusive comparisons need scores in a later selected
    // batch. A failed response has confidence zero and is never requeued.
    pub(crate) fn needs_scores(&self) -> bool {
        self.scores.is_none()
            && (1..=100).contains(&self.confidence)
            && (self.choice == Choice::Unsure || self.confidence < 85)
    }

    pub(crate) fn verified_choice(&self) -> Option<Choice> {
        if self.confidence > 100 {
            return None;
        }
        match &self.scores {
            Some(scores) => score_choice(scores, self.samples.len()).filter(|&c| c == self.choice),
            None if self.confidence >= 85 => Some(self.choice),
            None => None,
        }
    }
}
