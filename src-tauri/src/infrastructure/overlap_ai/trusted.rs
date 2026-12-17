//! Additional evidence is derived from this exact review revision. Neither
//! the ordered merge mapping nor the stored comparison is rewritten.
use super::{Category, Finding, Pair};
use crate::{
    application::{overlap_artists_intersect, overlap_edition_preference, recover_unordered_pairs},
    domain::{
        DownloadOverlapCandidate, DownloadOverlapEditionChoice, DownloadOverlapGalleryRef,
        DownloadOverlapReview, DownloadOverlapReviewState, DOWNLOAD_OVERLAP_MAX_STORED_PAGE_PAIRS,
        DOWNLOAD_OVERLAP_POLICY_VERSION, DUPLICATE_HASH_PROFILE_VERSION,
    },
    infrastructure::sqlite_repository::unmatched_overlap_hashes,
};
use rusqlite::{Connection, OpenFlags};
use std::{collections::HashSet, path::Path};

fn saved_finding(db: &Connection, pair: &Pair) -> Option<(Finding, Option<String>)> {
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
    let (json, label): (String, Option<String>) = cache.query_row(
        "SELECT finding, category FROM results LEFT JOIN review_labels USING(evidence) WHERE evidence=?1",
        [pair.key()], |r| Ok((r.get(0)?,r.get(1)?)),
    ).ok()?;
    Some((serde_json::from_str(&json).ok()?, label))
}

// Every scene needs its own direct, reciprocal, confident correspondence.
// A personal one-to-one correction is handled separately from model output.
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

fn matched_scenes(f: &Finding, label: Option<&str>, a: u32, b: u32) -> Vec<(u32, u32)> {
    match label {
        None => scene_pairs(f),
        Some("variant") if f.ai && a == 1 && b == 1 && f.pages.len() == 2 => {
            match (
                f.pages.iter().find(|p| p.side == 'A'),
                f.pages.iter().find(|p| p.side == 'B'),
            ) {
                (Some(x), Some(y)) if x.number > 0 && y.number > 0 => vec![(x.number, y.number)],
                _ => vec![],
            }
        }
        _ => vec![],
    }
}

fn published(db: &Connection, gallery: i64) -> Option<i64> {
    db.query_row(
        "SELECT published_rank FROM galleries WHERE gallery_id=?1",
        [gallery],
        |r| r.get::<_, Option<i64>>(0),
    )
    .ok()
    .flatten()
    .filter(|rank| *rank > 0)
}

fn prefer(
    db: &Connection,
    a: &DownloadOverlapGalleryRef,
    b: &DownloadOverlapGalleryRef,
    readability: Option<bool>,
    body: u32,
) -> DownloadOverlapEditionChoice {
    let pa = overlap_edition_preference(&a.title);
    let pb = overlap_edition_preference(&b.title);
    let (incoming, reason) = if pa != pb {
        (pb > pa, "uncensored")
    } else if a.page_count != b.page_count {
        (b.page_count > a.page_count, "page_count")
    } else if let Some(incoming) = readability {
        (incoming, "readability")
    } else {
        let (x, y) = (a.gallery_id.get(), b.gallery_id.get());
        let newer = match (published(db, x), published(db, y)) {
            (Some(l), Some(r)) if l != r => r > l,
            _ => y > x,
        };
        (newer, "latest")
    };
    DownloadOverlapEditionChoice {
        incoming,
        reason,
        matched_body_pages: body,
        existing_extras: a.page_count - body,
        incoming_extras: b.page_count - body,
    }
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
        let finding = if candidate.existing_unique_pages > 0 || candidate.incoming_unique_pages > 0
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
                    samples: Vec::new(),
                },
            )
        } else {
            None
        };
        let label = finding.as_ref().and_then(|(_, label)| label.as_deref());
        let result = finding.as_ref().map(|(f, _)| f);
        if let Some(f) = result {
            candidate.ai_pairs = matched_scenes(
                f,
                label,
                candidate.existing_unique_pages,
                candidate.incoming_unique_pages,
            );
            candidate.personal_scene = label.is_some() && !candidate.ai_pairs.is_empty();
            if pending && f.ai && label.is_none() {
                candidate.ai_finding = Some(Box::new(f.clone()));
            }
        }
        if !pending
            || (a.page_count != b.page_count && result.is_none())
            || a.language.is_none()
            || a.language != b.language
            || !overlap_artists_intersect(&a.artists, &b.artists)
            || a.gallery_id == b.gallery_id
            || a.entry_id == b.entry_id
        {
            continue;
        }
        if let Some(body) = body_coverage(db, candidate, b, review.profile_version, result, label) {
            let mut reading = None;
            // Only comparisons originally sent for manual review can request a
            // second paid opinion. Identical files have no typography to compare.
            if let Some(f) = result.filter(|f| {
                f.ai && a.page_count == b.page_count
                    && overlap_edition_preference(&a.title) == overlap_edition_preference(&b.title)
            }) {
                let sample = super::readability::samples(candidate);
                if !sample.is_empty() {
                    match &f.readability {
                        None => {
                            candidate.readability_sample = sample;
                            continue;
                        }
                        Some(r) if r.samples == sample && (85..=100).contains(&r.confidence) => {
                            reading = match r.choice {
                                super::readability::Choice::Existing => Some(false),
                                super::readability::Choice::Incoming => Some(true),
                                super::readability::Choice::Tie => None,
                                super::readability::Choice::Unsure => continue,
                            };
                        }
                        Some(_) => continue,
                    }
                }
            }
            candidate.edition_choice = Some(prefer(db, a, b, reading, body));
            candidate.trusted_match = true;
        }
    }
}

// Check the two page sets independently. Non-story pages fill only their
// own side. They are never reported as a scene or offered to the merger.
fn body_coverage(
    db: &Connection,
    c: &DownloadOverlapCandidate,
    incoming: &DownloadOverlapGalleryRef,
    profile: u32,
    finding: Option<&Finding>,
    label: Option<&str>,
) -> Option<u32> {
    let n = c.existing.page_count;
    let m = incoming.page_count;
    if n.min(m) == 0
        || n.max(m) as usize > DOWNLOAD_OVERLAP_MAX_STORED_PAGE_PAIRS
        || c.matched_pages == 0
        || c.matched_pages as usize != c.page_pairs.len()
        || c.matched_pages.checked_add(c.existing_unique_pages) != Some(n)
        || c.matched_pages.checked_add(c.incoming_unique_pages) != Some(m)
        || c.exact_pages as usize != c.page_pairs.iter().filter(|p| p.exact_sha256).count()
        || (n.min(m) <= 3 && c.exact_pages != n.max(m))
        || !matches!(label, None | Some("variant" | "extra"))
    {
        return None;
    }
    let (mut left, mut right) = (HashSet::new(), HashSet::new());
    let mut informative = 0;
    for p in &c.page_pairs {
        if !(1..=n).contains(&p.existing_source_page)
            || !(1..=m).contains(&p.incoming_source_page)
            || !left.insert(p.existing_source_page)
            || !right.insert(p.incoming_source_page)
        {
            return None;
        }
        if !p.low_information || p.exact_sha256 {
            informative += 1;
        }
    }
    if c.existing_unique_pages > 0 && c.incoming_unique_pages > 0 {
        let a = unmatched_overlap_hashes(
            db,
            &c.existing.entry_id,
            c.existing.gallery_id.get(),
            profile,
            n,
            &left,
        )?;
        let b = unmatched_overlap_hashes(
            db,
            &incoming.entry_id,
            incoming.gallery_id.get(),
            profile,
            m,
            &right,
        )?;
        for p in recover_unordered_pairs(&b, &a, &[]).ok()? {
            if !left.insert(p.existing_source_page) || !right.insert(p.incoming_source_page) {
                return None;
            }
            informative += 1;
        }
    }
    let mut body = left.len() as u32;
    if let Some(f) = finding.filter(|f| f.ai) {
        if label.is_none()
            && !matches!(
                f.category,
                Category::Same | Category::Variant | Category::Extra
            )
        {
            return None;
        }
        if f.pages.is_empty() {
            return None;
        }
        // All observations, including overrides, must describe exactly the
        // remaining gaps. Never infer benign content from the pair label alone.
        for p in &f.pages {
            let (set, max) = match p.side {
                'A' => (&mut left, n),
                'B' => (&mut right, m),
                _ => return None,
            };
            if !(1..=max).contains(&p.number) || !set.insert(p.number) {
                return None;
            }
            match label {
                Some("extra") => continue,
                Some("variant") if c.personal_scene => continue,
                Some(_) => return None,
                None => {}
            }
            if !(85..=100).contains(&p.confidence) {
                return None;
            }
            match p.category {
                Category::Extra if p.peer.is_none() => {}
                Category::Same | Category::Variant
                    if c.ai_pairs.iter().any(|&(x, y)| {
                        let (local, peer) = if p.side == 'A' { (x, y) } else { (y, x) };
                        p.number == local && p.peer == Some(peer)
                    }) => {}
                _ => return None,
            }
        }
        body += c.ai_pairs.len() as u32;
        informative += c.ai_pairs.len();
    }
    (left.len() == n as usize
        && right.len() == m as usize
        && informative * 4 >= body as usize * 3
        && (body > 3 || c.exact_pages == body))
        .then_some(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reciprocal_same_and_variant_scenes_require_confidence_and_unique_peers() {
        let mut f: Finding = serde_json::from_value(serde_json::json!({
            "ai":true, "category":"same","reason":"", "pages":[
                {"side":"A","number":18,"peer":19,"category":"same","confidence":99,"reason":""},
                {"side":"B","number":19,"peer":18,"category":"same","confidence":99,"reason":""}
            ]
        }))
        .unwrap();
        assert_eq!(scene_pairs(&f), vec![(18, 19)]);
        assert!(matched_scenes(&f, Some("review"), 1, 1).is_empty());
        f.pages[1].confidence = 84;
        assert!(scene_pairs(&f).is_empty());
        f.pages[1].confidence = 90;
        f.pages[1].peer = Some(20);
        assert!(scene_pairs(&f).is_empty());
        f.pages[1].peer = Some(18);
        f.pages[1].category = Category::Variant;
        f.pages[0].category = Category::Variant;
        assert_eq!(scene_pairs(&f), vec![(18, 19)]);
        f.pages[1].peer = None;
        assert!(scene_pairs(&f).is_empty());
        assert_eq!(matched_scenes(&f, Some("variant"), 1, 1), vec![(18, 19)]);
        assert!(matched_scenes(&f, Some("variant"), 2, 1).is_empty());
        f.pages.push(f.pages[0].clone());
        assert!(scene_pairs(&f).is_empty());
    }
}
