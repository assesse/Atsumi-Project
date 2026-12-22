//! A manual review pair is the unit of approval and publication. A request
//! group is only a transport unit. Never publish a partial classification.
use super::{
    audit::Exchange,
    evidence::{Evidence, DIFFERENCE_EDGE},
    provider,
    throttle::Failure,
    Cache, Category, Error, Finding, OverlapAi, Pair, Preset, Scope,
};
use crate::thumbnail::CancellationToken;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

impl OverlapAi {
    pub(super) fn compare_groups(
        &self,
        model: &Preset,
        pair: &Pair,
        evidence: &Evidence,
        cache: &Cache,
        cancel: &CancellationToken,
        stop: &impl Fn() -> bool,
        send: &mut impl FnMut(Value, &mut Exchange) -> Result<Value, Failure>,
    ) -> Result<Option<Finding>, Error> {
        let key = pair.key();
        let mut pages = Vec::with_capacity(evidence.len());
        let mut tokens: Option<u64> = None;
        for index in 0..evidence.count() {
            if stop() {
                return Ok(None);
            }
            let positions = evidence.positions(index);
            let recipe = serde_json::to_vec(&(
                "scene-v1",
                model.id,
                DIFFERENCE_EDGE,
                index,
                evidence.count(),
                evidence.hints(index),
                &positions,
            ))
            .map_err(|_| super::INTERNAL)?;
            let batch_key = format!("{:x}", Sha256::digest(recipe));
            let cached = if evidence.count() > 1 {
                cache.load_batch(&key, &batch_key)?.filter(|f| {
                    f.ai && f.model.as_deref() == Some(model.id)
                        && f.readability.is_none()
                        && f.pages
                            .iter()
                            .map(|p| (p.side, p.number))
                            .eq(positions.iter().copied())
                })
            } else {
                None
            };
            let finding = if let Some(f) = cached {
                f
            } else {
                let Some(batch) = self.load_batch(evidence, index, cancel) else {
                    if !stop() && self.current(Scope::Manual, pair)? && self.unchanged(evidence) {
                        let reason = if index == 0 {
                            "원본 또는 페이지 대응 정보를 검증할 수 없어 전송하지 않았습니다."
                        } else {
                            "남은 원본을 검증할 수 없어 전송을 멈췄습니다. 완료한 묶음은 재시도할 때 재사용합니다."
                        };
                        cache.save(pair, &Finding::local(Category::Unavailable, reason))?;
                        self.lock()?.progress.skipped += 1;
                    }
                    return Ok(None);
                };
                let Some((log, response)) =
                    self.send_approved(model, pair, &batch, cache, stop, send)?
                else {
                    return Ok(None);
                };
                let (finding, validation) =
                    provider::parse_checked(model, &response, &batch.images);
                log.finish(
                    &response,
                    validation,
                    json!({"category":finding.category,"reason":finding.reason,
                    "group":index+1,"groups":evidence.count(),"candidates":evidence.hints(index)}),
                );
                if let Some(used) = finding.tokens {
                    let mut state = self.lock()?;
                    state.progress.tokens = state.progress.tokens.saturating_add(used);
                }
                if evidence.count() > 1
                    && !finding.pages.is_empty()
                    && self.current(Scope::Manual, pair)?
                    && self.batch_unchanged(&batch)
                {
                    cache.save_batch(&key, &batch_key, &finding)?;
                }
                finding
            };
            if let Some(used) = finding.tokens {
                tokens = Some(tokens.unwrap_or_default().saturating_add(used));
            }
            if finding.pages.is_empty() {
                // A refusal or invalid reply stops subsequent requests and
                // suppresses every earlier observation in this pair.
                return Ok(Some(Finding { tokens, ..finding }));
            }
            pages.extend(finding.pages);
        }
        if pages.len() != evidence.len() {
            return Err(super::INTERNAL);
        }
        pages.sort_by_key(|p| (p.side, p.number));
        Ok(Some(provider::summarize(model, pages, tokens)))
    }
}
