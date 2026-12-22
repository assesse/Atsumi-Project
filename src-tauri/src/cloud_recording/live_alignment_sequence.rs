//! A slow-moving scene can span two capture requests. Compare the complete
//! recorded sequence against the observed archive, keeping every clock bound.
use super::*;

struct Sample<'a> {
    frame: &'a RemoteFrame,
    window: &'a RemoteWindow,
    run: usize,
}

pub(in super::super) fn align_sequences(
    source: &ReferenceSet,
    timing: &RelayTimingSummary,
    binding: &AlignmentBinding,
    observed: &[RemoteWindow],
) -> Result<MeasuredAlignment> {
    if observed.len() < 2 { return Err(AlignmentError::InsufficientWindows); }
    let windows = sequence_matches(source, timing, binding, observed)?;
    let mut measured = combine(timing, binding, windows)?;
    if measured.windows.len() > 3 {
        let mid = measured.windows.len() / 2;
        measured.windows = vec![
            measured.windows[0].clone(), measured.windows[mid].clone(),
            measured.windows.last().unwrap().clone(),
        ];
    }
    Ok(measured)
}

pub(super) fn sequence_matches(
    source: &ReferenceSet,
    timing: &RelayTimingSummary,
    binding: &AlignmentBinding,
    observed: &[RemoteWindow],
) -> Result<Vec<WindowMatch>> {
    validate_source(source, timing, binding)?;
    if !video_id(&binding.video_id) || binding.remote_source_id.is_nil() {
        return Err(AlignmentError::RemoteIdentity);
    }
    if !(1..=24).contains(&observed.len()) {
        return Err(AlignmentError::InsufficientWindows);
    }
    let mut samples = Vec::new();
    let mut previous = None;
    let mut run = 0;
    for (i, window) in observed.iter().enumerate() {
        if window.video_id != binding.video_id
            || window.source_id != binding.remote_source_id
            || window.document_epoch != binding.document_epoch
            || window.source_generation != binding.source_generation
            || window.capture_id.is_nil()
            || observed[..i]
                .iter()
                .any(|w| w.capture_id == window.capture_id)
        {
            return Err(AlignmentError::RemoteIdentity);
        }
        if window.ad_observed {
            return Err(AlignmentError::Advertisement);
        }
        if window.buffering_observed
            || window.seeking_observed
            || window.seek_generation != observed[0].seek_generation
        {
            return Err(AlignmentError::Boundary);
        }
        if !(8..=48).contains(&window.frames.len()) {
            return Err(AlignmentError::Clock);
        }
        validate_clock(window.frames.iter().map(|f| f.media_pts90k))?;
        for frame in &window.frames {
            if frame.uncertainty_ticks == 0 || frame.uncertainty_ticks > MAX_REMOTE_UNCERTAINTY {
                return Err(AlignmentError::Uncertainty);
            }
            if let Some(last) = previous {
                if frame.media_pts90k <= last {
                    return Err(AlignmentError::Boundary);
                }
                if frame.media_pts90k - last > MAX_STEP {
                    run += 1;
                }
            }
            samples.push(Sample { frame, window, run });
            previous = Some(frame.media_pts90k);
        }
    }
    let mut windows = Vec::new();
    for reference in &source.windows {
        if let Some(found) = match_sequence(reference, &samples)? {
            if windows.last().is_some_and(|p: &WindowMatch| {
                p.remote_last90k >= found.remote_first90k || p.capture_id == found.capture_id
            }) {
                return Err(AlignmentError::ReusedWindow);
            }
            windows.push(found);
        }
    }
    Ok(windows)
}

fn match_sequence(
    reference: &ReferenceWindow,
    samples: &[Sample<'_>],
) -> Result<Option<WindowMatch>> {
    let frames = &reference.frames;
    if frames.len() < 12 {
        return Ok(None);
    }
    let mut offsets = Vec::new();
    for i in [0, frames.len() / 3, frames.len() * 2 / 3, frames.len() - 1] {
        for sample in samples {
            if distance(&frames[i].feature, &sample.frame.feature) <= 8 {
                offsets.push(frames[i].pts90k as i64 - sample.frame.media_pts90k as i64);
            }
        }
    }
    offsets.sort_unstable();
    offsets.dedup();
    let step = frames
        .windows(2)
        .map(|p| p[1].pts90k - p[0].pts90k)
        .max()
        .unwrap() as i64;
    let mut candidates: Vec<_> = offsets
        .into_iter()
        .filter_map(|off| score(reference, samples, off, step))
        .collect();
    candidates.sort_unstable_by_key(|(c, _)| (c.rank, std::cmp::Reverse(c.matched)));
    let Some((best, witness)) = candidates.first() else {
        return Ok(None);
    };
    let mut interval = OffsetInterval90k {
        lower: best.offset - best.allowance,
        upper: best.offset + best.allowance,
    };
    for (c, _) in &candidates {
        if c.rank <= best.rank + NEAR_BEST_MILLI {
            interval.lower = interval.lower.min(c.offset - c.allowance);
            interval.upper = interval.upper.max(c.offset + c.allowance);
        }
        if c.rank < best.rank + UNIQUE_WINDOW_MARGIN_MILLI
            && c.offset.abs_diff(best.offset) > MAX_OFFSET_WIDTH as u64
        {
            return Err(AlignmentError::Ambiguous);
        }
    }
    if interval.upper - interval.lower > MAX_OFFSET_WIDTH {
        return Err(AlignmentError::Ambiguous);
    }
    Ok(Some(WindowMatch {
        source_ordinal: reference.ordinal,
        segment_sha256: reference.segment_sha256.clone(),
        capture_id: witness.window.capture_id,
        seek_generation: witness.window.seek_generation,
        matched_frames: best.matched as u16,
        mean_hamming_milli: best.score,
        source_first90k: best.source_first,
        source_last90k: best.source_last,
        remote_first90k: best.remote_first,
        remote_last90k: best.remote_last,
        offset: interval,
    }))
}

fn score<'a>(
    reference: &ReferenceWindow,
    samples: &'a [Sample<'a>],
    offset: i64,
    step: i64,
) -> Option<(Candidate, &'a Sample<'a>)> {
    let mut pairs = Vec::with_capacity(reference.frames.len());
    let mut prev: Option<usize> = None;
    let mut first_pair = None;
    let mut last_source = 0;
    let mut sum = 0;
    let mut uncertainty = 0;
    let mut short = EdgeChanges::default();
    let mut longer = EdgeChanges::default();
    let mut max_remote_step = 0;
    for source in &reference.frames {
        let target = source.pts90k as i64 - offset;
        let i = samples.partition_point(|s| (s.frame.media_pts90k as i64) < target);
        let nearest = [i.checked_sub(1), (i < samples.len()).then_some(i)]
            .into_iter()
            .flatten()
            .min_by_key(|&p| (samples[p].frame.media_pts90k as i64 - target).unsigned_abs())?;
        let sample = &samples[nearest];
        let remote = sample.frame;
        if prev.is_some_and(|p| nearest <= p) || (remote.media_pts90k as i64 - target).abs() > step
        {
            continue;
        }
        let d = distance(&source.feature, &remote.feature);
        if d > 12 {
            return None;
        }
        if let Some(p) = prev {
            if sample.run != samples[p].run || nearest - p > 2 {
                return None;
            }
            // The observation spacing, including either neighbor next to a
            // matched frame, bounds the nearest-frame phase uncertainty.
            for n in p + 1..=nearest {
                max_remote_step = max_remote_step
                    .max(samples[n].frame.media_pts90k - samples[n - 1].frame.media_pts90k);
            }
        }
        let next = (&source.feature, &remote.feature);
        let n = pairs.len();
        if n >= 1 {
            short.observe(pairs[n - 1], next, remote.media_pts90k);
        }
        if n >= 3 {
            longer.observe(pairs[n - 3], next, remote.media_pts90k);
        }
        pairs.push(next);
        sum += d;
        uncertainty = uncertainty.max(remote.uncertainty_ticks);
        first_pair.get_or_insert((source.pts90k, nearest));
        last_source = source.pts90k;
        prev = Some(nearest);
    }
    let matched = pairs.len();
    if matched < 12 || matched * 100 < reference.frames.len() * 85 {
        return None;
    }
    let mean = sum * 1000 / matched as u32;
    let locations = longer.positions.iter().map(|v| v.count_ones()).sum::<u32>();
    let total = longer.source + longer.remote;
    if mean > 5_000
        || short.common < 3
        || short.steps < 3
        || longer.common < 12
        || longer.steps < 6
        || locations < 4
        || longer.last - longer.first? < MIN_SPAN
        || 4 * longer.common < total
    {
        return None;
    }
    let fraction = |c: &EdgeChanges, weight: u32| {
        weight * (c.source + c.remote - 2 * c.common) / (c.source + c.remote)
    };
    let rank = mean + fraction(&short, 8000) + fraction(&longer, 12000);
    let allowance = (step.max(max_remote_step as i64) + 1) / 2 + i64::from(uncertainty) + 1;
    if allowance * 2 > MAX_OFFSET_WIDTH {
        return None;
    }
    let (first_source, start) = first_pair?;
    let end = prev?;
    if last_source - first_source < MIN_SPAN
        || samples[end].frame.media_pts90k - samples[start].frame.media_pts90k < MIN_SPAN
    {
        return None;
    }
    let witness = samples.get((start + end) / 2)?;
    Some((
        Candidate {
            offset,
            allowance,
            matched,
            score: mean,
            rank,
            source_first: first_source,
            source_last: last_source,
            remote_first: samples.get(start)?.frame.media_pts90k,
            remote_last: samples[end].frame.media_pts90k,
        },
        witness,
    ))
}
