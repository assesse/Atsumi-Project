//! Automatic analysis is opt-in at download time. Neither a restart nor
//! reopening the panel grants permission for historical manual reviews.
use super::{catalog::Preview, usage, CancellationToken, Error, Options, OverlapAi, Plan};
use rusqlite::{params, Connection};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};

const STORAGE: Error = "자동 분석 대기 목록을 저장하거나 읽지 못했습니다.";
const STALE: Error = "분석 대상이 바뀌었습니다. 예상액을 다시 확인해 주세요.";
pub(super) type Queue = HashMap<String, Option<HashSet<String>>>;

fn exists(db: &Connection) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table'
        AND name='hitomi_ai_pending')",
        [],
        |row| row.get(0),
    )
}

// Both functions run inside the caller's write transaction. Keep older libraries
// readable and store only opaque review IDs and selected evidence fingerprints.
pub(crate) fn enqueue_review(db: &Connection, id: &str) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS hitomi_ai_pending (
        review_id TEXT PRIMARY KEY REFERENCES download_overlap_reviews(review_id) ON DELETE CASCADE,
        selection TEXT
    ) STRICT;",
    )?;
    db.execute("INSERT INTO hitomi_ai_pending(review_id) VALUES(?1)", [id])?;
    Ok(())
}

pub(crate) fn revoke_reviews(db: &Connection) -> rusqlite::Result<()> {
    if exists(db)? {
        db.execute("DELETE FROM hitomi_ai_pending", [])?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Decision {
    pub token: String,
    pub approve: bool,
}

pub(super) struct Quote {
    token: String,
    model: &'static str,
    budget: u64,
    amount: f64,
    pending: Queue,
    selected: Queue,
}

pub(super) enum Start {
    Idle,
    Ask { token: String, usd: f64 },
    Run(Plan, CancellationToken),
}

fn selection(plan: &Plan) -> Queue {
    let mut selected = Queue::new();
    for pair in &plan.pairs {
        selected
            .entry(pair.review.clone())
            .or_default()
            .get_or_insert_with(HashSet::new)
            .insert(pair.key());
    }
    selected
}

fn estimate(plan: &Plan, preview: &Preview) -> f64 {
    let size = super::evidence::BATCH_IMAGES as u32;
    let mut amount = 0.0;
    for pair in &plan.pairs {
        let samples = if pair.samples.is_empty() {
            let n = pair.count();
            amount += (n / size) as f64 * usage::estimate(plan.model, &preview.usage, size, false);
            amount += usage::estimate(plan.model, &preview.usage, n % size, false);
            plan.reading_reserve
                .get(&pair.candidate)
                .map_or(0, Vec::len)
        } else {
            pair.samples.len()
        };
        amount += usage::estimate(plan.model, &preview.reading_usage, samples as u32 * 2, true);
    }
    amount / 1_000_000.0
}

impl OverlapAi {
    pub(super) fn queued_downloads(&self) -> Result<Queue, Error> {
        let db = self.repository.read_connection().map_err(|_| STORAGE)?;
        let mut queue = Queue::new();
        if exists(&db).map_err(|_| STORAGE)? {
            let mut stmt = db
                .prepare("SELECT review_id,selection FROM hitomi_ai_pending")
                .map_err(|_| STORAGE)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
                })
                .map_err(|_| STORAGE)?;
            for row in rows {
                let (id, value) = row.map_err(|_| STORAGE)?;
                queue.insert(
                    id,
                    value
                        .map(|v| serde_json::from_str(&v))
                        .transpose()
                        .map_err(|_| STORAGE)?,
                );
            }
        }
        Ok(queue)
    }

    // Discard only this snapshot. A download completing during a quote or
    // during an API request must stay eligible for the next independent batch.
    fn save_selection(&self, pending: &Queue, selected: &Queue) -> Result<(), Error> {
        if pending.is_empty() {
            return Ok(());
        }
        let mut db = self.repository.connection().map_err(|_| STORAGE)?;
        let tx = db.transaction().map_err(|_| STORAGE)?;
        for id in pending.keys() {
            if let Some(Some(keys)) = selected.get(id) {
                let value = serde_json::to_string(keys).map_err(|_| STORAGE)?;
                if tx
                    .execute(
                        "UPDATE hitomi_ai_pending SET selection=?1 WHERE review_id=?2",
                        params![value, id],
                    )
                    .map_err(|_| STORAGE)?
                    != 1
                {
                    return Err(STALE);
                }
            } else {
                tx.execute("DELETE FROM hitomi_ai_pending WHERE review_id=?1", [id])
                    .map_err(|_| STORAGE)?;
            }
        }
        tx.commit().map_err(|_| STORAGE)
    }

    // Stopping one worker is distinct from opting out of automatic analysis.
    // Keep reviews that arrived while this worker was running.
    pub(super) fn stop_active(&self, state: &mut super::State) -> Result<(), Error> {
        if state.progress.running {
            state.cancel.cancel();
            state.progress.stopping = true;
            let mut pending = self.queued_downloads()?;
            pending.retain(|id, _| state.active_reviews.contains(id));
            self.save_selection(&pending, &Queue::new())?;
        }
        Ok(())
    }

    fn cancel_downloads(&self, state: &mut super::State) -> Result<(), Error> {
        state.quote = None;
        state.deferred.clear();
        if state.automatic && state.progress.running {
            state.cancel.cancel();
            state.progress.stopping = true;
        }
        let db = self.repository.connection().map_err(|_| STORAGE)?;
        revoke_reviews(&db).map_err(|_| STORAGE)
    }

    pub(super) fn begin_downloads(
        &self,
        options: Option<Options>,
        decision: Option<Decision>,
    ) -> Result<Start, Error> {
        let Some(options) = options else {
            let mut state = self.lock()?;
            self.cancel_downloads(&mut state)?;
            return Ok(Start::Idle);
        };
        if !self.automatic_allowed() {
            return Ok(Start::Idle);
        }
        let mut pending = self.queued_downloads()?;
        let authorized = {
            let mut state = self.lock()?;
            if state.progress.running && decision.as_ref().is_none_or(|reply| reply.approve) {
                return Ok(Start::Idle);
            }
            pending.retain(|id, _| !state.deferred.contains(id));
            if let Some(reply) = decision {
                if state.quote.as_ref().is_none_or(|q| q.token != reply.token) {
                    return Err(STALE);
                }
                let quoted = state.quote.take().ok_or(STALE)?;
                if !reply.approve {
                    self.save_selection(&quoted.pending, &Queue::new())?;
                    return Ok(Start::Idle);
                }
                Some(quoted)
            } else {
                None
            }
        };
        if pending.is_empty() {
            self.lock()?.quote = None;
            return Ok(Start::Idle);
        }
        let budget = options.images;
        let (preview, plan) = self.build_preview(options, None, 1, false, Some(&pending))?;
        let selected = selection(&plan);
        let mut state = self.lock()?;
        if state.progress.running || !self.automatic_allowed() {
            return Ok(Start::Idle);
        }
        if plan.pairs.is_empty() {
            state.quote = None;
            self.save_selection(&pending, &selected)?;
            return Ok(Start::Idle);
        }
        if !preview.key_saved {
            state.quote = None;
            return Err("API 키를 저장하면 새 판본의 자동 분석을 이어갑니다.");
        }
        let amount = estimate(&plan, &preview);
        let matches = |q: &Quote| {
            q.model == plan.model.id
                && q.budget == budget
                && q.pending == pending
                && q.selected == selected
                && q.amount == amount
        };
        if (amount > 1.0 || authorized.is_some()) && !authorized.as_ref().is_some_and(matches) {
            if let Some(q) = state.quote.as_ref().filter(|q| matches(q)) {
                return Ok(Start::Ask {
                    token: q.token.clone(),
                    usd: q.amount,
                });
            }
            let token = plan.token.clone();
            state.quote = Some(Quote {
                token: token.clone(),
                model: plan.model.id,
                budget,
                amount,
                pending,
                selected,
            });
            return Ok(Start::Ask { token, usd: amount });
        }
        // A restart may finish the selected work but cannot spend a second
        // budget on the remaining prefix of the original download queue.
        self.save_selection(&pending, &selected)?;
        state.quote = None;
        let (plan, cancel) = Self::activate(&mut state, plan, true);
        Ok(Start::Run(plan, cancel))
    }

    pub(super) fn settle_downloads(&self, ids: &[String], success: bool) -> Result<(), Error> {
        if success {
            let pending = ids.iter().cloned().map(|id| (id, None)).collect();
            self.save_selection(&pending, &Queue::new())
        } else {
            // Avoid an immediate retry cycle on the worker's own completion event.
            self.lock()?.deferred.extend(ids.iter().cloned());
            Ok(())
        }
    }
}
