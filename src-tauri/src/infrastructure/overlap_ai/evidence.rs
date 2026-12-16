use image::{codecs::jpeg::JpegEncoder, ImageFormat, ImageReader, Limits};
use std::io::Cursor;

use super::{catalog::Pair, OverlapAi, MAX_DIFF};
use crate::{
    application::{image_work_budget, recover_unordered_pairs, DownloadOverlapRepository},
    domain::{
        DuplicatePageHash, DOWNLOAD_OVERLAP_MAX_STORED_PAGE_PAIRS, DUPLICATE_HASH_PROFILE_VERSION,
    },
    infrastructure::overlap_review_thumbnail::{load_review_page, ReviewPage},
    thumbnail::{CancellationToken, OverlapReviewSide as Side, ThumbnailKey},
};

pub(super) struct Image {
    pub side: char,
    pub number: u32,
    pub jpeg: Vec<u8>,
}

struct Page {
    side: Side,
    number: u32,
    key: ThumbnailKey,
    descriptor: ReviewPage,
}

pub(super) struct Evidence {
    pages: Vec<Page>,
    pub images: Vec<Image>,
}

// Never infer a difference from abs(A.len - B.len), or sample an oversized
// difference. Missing or truncated alignments are not evidence of new pages.
fn unmatched(pair: &Pair, anchors: &[(u32, u32)]) -> Option<Vec<(Side, u32)>> {
    if pair.a == pair.b
        || !(1..=MAX_DIFF).contains(&pair.count())
        || pair.matches == 0
        || pair.matches as usize > DOWNLOAD_OVERLAP_MAX_STORED_PAGE_PAIRS
        || anchors.len() != pair.matches as usize
    {
        return None;
    }
    let (a, b) = (pair.matches + pair.a_unique, pair.matches + pair.b_unique);
    let (mut last_a, mut last_b) = (0, 0);
    let mut result = Vec::new();
    for &(x, y) in anchors {
        if x <= last_a || y <= last_b || x > a || y > b {
            return None;
        }
        result.extend((last_a + 1..x).map(|n| (Side::Existing, n)));
        result.extend((last_b + 1..y).map(|n| (Side::Incoming, n)));
        last_a = x;
        last_b = y;
    }
    result.extend((last_a + 1..=a).map(|n| (Side::Existing, n)));
    result.extend((last_b + 1..=b).map(|n| (Side::Incoming, n)));
    (result.len() == pair.count() as usize).then_some(result)
}

fn thumbnail(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::WebP);
    let mut limits = Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?;
    let image = if image.width().max(image.height()) > 512 {
        image.thumbnail(512, 512)
    } else {
        image
    };
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 78)
        .encode_image(&image.to_rgb8())
        .ok()?;
    (bytes.len() <= 512 * 1024).then_some(bytes)
}

impl OverlapAi {
    fn cached_hash(&self, page: &Page, profile: u32) -> Option<DuplicatePageHash> {
        let p = &page.descriptor.page;
        let sha = p.sha256.as_ref()?;
        let hash = self
            .repository
            .overlap_page_hash_get(
                p.entry_id.as_str(),
                p.page_id.source_page_number,
                profile,
                sha.as_str(),
            )
            .ok()??;
        (hash.gallery_id == p.page_id.gallery_id
            && hash.source_page_number == p.page_id.source_page_number
            && hash.entry_id == p.entry_id.as_str()
            && hash.profile_version == profile
            && hash.artifact_sha256 == *sha)
            .then_some(hash)
    }

    pub(super) fn unchanged(&self, evidence: &Evidence) -> bool {
        evidence
            .pages
            .iter()
            .all(|p| load_review_page(&self.repository, &p.key).is_ok_and(|d| d == p.descriptor))
    }

    pub(super) fn prepare(&self, pair: &Pair, cancel: &CancellationToken) -> Option<Evidence> {
        let anchors = {
            let db = self.repository.read_connection().ok()?;
            let mut stmt = db.prepare("SELECT existing_source_page,incoming_source_page
                FROM download_overlap_page_pairs WHERE candidate_id=?1 ORDER BY pair_index LIMIT 2001").ok()?;
            let rows = stmt
                .query_map([&pair.candidate], |row| Ok((row.get(0)?, row.get(1)?)))
                .ok()?;
            rows.collect::<Result<Vec<(u32, u32)>, _>>().ok()?
        };
        let mut diff = unmatched(pair, &anchors)?;
        let differences = diff.len();
        // Verify BOTH album fingerprints even for a one-sided extra. Only the
        // descriptors of the common witnesses are read, never their files.
        if pair.a_unique == 0 {
            diff.push((Side::Existing, anchors[0].0));
        }
        if pair.b_unique == 0 {
            diff.push((Side::Incoming, anchors[0].1));
        }
        let mut pages = Vec::new();
        for (side, number) in diff {
            if cancel.is_cancelled() {
                return None;
            }
            let key = ThumbnailKey::OverlapReviewPage {
                review_id: pair.review.clone(),
                candidate_id: pair.candidate.clone(),
                review_revision: pair.revision,
                side,
                source_page: number,
            };
            let descriptor = load_review_page(&self.repository, &key).ok()?;
            let (gallery, unique) = match side {
                Side::Existing => (pair.a, pair.a_unique),
                Side::Incoming => (pair.b, pair.b_unique),
            };
            if descriptor.page.page_id.gallery_id.get() != gallery
                || descriptor.contiguous_page_count != Some(pair.matches + unique)
            {
                return None;
            }
            pages.push(Page {
                side,
                number,
                key,
                descriptor,
            });
        }

        // Reuse the review viewer's direct, mutually unambiguous reordering
        // check on the handful of unmatched hashes, never on the entire album.
        let candidates = &pages[..differences];
        let mut common = vec![];
        if pair.a_unique > 0 && pair.b_unique > 0 {
            if pair.profile != DUPLICATE_HASH_PROFILE_VERSION {
                return None;
            }
            let hashes = |side| {
                candidates
                    .iter()
                    .filter(|p| p.side == side)
                    .map(|p| self.cached_hash(p, pair.profile))
                    .collect::<Option<Vec<_>>>()
            };
            let a = hashes(Side::Existing)?;
            let b = hashes(Side::Incoming)?;
            for p in recover_unordered_pairs(&b, &a, &[]).ok()? {
                common.push((Side::Existing, p.existing_source_page));
                common.push((Side::Incoming, p.incoming_source_page));
            }
            // The visual comparison excludes blank/low-information pages.
            // Match any remaining byte-identical copies one-to-one locally.
            for left in &a {
                let x = (Side::Existing, left.source_page_number.get());
                if common.contains(&x) {
                    continue;
                }
                if let Some(right) = b.iter().find(|right| {
                    right.artifact_sha256 == left.artifact_sha256
                        && !common.contains(&(Side::Incoming, right.source_page_number.get()))
                }) {
                    common.push(x);
                    common.push((Side::Incoming, right.source_page_number.get()));
                }
            }
        }
        let mut images = Vec::new();
        for p in candidates {
            if common.contains(&(p.side, p.number)) {
                continue;
            }
            let _permit = image_work_budget::acquire(Some(cancel))?;
            let bytes = self
                .store
                .read_integrity_checked_page_bytes(&p.descriptor.root, &p.descriptor.page)
                .ok()?;
            images.push(Image {
                side: if p.side == Side::Existing { 'A' } else { 'B' },
                number: p.number,
                jpeg: thumbnail(&bytes)?,
            });
        }
        Some(Evidence { pages, images })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn equal_page_counts_can_still_require_both_images() {
        let mut pair = super::super::tests::pair();
        let anchors = [(1, 1), (3, 2), (4, 4)];
        assert_eq!(
            unmatched(&pair, &anchors).unwrap(),
            vec![(Side::Existing, 2), (Side::Incoming, 3)]
        );
        assert!(unmatched(&pair, &anchors[..2]).is_none());
        assert!(unmatched(&pair, &[(1, 1), (2, 1), (3, 2)]).is_none());
        assert!(unmatched(&pair, &[(1, 1), (2, 2), (3, 5)]).is_none());
        pair.b_unique = MAX_DIFF;
        assert!(unmatched(&pair, &anchors).is_none());
        pair.a_unique = 0;
        pair.b_unique = 1;
        assert_eq!(
            unmatched(&pair, &[(1, 2), (2, 3), (3, 4)]).unwrap(),
            vec![(Side::Incoming, 1)]
        );
    }
}
