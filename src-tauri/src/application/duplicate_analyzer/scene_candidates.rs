//! Hints for the AI request only. Never make a PairMetric or add a trusted
//! match here. Compare each remaining cross-side combination once, retaining
//! just the best two scores in each direction.
use super::{visual_features, DuplicatePageHash, PackedDetail};

#[derive(Clone, Copy, Default)]
struct Best {
    index: usize,
    score: f64,
    second: f64,
}

impl Best {
    fn see(&mut self, index: usize, score: f64) {
        if score > self.score {
            self.second = self.score;
            self.score = score;
            self.index = index;
        } else {
            self.second = self.second.max(score);
        }
    }
}

fn aligned(anchors: &[(u32, u32)], a: u32, b: u32) -> bool {
    let i = anchors.partition_point(|&(x, _)| x < a);
    if i == 0 || i == anchors.len() {
        return false;
    }
    let (x, y) = anchors[i - 1];
    let (xx, yy) = anchors[i];
    y < b && b < yy && a - x == b - y && xx - a == yy - b
}

pub(crate) fn rank_scene_candidates(
    a: &[&DuplicatePageHash],
    b: &[&DuplicatePageHash],
    anchors: &[(u32, u32)],
    cancelled: impl Fn() -> bool,
) -> Option<Vec<(u32, u32)>> {
    if a.is_empty() || b.is_empty() {
        return Some(vec![]);
    }
    let pack = |p: &&DuplicatePageHash| {
        (!p.low_information)
            .then(|| PackedDetail::parse(&p.detail_d_hash_hex))
            .flatten()
    };
    let right: Vec<_> = b.iter().map(pack).collect();
    let mut forward = vec![Best::default(); a.len()];
    let mut backward = vec![Best::default(); b.len()];
    for (i, x) in a.iter().enumerate() {
        if cancelled() {
            return None;
        }
        let Some(left) = pack(x) else { continue };
        for (j, y) in b.iter().enumerate() {
            let Some(detail) = &right[j] else { continue };
            let score = visual_features(x, y, left.distances(detail).0).visual_similarity;
            forward[i].see(j, score);
            backward[j].see(i, score);
        }
    }
    let mut ordered = Vec::new();
    let mut other = Vec::new();
    for (i, best) in forward.iter().enumerate() {
        let j = best.index;
        let reverse = backward[j];
        if reverse.index != i {
            continue;
        }
        let x = a[i].source_page_number.get();
        let y = b[j].source_page_number.get();
        let in_sequence = aligned(anchors, x, y);
        // Two consistent neighbors help distinguish re-typesetting from
        // unrelated pages. Even in a run, ties are never suggested.
        let (floor, margin) = if in_sequence {
            (0.76, 0.03)
        } else {
            (0.80, 0.04)
        };
        if best.score >= floor && best.score - best.second.max(reverse.second) >= margin {
            if in_sequence {
                ordered.push((x, y));
            } else {
                other.push((x, y));
            }
        }
    }
    ordered.extend(other);
    Some(ordered)
}

#[cfg(test)]
mod tests {
    use super::super::tests::exact_hash;
    use super::*;

    #[test]
    fn prioritizes_mutual_matches_with_consistent_offsets() {
        let a = [
            exact_hash(1, 2, 0),
            exact_hash(1, 60, u64::MAX),
            exact_hash(1, 61, 0xaaaaaaaaaaaaaaaa),
        ];
        let mut b = [
            exact_hash(2, 4, 0),
            exact_hash(2, 62, u64::MAX),
            exact_hash(2, 63, 0xaaaaaaaaaaaaaaaa),
        ];
        // Enough center changes to fail automatic matching.
        for p in &mut b {
            p.detail_d_hash_hex = "11".repeat(128);
        }
        let rank = |b: &[DuplicatePageHash]| {
            rank_scene_candidates(
                &a.iter().collect::<Vec<_>>(),
                &b.iter().collect::<Vec<_>>(),
                &[(59, 61), (62, 64)],
                || false,
            )
            .unwrap()
        };
        assert_eq!(rank(&b), [(60, 62), (61, 63), (2, 4)]);
        b[0].low_information = true;
        assert_eq!(rank(&b), [(60, 62), (61, 63)]);
        b[1].detail_d_hash_hex = "ff".repeat(128);
        assert_eq!(rank(&b), [(61, 63)]);
        assert!(!aligned(&[(4, 7), (8, 12)], 5, 8));
        assert!(!aligned(&[(4, 7), (8, 11)], 5, 9));
    }

    #[test]
    fn no_hint_for_ties_in_either_direction_or_cancellation() {
        let x = exact_hash(1, 1, 0);
        let y = exact_hash(2, 1, 0);
        let z = exact_hash(2, 2, 1);
        for (a, b) in [(vec![&x], vec![&y, &z]), (vec![&y, &z], vec![&x])] {
            assert!(rank_scene_candidates(&a, &b, &[], || false)
                .unwrap()
                .is_empty());
            assert!(rank_scene_candidates(&a, &b, &[], || true).is_none());
        }
    }
}
