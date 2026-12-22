//! Recover a retired progressive part's original time map from its verified final merge.
use super::*;
use std::ops::Range;

pub(super) struct FinalTimeline {
    bytes: Vec<u8>,
    row_ranges: Vec<Range<usize>>,
    derivatives: HashMap<String, (u64, String)>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn restore_only_the_certified_part_timing_after_consolidation() {
        let segment = BrowserSegment {
            index: 0,
            file: "segment-000000000000.mp4".into(),
            bytes: 40,
            duration_seconds: 2.02,
            source_start_seconds: Some(100.),
            source_end_seconds: Some(102.02),
        };
        let part = parts::Part {
            first: 0,
            end: 1,
            file: "part.mp4".into(),
            timeline_file: "part.timeline.jsonl".into(),
            bytes: 40,
            duration: 102.02 - 100.,
            offset: 10.5,
            source_start: Some(100.),
            source_end: Some(102.02),
            proof_file: "part.cleanup.json".into(),
            proof_sha256: "a".repeat(64),
        };
        let final_row = json!({"segmentIndex":0,"chatRewritten":false,"mergedStartSeconds":10.4,"mergedDurationSeconds":2.0,"mediaDurationSeconds":2.02});
        let bytes = json_line(&final_row).unwrap();
        let mut original = final_row;
        original["mergedStartSeconds"] = json!(0.);
        original["mergedDurationSeconds"] = json!(part.duration);
        let source_rows = json_line(&original).unwrap();
        let media_hash = "b".repeat(64);
        let mut recovered = FinalTimeline {
            row_ranges: std::iter::once(0..bytes.len()).collect(),
            bytes,
            derivatives: HashMap::from([
                (part.file.clone(), (40, media_hash.clone())),
                (
                    part.timeline_file.clone(),
                    (source_rows.len() as u64, digest(&source_rows)),
                ),
            ]),
        };
        let journal = [segment];
        let running = AtomicBool::new(false);
        let rows = recovered
            .part_rows(&part, &media_hash, &journal, &running)
            .unwrap();
        let row: serde_json::Value = serde_json::from_slice(&rows).unwrap();
        assert_eq!(row["mergedStartSeconds"], 10.5);
        assert!(recovered
            .part_rows(&part, &"c".repeat(64), &journal, &running)
            .is_err());
        assert!(recovered
            .part_rows(&part, &media_hash, &[], &running)
            .is_err());
        recovered
            .derivatives
            .get_mut(&part.timeline_file)
            .unwrap()
            .1 = "c".repeat(64);
        assert!(recovered
            .part_rows(&part, &media_hash, &journal, &running)
            .is_err());
    }
}

impl FinalTimeline {
    pub(super) fn open(
        guard: &mut ChatSourceGuard,
        resolver: &archive::offload::Resolver,
        record: &BrowserRecording,
        merge: &BrowserMerge,
        segments: &[BrowserSegment],
        journal_hash: &str,
        cancel: &AtomicBool,
    ) -> Result<Self, StreamError> {
        let cleanup = merge.source_cleanup.as_ref().ok_or_else(unavailable)?;
        let index = guard.hold(&resolver.resolve(&cleanup.proof_file)?, 64 * 1024 * 1024)?;
        let bytes = guard.held[index].bytes(cancel)?;
        if digest(&bytes) != cleanup.proof_sha256 {
            return Err(unavailable());
        }
        let proof: Proof = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
        if proof.version != 1
            || proof.recording_id != record.id
            || proof.journal_sha256 != journal_hash
            || !cleanup::valid_hash(&proof.media_sha256)
            || proof.segments.len() != segments.len()
            || !proof
                .segments
                .iter()
                .zip(segments)
                .all(|(original, segment)| {
                    original.index == segment.index
                        && original.bytes == segment.bytes
                        && cleanup::valid_hash(&original.sha256)
                })
        {
            return Err(unavailable());
        }
        let mut derivatives = HashMap::new();
        for item in proof.derivatives {
            if item.bytes == 0
                || !cleanup::valid_hash(&item.sha256)
                || derivatives
                    .insert(item.file, (item.bytes, item.sha256))
                    .is_some()
            {
                return Err(unavailable());
            }
        }
        let name = merge.timeline_file.as_deref().ok_or_else(unavailable)?;
        let index = guard.hold(&resolver.resolve(name)?, MAX_JOURNAL)?;
        let bytes = guard.held[index].bytes(cancel)?;
        if digest(&bytes) != proof.timeline_sha256 {
            return Err(unavailable());
        }
        let mut row_ranges = Vec::with_capacity(segments.len());
        let mut at = 0;
        for line in bytes.split_inclusive(|b| *b == b'\n') {
            if row_ranges.len() >= segments.len()
                || line.len() > MAX_LINE
                || line.last() != Some(&b'\n')
            {
                return Err(unavailable());
            }
            row_ranges.push(at..at + line.len());
            at += line.len();
        }
        if row_ranges.len() != segments.len() {
            return Err(unavailable());
        }
        Ok(Self {
            bytes,
            row_ranges,
            derivatives,
        })
    }

    pub(super) fn part_rows(
        &self,
        part: &parts::Part,
        media_hash: &str,
        journal: &[BrowserSegment],
        cancel: &AtomicBool,
    ) -> Result<Vec<u8>, StreamError> {
        let (media_bytes, original_media) =
            self.derivatives.get(&part.file).ok_or_else(unavailable)?;
        let (timeline_bytes, original_timeline) = self
            .derivatives
            .get(&part.timeline_file)
            .ok_or_else(unavailable)?;
        if *media_bytes != part.bytes
            || original_media != media_hash
            || *timeline_bytes > MAX_JOURNAL
        {
            return Err(unavailable());
        }
        let range = part.first as usize..part.end as usize;
        let segments = journal.get(range.clone()).ok_or_else(unavailable)?;
        let rows = self.row_ranges.get(range).ok_or_else(unavailable)?;
        let mut recovered = Vec::new();
        let mut local_start = 0.;
        for (i, row_range) in rows.iter().enumerate() {
            if cancel.load(Ordering::Acquire) {
                return Err(inactive());
            }
            let mut row: serde_json::Value = serde_json::from_slice(&self.bytes[row_range.clone()])
                .map_err(|_| unavailable())?;
            if row["segmentIndex"].as_u64() != Some(segments[i].index)
                || row["chatRewritten"] != false
            {
                return Err(unavailable());
            }
            let media_duration = row["mediaDurationSeconds"]
                .as_f64()
                .ok_or_else(unavailable)?;
            let duration =
                crate::streaming::browser_merge::timeline_duration(segments, i, media_duration)
                    .map_err(|_| unavailable())?;
            row["mergedStartSeconds"] = serde_json::json!(local_start);
            row["mergedDurationSeconds"] = serde_json::json!(duration);
            recovered.extend(json_line(&row)?);
            if recovered.len() as u64 > *timeline_bytes {
                return Err(unavailable());
            }
            local_start += duration;
        }
        // The old upload must get the byte-identical timeline it was verified with.
        // A plausible time offset or a matching filename cannot authorize this fallback.
        if recovered.len() as u64 != *timeline_bytes || &digest(&recovered) != original_timeline {
            return Err(unavailable());
        }
        parts::timeline_rows_from(recovered.as_slice(), part, part.offset, part.duration)
    }
}
