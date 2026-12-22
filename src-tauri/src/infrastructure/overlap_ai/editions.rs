//! Joint context for approved, related comparisons. Unique image numbers index
//! the payload. Verdict IDs index (pair, side, page), never global page numbers.
use super::{
    audit::Exchange,
    evidence::{Image, BATCH_IMAGES},
    provider,
    throttle::Failure,
    Cache, Category, Error, OverlapAi, Pair, Plan, Scope,
};
use crate::thumbnail::CancellationToken;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

fn endpoints(p: &Pair) -> [(i64, &str); 2] {
    [(p.a, &p.a_print), (p.b, &p.b_print)]
}

// Apply the existing limits to the original user selection. A group is capped
// on *logical* slots too, so repeated images cannot inflate the reply budget.
pub(super) fn blocks(pairs: &[Pair]) -> Vec<Vec<&Pair>> {
    let mut used = vec![false; pairs.len()];
    let mut out = vec![];
    let mut index: HashMap<_, Vec<usize>> = HashMap::new();
    for (i, p) in pairs.iter().enumerate() {
        if p.samples.is_empty() && p.count() > 0 && (p.count() as usize) < BATCH_IMAGES {
            for endpoint in endpoints(p) {
                index.entry(endpoint).or_default().push(i);
            }
        }
    }
    for (i, p) in pairs.iter().enumerate() {
        if used[i] {
            continue;
        }
        used[i] = true;
        let mut block = vec![p];
        let mut remaining = BATCH_IMAGES.saturating_sub(p.count() as usize);
        let mut seen = HashSet::new();
        let mut cursor = 0;
        while p.samples.is_empty() && cursor < block.len() && remaining > 0 {
            for endpoint in endpoints(block[cursor]) {
                if !seen.insert(endpoint) {
                    continue;
                }
                for &j in index.get(&endpoint).into_iter().flatten() {
                    let next = &pairs[j];
                    if used[j]
                        || next.count() as usize > remaining
                        || next.profile != p.profile
                        || next.policy != p.policy
                    {
                        continue;
                    }
                    if block.iter().any(|q| {
                        let a = endpoints(q);
                        let b = endpoints(next);
                        (a.contains(&b[0]) && a.contains(&b[1]))
                            || a.iter().any(|l| b.iter().any(|r| l.0 == r.0 && l.1 != r.1))
                    }) {
                        continue;
                    }
                    used[j] = true;
                    remaining -= next.count() as usize;
                    block.push(next);
                    if remaining == 0 {
                        break;
                    }
                }
            }
            cursor += 1;
        }
        out.push(block);
    }
    out
}

impl OverlapAi {
    /// False only before transmission, when the ordinary pair path must handle
    /// an expired, locally settled or unreadable member.
    pub(super) fn compare_editions(
        &self,
        plan: &Plan,
        pairs: &[&Pair],
        cache: &Cache,
        cancel: &CancellationToken,
        stop: &impl Fn() -> bool,
        send: &mut impl FnMut(Value, &mut Exchange) -> Result<Value, Failure>,
    ) -> Result<bool, Error> {
        let model = plan.model;
        let mut evidence = Vec::new();
        for p in pairs {
            if stop() {
                return Ok(true);
            }
            if cache.finished(p)? || !self.current(Scope::Manual, p)? {
                return Ok(false);
            }
            let Some(e) = self.prepare(p, cancel) else {
                return Ok(false);
            };
            if e.count() != 1 {
                return Ok(false);
            }
            evidence.push(e);
        }
        let mut photos: Vec<Image> = vec![];
        let mut slots = vec![];
        let mut owner = vec![];
        let mut photo_by_slot = vec![];
        let mut editions = Vec::new();
        let mut intro=String::from("전체 판본을 같이 살펴보고 아래 비교마다 지정한 판정 id만 한 번씩 출력한다. 각 판본의 공통 쪽은 생략했다.\n");
        let mut audit = vec![];
        for (i, (p, e)) in pairs.iter().zip(&evidence).enumerate() {
            // Read and encode each immutable edition page only on first use.
            let mut edition = |gallery| -> char {
                if !editions.contains(&gallery) {
                    editions.push(gallery);
                }
                char::from(b'K' + editions.iter().position(|&id| id == gallery).unwrap() as u8)
            };
            let a = edition(p.a);
            let b = edition(p.b);
            let start = slots.len() + 1;
            intro.push_str(&format!(
                "비교 {} (A={}판 {}쪽, B={}판 {}쪽) ",
                i + 1,
                a,
                p.matches + p.a_unique,
                b,
                p.matches + p.b_unique
            ));
            for (slot, (side, number)) in e.positions(0).into_iter().enumerate() {
                let label = if side == 'A' { a } else { b };
                slots.push(Image {
                    number,
                    side,
                    jpeg: vec![],
                });
                owner.push(i);
                let pos = if let Some(pos) = photos
                    .iter()
                    .position(|x| x.side == label && x.number == number)
                {
                    pos
                } else {
                    if stop() {
                        return Ok(true);
                    }
                    let Some(mut image) = self.read_slot(e, 0, slot, cancel) else {
                        return Ok(false);
                    };
                    image.side = label;
                    photos.push(image);
                    photos.len() - 1
                };
                photo_by_slot.push(pos);
                intro.push_str(&format!("판정 id {}=이미지 {}. ", slots.len(), pos + 1));
            }
            for hint in 0..e.hints(0) {
                let left = start + 2 * hint;
                intro.push_str(&format!("후보 {}↔{} (독립 확인). ", left, left + 1));
            }
            intro.push('\n');
            audit.push(json!({"a":p.a,"b":p.b,"revision":p.revision,"evidence":p.key(),"start":start,"end":slots.len()}));
        }
        let current = || -> Result<bool, Error> {
            for (p, e) in pairs.iter().zip(&evidence) {
                if !self.current(Scope::Manual, p)? || cache.finished(p)? || !self.unchanged(e) {
                    return Ok(false);
                }
            }
            Ok(true)
        };
        let Some((log, response)) = self.send_checked(
            model,
            pairs[0],
            &photos,
            pairs.len(),
            cache,
            stop,
            send,
            &current,
            || provider::editions_body(model, &photos, intro.clone(), slots.len()),
        )?
        else {
            return Ok(true);
        };
        let (mut complete, validation) = provider::parse_scoped(model, &response, &slots, &owner);
        let incomplete = complete.pages.is_empty();
        // A shared page cannot safely be dropped as an ad if another verdict
        // identifies story content. Do not extrapolate peers across comparisons.
        let mut disputed = HashSet::new();
        for (i, page) in complete.pages.iter().enumerate() {
            if page.category == Category::Extra
                && complete.pages.iter().enumerate().any(|(j, other)| {
                    photo_by_slot[i] == photo_by_slot[j] && other.category != Category::Extra
                })
            {
                disputed.insert(photo_by_slot[i]);
            }
        }
        for (i, page) in complete.pages.iter_mut().enumerate() {
            if disputed.contains(&photo_by_slot[i]) {
                page.category = Category::Review;
                page.peer = None;
                page.reason = "판본 간 페이지 용도 판정이 다릅니다.".into();
            }
        }
        log.finish(&response,validation,json!({"comparisons":audit,"editions":editions,"images":photos.len(),"disputed":disputed.len(),"complete":!incomplete}));
        let total = complete.tokens;
        if let Some(tokens) = total {
            let mut state = self.lock()?;
            state.progress.tokens = state.progress.tokens.saturating_add(tokens);
        }
        if current()? {
            let mut results = Vec::new();
            let mut offset = 0;
            for e in &evidence {
                let end = offset + e.len();
                // Count a joint response once; apportion its usage over the slots.
                let tokens = total.map(|t| {
                    ((t as u128 * end as u128) / (slots.len() as u128)
                        - (t as u128 * offset as u128) / (slots.len() as u128))
                        as u64
                });
                let finding = if incomplete {
                    super::Finding {
                        tokens,
                        ..complete.clone()
                    }
                } else {
                    let mut pages = complete.pages[offset..end].to_vec();
                    pages.sort_by_key(|p| (p.side, p.number));
                    provider::summarize(model, pages, tokens)
                };
                results.push(finding);
                offset = end;
            }
            cache.save_together(pairs.iter().copied().zip(&results))?;
            for pair in pairs {
                self.complete_comparison(plan, pair, cache, cancel, stop, send)?;
            }
        } else {
            self.lock()?.progress.skipped += pairs.len();
        }
        if incomplete {
            return Err(
                "다중 판본 응답이 불완전해 추가 전송을 멈췄습니다. 해당 묶음은 직접 확인하세요.",
            );
        }
        Ok(true)
    }
}
