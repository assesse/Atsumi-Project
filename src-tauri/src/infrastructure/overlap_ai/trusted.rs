//! Additional evidence is derived from this exact review revision. Neither
//! the ordered merge mapping nor the stored comparison is rewritten.
use super::{Category, Finding, Pair};
use crate::{
    application::{overlap_artists_intersect, recover_unordered_pairs},
    domain::{
        DownloadOverlapCandidate, DownloadOverlapReview, DownloadOverlapReviewState,
        DOWNLOAD_OVERLAP_MAX_STORED_PAGE_PAIRS, DOWNLOAD_OVERLAP_POLICY_VERSION,
        DUPLICATE_HASH_PROFILE_VERSION,
    },
    infrastructure::sqlite_repository::unmatched_overlap_hashes,
};
use rusqlite::{Connection, OpenFlags};
use std::{collections::HashSet, path::Path};

fn saved_finding(db: &Connection, pair: &Pair) -> Option<Finding> {
    let file = Path::new(db.path()?)
        .parent()?
        .join("overlap-ai/results.sqlite3");
    if !file.is_file() {
        return None;
    }
    let cache = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    cache
        .busy_timeout(std::time::Duration::from_millis(50))
        .ok()?;
    let json: String = cache
        .query_row(
            "SELECT finding FROM results WHERE evidence=?1
         AND NOT EXISTS(SELECT 1 FROM review_labels WHERE evidence=?1)",
            [pair.key()],
            |r| r.get(0),
        )
        .ok()?;
    serde_json::from_str(&json).ok()
}

// Return (existing page, incoming page). A one-sided guess, a personal
// override or a category such as an advertisement can never close a gap.
fn scene_pairs(finding: &Finding) -> Vec<(u32, u32)> {
    if !finding.ai {
        return vec![];
    }
    let mut used = HashSet::new();
    if finding
        .pages
        .iter()
        .any(|p| p.number == 0 || !used.insert((p.side, p.number)))
    {
        return vec![];
    }
    finding
        .pages
        .iter()
        .filter_map(|a| {
            let peer = a.peer?;
            if a.side != 'A'
                || !matches!(a.category, Category::Same | Category::Variant)
                || !(85..=100).contains(&a.confidence)
            {
                return None;
            }
            finding
                .pages
                .iter()
                .any(|b| {
                    b.side == 'B'
                        && b.number == peer
                        && b.peer == Some(a.number)
                        && b.category == a.category
                        && (85..=100).contains(&b.confidence)
                })
                .then_some((a.number, peer))
        })
        .collect()
}

fn equal_evidence(finding: &Finding, pairs: &[(u32, u32)]) -> bool {
    finding.ai
        && finding.category == Category::Same
        && !pairs.is_empty()
        && pairs.len() * 2 == finding.pages.len()
        && finding.pages.iter().all(|p| p.category == Category::Same)
}

pub(crate) fn enrich(db: &Connection, review: &mut DownloadOverlapReview) {
    if review.profile_version != DUPLICATE_HASH_PROFILE_VERSION
        || review.policy_version != DOWNLOAD_OVERLAP_POLICY_VERSION
        || review.review_id.starts_with("completed-pair:")
        || review.state == DownloadOverlapReviewState::Stale
    {
        return;
    }
    for candidate in &mut review.candidates {
        let pending =
            review.state == DownloadOverlapReviewState::Pending && candidate.decision.is_none();
        let a = &candidate.existing;
        let b = &review.incoming;
        let revision = if pending {
            review.revision
        } else {
            // History badges must refer to the pre-decision evidence key.
            let Some(revision) = review
                .decisions
                .iter()
                .find(|d| d.candidate_id.as_ref() == Some(&candidate.candidate_id))
                .and_then(|d| d.feature_snapshot_json.as_deref())
                .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok())
                .and_then(|value| value.get("reviewRevision")?.as_u64())
            else {
                continue;
            };
            revision
        };
        let finding = if candidate.existing_unique_pages > 0 && candidate.incoming_unique_pages > 0
        {
            saved_finding(
                db,
                &Pair {
                    review: review.review_id.clone(),
                    candidate: candidate.candidate_id.clone(),
                    revision,
                    profile: review.profile_version,
                    policy: review.policy_version,
                    a: a.gallery_id.get(),
                    b: b.gallery_id.get(),
                    a_print: candidate.existing_fingerprint.clone(),
                    b_print: review.incoming_fingerprint.clone(),
                    a_unique: candidate.existing_unique_pages,
                    b_unique: candidate.incoming_unique_pages,
                    matches: candidate.matched_pages,
                    exact: candidate.exact_pages,
                },
            )
        } else {
            None
        };
        if let Some(f) = &finding {
            candidate.ai_pairs = scene_pairs(f);
        }
        if !pending
            || a.page_count != b.page_count
            || a.language.is_none()
            || a.language != b.language
            || !overlap_artists_intersect(&a.artists, &b.artists)
            || a.gallery_id == b.gallery_id
            || a.entry_id == b.entry_id
        {
            continue;
        }
        if full_coverage(
            db,
            candidate,
            &b.entry_id,
            b.gallery_id.get(),
            review.profile_version,
            finding.as_ref(),
        ) {
            candidate.trusted_match = true;
        }
    }
}

fn full_coverage(
    db: &Connection,
    c: &DownloadOverlapCandidate,
    incoming: &str,
    incoming_gallery: i64,
    profile: u32,
    finding: Option<&Finding>,
) -> bool {
    let n = c.existing.page_count;
    if n == 0
        || n as usize > DOWNLOAD_OVERLAP_MAX_STORED_PAGE_PAIRS
        || c.matched_pages == 0
        || c.matched_pages as usize != c.page_pairs.len()
        || c.matched_pages.checked_add(c.existing_unique_pages) != Some(n)
        || c.existing_unique_pages != c.incoming_unique_pages
        || c.exact_pages as usize != c.page_pairs.iter().filter(|p| p.exact_sha256).count()
        || (n <= 3 && c.exact_pages != n)
    {
        return false;
    }
    let mut left = HashSet::new();
    let mut right = HashSet::new();
    let mut informative = 0;
    for p in &c.page_pairs {
        if !(1..=n).contains(&p.existing_source_page)
            || !(1..=n).contains(&p.incoming_source_page)
            || !left.insert(p.existing_source_page)
            || !right.insert(p.incoming_source_page)
        {
            return false;
        }
        if !p.low_information || p.exact_sha256 {
            informative += 1;
        }
    }
    if c.existing_unique_pages > 0 {
        let Some(a) = unmatched_overlap_hashes(
            db,
            &c.existing.entry_id,
            c.existing.gallery_id.get(),
            profile,
            n,
            &left,
        ) else {
            return false;
        };
        let Some(b) = unmatched_overlap_hashes(db, incoming, incoming_gallery, profile, n, &right)
        else {
            return false;
        };
        let Ok(extra) = recover_unordered_pairs(&b, &a, &[]) else {
            return false;
        };
        for p in extra {
            if !left.insert(p.existing_source_page) || !right.insert(p.incoming_source_page) {
                return false;
            }
            informative += 1;
        }
        if let Some(f) = finding {
            if equal_evidence(f, &c.ai_pairs) {
                for &(x, y) in &c.ai_pairs {
                    if !(1..=n).contains(&x)
                        || !(1..=n).contains(&y)
                        || !left.insert(x)
                        || !right.insert(y)
                    {
                        return false;
                    }
                    informative += 1;
                }
            }
        }
    }
    left.len() == n as usize && right.len() == n as usize && informative * 4 >= n * 3
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_reciprocal_same_pages_can_fill_the_last_gap() {
        let mut f: Finding = serde_json::from_value(serde_json::json!({
            "ai":true, "category":"same","reason":"", "pages":[
                {"side":"A","number":18,"peer":19,"category":"same","confidence":99,"reason":""},
                {"side":"B","number":19,"peer":18,"category":"same","confidence":99,"reason":""}
            ]
        }))
        .unwrap();
        assert_eq!(scene_pairs(&f), vec![(18, 19)]);
        assert!(equal_evidence(&f, &scene_pairs(&f)));
        f.pages[1].confidence = 84;
        assert!(scene_pairs(&f).is_empty());
        f.pages[1].confidence = 90;
        f.pages[1].peer = Some(20);
        assert!(scene_pairs(&f).is_empty());
        f.pages[1].peer = Some(18);
        f.pages[1].category = Category::Variant;
        f.pages[0].category = Category::Variant;
        assert!(!equal_evidence(&f, &scene_pairs(&f)));
        f.pages.push(f.pages[0].clone());
        assert!(scene_pairs(&f).is_empty());
    }
}
