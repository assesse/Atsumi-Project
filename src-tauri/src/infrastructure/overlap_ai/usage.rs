//! Persist only numeric observations, separated by model and image recipe.
//! Historical totals cannot recover an input/output split.
use super::{
    models::{Preset, Provider},
    Cache,
};
use rusqlite::params;
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub(super) struct Usage {
    images: u32,
    calls: u64,
    input: u64,
    output: u64,
}

// Same buckets, fallback and rates as the manual analysis slider. Sum in
// millionths of a dollar before applying the strict greater-than threshold.
pub(super) fn estimate(model: &Preset, usage: &[Usage], size: u32, reading: bool) -> f64 {
    if size == 0 {
        return 0.0;
    }
    let (input, output) = if let Some(u) = usage.iter().find(|u| u.images == size && u.calls > 0) {
        (u.input as f64 / u.calls as f64, u.output as f64 / u.calls as f64)
    } else if reading {
        (300.0 + (model.reading_image_tokens as f64 + 15.0) * size as f64, 55.0)
    } else {
        (450.0 + (model.image_tokens as f64 + 15.0) * size as f64, 5.0 + 40.0 * size as f64)
    };
    input * model.input_rate + output * model.output_rate
}

pub(super) fn split(provider: Provider, response: &Value) -> Option<(u64, u64)> {
    let u = &response["usage"];
    let count = |name: &str| u[name].as_u64();
    let (input, output) = match provider {
        Provider::OpenAI => (count("prompt_tokens")?, count("completion_tokens")?),
        Provider::Google => {
            let input = count("total_input_tokens")?;
            let output = count("total_output_tokens")?;
            // Some revisions fold thinking into output. Never count it twice.
            let all = output.checked_add(count("total_thought_tokens").unwrap_or(0))?;
            let output = if count("total_tokens").is_some_and(|n| n.saturating_sub(input) < all) {
                output
            } else {
                all
            };
            (input, output)
        }
        Provider::Anthropic => {
            let input = count("input_tokens")?
                .checked_add(count("cache_creation_input_tokens").unwrap_or(0))?
                .checked_add(count("cache_read_input_tokens").unwrap_or(0))?;
            (input, count("output_tokens")?)
        }
    };
    (input > 0
        && output > 0
        && input
            .checked_add(output)
            .is_some_and(|n| n <= i64::MAX as u64))
    .then_some((input, output))
}

impl Cache {
    pub(super) fn track_usage(
        &self,
        model: &Preset,
        reading: bool,
        images: usize,
        response: &Value,
    ) {
        let Some((input, output)) = split(model.provider, response) else {
            return;
        };
        // Never let a metrics write prevent saving a paid decision.
        if self
            .0
            .execute(
                "INSERT INTO usage_by_size(model,reading,edge,images,calls,input,output)
            VALUES(?1,?2,?3,?4,1,?5,?6) ON CONFLICT(model,reading,edge,images)
            DO UPDATE SET calls=calls+1,input=input+excluded.input,output=output+excluded.output",
                params![
                    model.id,
                    reading,
                    super::evidence::edge(reading),
                    images,
                    input,
                    output
                ],
            )
            .is_err()
        {
            tracing::warn!("Could not update local AI usage estimates");
        }
    }
    pub(super) fn usage_for(&self, model: &Preset, reading: bool) -> Vec<Usage> {
        let query = || -> rusqlite::Result<Vec<Usage>> {
            let mut st = self.0.prepare(
                "SELECT images,calls,input,output FROM usage_by_size
                WHERE model=?1 AND reading=?2 AND edge=?3 ORDER BY images",
            )?;
            let rows = st.query_map(
                params![model.id, reading, super::evidence::edge(reading)],
                |r| {
                    Ok(Usage {
                        images: r.get(0)?,
                        calls: r.get(1)?,
                        input: r.get(2)?,
                        output: r.get(3)?,
                    })
                },
            )?;
            rows.collect()
        };
        query().unwrap_or_default()
    }
}
