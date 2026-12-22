//! Color evidence is keyed by the original SHA. No second pass at import and
//! no library-wide invalidation of perceptual hashes or saved AI decisions.
use crate::{
    application::{color_score, image_work_budget, needs_color_check},
    domain::{
        DownloadOverlapCandidate as Candidate, DownloadOverlapReview as Review,
        DownloadOverlapReviewState,
    },
    infrastructure::overlap_review_thumbnail::load_review_page,
    thumbnail::{OverlapReviewSide as Side, ThumbnailKey},
};
use rusqlite::{params, Connection};

pub(crate) const CACHE_DDL: &str = "CREATE TABLE IF NOT EXISTS overlap_color_v1 (
    digest TEXT PRIMARY KEY, score INTEGER NOT NULL CHECK(score BETWEEN 0 AND 100)
) WITHOUT ROWID";
pub(crate) const INSERT: &str =
    "INSERT OR IGNORE INTO overlap_color_v1(digest,score) VALUES(?1,?2)";

// Corresponding positions, never ordinal offsets between editions. First and last
// pages are often shared covers, colophons, ads or translator credits.
fn scenes(c: &Candidate, incoming: u32) -> Vec<(u32, u32)> {
    let mut v: Vec<_> = c
        .page_pairs
        .iter()
        .filter(|p| !p.low_information && !p.exact_sha256)
        .map(|p| (p.existing_source_page, p.incoming_source_page))
        .chain(c.ai_pairs.iter().copied())
        .filter(|&(a, b)| a > 1 && b > 1 && a < c.existing.page_count && b < incoming)
        .collect();
    v.sort_unstable();
    v.dedup();
    if v.len() > 3 {
        return [1, 3, 5].map(|i| v[i * v.len() / 6]).to_vec();
    }
    v
}

fn direction(scores: &[(u32, u32, u8, u8)]) -> Option<(bool, Vec<(u32, u32)>)> {
    for incoming in [true, false] {
        let hits: Vec<_> = scores
            .iter()
            .filter_map(|&(a, b, x, y)| {
                let (gray, color) = if incoming { (x, y) } else { (y, x) };
                (gray <= 1 && color >= 8).then_some((a, b))
            })
            .collect();
        if hits.len() >= 2 {
            return Some((incoming, hits));
        }
    }
    None
}

pub(crate) fn annotate(db: &Connection, review: &mut Review) {
    if review.state != DownloadOverlapReviewState::Pending
        || review.review_id.starts_with("completed-pair:")
    {
        return;
    }
    let Ok(mut stmt) = db.prepare_cached(
        "SELECT c.score FROM download_pages p
        LEFT JOIN overlap_color_v1 c ON c.digest=p.sha256
        WHERE p.entry_id=?1 AND p.source_page_number=?2 AND p.state='present' AND p.excluded=0",
    ) else {
        return;
    };
    let mut lookup = |id: &str, n: u32| {
        stmt.query_row(params![id, n], |r| r.get::<_, Option<u8>>(0))
            .ok()
            .flatten()
    };
    for c in review
        .candidates
        .iter_mut()
        .filter(|c| c.decision.is_none())
    {
        let pages = scenes(c, review.incoming.page_count);
        if pages.len() < 2 {
            continue;
        }
        let scores: Vec<_> = pages
            .iter()
            .filter_map(|&(a, b)| {
                Some((
                    a,
                    b,
                    lookup(&c.existing.entry_id, a)?,
                    lookup(&review.incoming.entry_id, b)?,
                ))
            })
            .collect();
        if let Some((incoming, hits)) = direction(&scores) {
            c.color_pending = false;
            c.color_incoming = Some(incoming);
            c.color_pages = hits;
            c.trusted_match = false;
            c.edition_choice = None;
            c.readability_sample.clear();
        } else {
            c.color_pending = scores.len() != pages.len();
        }
    }
}

impl super::OverlapAi {
    /// Resolve missing legacy samples only on inspection or before an otherwise
    /// eligible automatic action. Do not hold database locks while reading images.
    pub(crate) fn check_colors(&self, review: &mut Review, inspect: bool) {
        if !review.candidates.iter().any(|c| c.color_pending)
            || !(inspect || needs_color_check(review))
        {
            return;
        }
        for c in review.candidates.iter().filter(|c| c.color_pending) {
            for (a, b) in scenes(c, review.incoming.page_count) {
                for (side, source_page) in [(Side::Existing, a), (Side::Incoming, b)] {
                    let key = ThumbnailKey::OverlapReviewPage {
                        review_id: review.review_id.clone(),
                        candidate_id: c.candidate_id.clone(),
                        review_revision: review.revision,
                        side,
                        source_page,
                    };
                    let Ok(d) = load_review_page(&self.repository, &key) else {
                        continue;
                    };
                    let Some(digest) = d.page.sha256.as_ref() else {
                        continue;
                    };
                    let Ok(conn) = self.repository.read_connection() else {
                        return;
                    };
                    let known = conn
                        .query_row(
                            "SELECT 1 FROM overlap_color_v1 WHERE digest=?1",
                            [digest.as_str()],
                            |_| Ok(()),
                        )
                        .is_ok();
                    drop(conn);
                    if known {
                        continue;
                    }
                    let score = {
                        let _permit = image_work_budget::acquire(None);
                        let Ok(bytes) = self
                            .store
                            .read_integrity_checked_page_bytes(&d.root, &d.page)
                        else {
                            continue;
                        };
                        let Some(image) = super::evidence::decode(&bytes) else {
                            continue;
                        };
                        color_score(&image)
                    };
                    let Ok(conn) = self.repository.connection() else {
                        return;
                    };
                    if conn
                        .execute(INSERT, params![digest.as_str(), score])
                        .is_err()
                    {
                        return;
                    }
                }
            }
        }
        if let Ok(db) = self.repository.read_connection() {
            annotate(&db, review);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn requires_consistent_body_evidence() {
        assert_eq!(
            direction(&[(2, 2, 0, 21), (7, 5, 0, 50), (10, 8, 7, 7)]),
            Some((true, vec![(2, 2), (7, 5)]))
        );
        assert_eq!(direction(&[(3, 2, 42, 1), (5, 4, 18, 0)]).unwrap().0, false);
        assert!(direction(&[(2, 2, 0, 41), (3, 3, 0, 0), (6, 6, 1, 4)]).is_none());
        assert!(direction(&[(3, 3, 25, 0), (4, 4, 0, 25), (5, 5, 40, 40)]).is_none());
    }
}
