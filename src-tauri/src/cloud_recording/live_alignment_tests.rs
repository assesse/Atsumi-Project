use super::*;
use crate::cloud_recording::live_fingerprint::{FrameReference, ReferenceWindow};
use crate::cloud_recording::relay_timing_read::{
    Dialect, RemoteAnchor, SourceEnvelope, SourceTicks,
};

fn feature(index: u64, window: u64) -> FrameFeature {
    let mut x = (index + 1).wrapping_mul(0x9e3779b97f4a7c15)
        ^ (window + 17).wrapping_mul(0xd1b54a32d192ed03);
    let mut gradient = [0; 4];
    for value in &mut gradient {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        *value = x as u32;
    }
    FrameFeature {
        gradient,
        mean: 120,
        spread: 38,
    }
}
fn fixture(
    offset: i64,
) -> (
    ReferenceSet,
    RelayTimingSummary,
    AlignmentBinding,
    Vec<RemoteWindow>,
) {
    let binding = AlignmentBinding {
        run_id: Uuid::new_v4(),
        source_id: Uuid::new_v4(),
        stream_id: Uuid::new_v4(),
        video_id: "NativeVid_1".into(),
        remote_source_id: Uuid::new_v4(),
        document_epoch: 8,
        source_generation: 3,
    };
    let windows: Vec<_> = (0..3)
        .map(|index| ReferenceWindow {
            ordinal: 1 + index * 9,
            segment_sha256: format!("{:064x}", index + 1),
            source_origin_ticks: 0,
            source_origin_timescale: 90_000,
            source_video_timescale: 90_000,
            frames: (0..24)
                .map(|frame| FrameReference {
                    pts90k: (13 + index * 20) * HZ + frame * 9000,
                    feature: feature(frame, index),
                })
                .collect(),
        })
        .collect();
    let remote = windows
        .iter()
        .enumerate()
        .map(|(index, w)| RemoteWindow {
            capture_id: Uuid::new_v4(),
            video_id: binding.video_id.clone(),
            document_epoch: binding.document_epoch,
            source_id: binding.remote_source_id,
            source_generation: binding.source_generation,
            seek_generation: index as u64 + 1,
            ad_observed: false,
            seeking_observed: false,
            buffering_observed: false,
            frames: w
                .frames
                .iter()
                .map(|frame| RemoteFrame {
                    media_pts90k: (frame.pts90k as i64 - offset) as u64,
                    uncertainty_ticks: 1,
                    feature: frame.feature.clone(),
                })
                .collect(),
        })
        .collect();
    let source = ReferenceSet {
        version: 1,
        run_id: binding.run_id,
        source_id: binding.source_id,
        stream_id: Some(binding.stream_id),
        windows,
        acknowledged_segments: 30,
        sampled_segments: 3,
        queue_dropped: 0,
        decode_failures: 0,
        static_windows: 0,
        cancelled: false,
        incomplete: false,
        remote_anchor: "unknown".into(),
    };
    let envelope = SourceEnvelope {
        timescale: 90_000,
        first_dts: 0,
        last_dts_end: 60 * HZ,
        min_pts: 0,
        max_pts_end: 60 * HZ,
        samples: 1800,
    };
    let timing = RelayTimingSummary {
        dialect: Dialect::Soop,
        records: 31,
        acknowledged_segments: 30,
        prefix_segments: 30,
        transport_end_90k: Some(60 * HZ),
        stream_id: Some(binding.stream_id),
        origin: Some(SourceTicks {
            ticks: 0,
            timescale: 90_000,
        }),
        video: Some(envelope),
        audio: Some(envelope),
        end_seen: true,
        transport_complete: true,
        timing_incomplete: false,
        sidecar_incomplete: false,
        observations: 0,
        usable_observations: 0,
        unknown_observations: 0,
        preroll: None,
        remote_anchor: RemoteAnchor::Unknown,
    };
    (source, timing, binding, remote)
}
fn error(result: Result<MeasuredAlignment>, expected: AlignmentError) {
    assert_eq!(result.unwrap_err(), expected);
}
#[test]
fn longer_recordings_can_match_two_opening_scenes_while_retaining_distant_scenes() {
    let (mut source, mut timing, binding, remote) = fixture(0);
    source.version = 2;
    source.sampled_segments = 5;
    timing.transport_end_90k = Some(7200 * HZ);
    for (ordinal, start) in [(25, 3500), (29, 7190)] {
        let mut window = source.windows[0].clone();
        window.ordinal = ordinal;
        window.segment_sha256 = format!("{ordinal:064x}");
        for (index, frame) in window.frames.iter_mut().enumerate() {
            frame.pts90k = start * HZ + index as u64 * 9000;
            frame.feature = feature(index as u64, ordinal);
        }
        source.windows.push(window);
    }
    assert!(align(&source, &timing, &binding, &remote[..2]).unwrap().two_window_estimate);
    for unsupported in [1, 3] {
        source.version = unsupported;
        assert!(align(&source, &timing, &binding, &remote[..2]).is_err());
    }
}
#[test]
fn three_dynamic_transcoded_windows_measure_bounded_signed_offset() {
    for offset in [0, 10 * HZ as i64, -5 * (HZ as i64)] {
        let (source, timing, binding, mut remote) = fixture(offset);
        for w in &mut remote {
            for f in &mut w.frames {
                f.feature.gradient[0] ^= 0b10101;
                f.feature.gradient[2] ^= 0b10;
                f.feature.mean += 3;
                f.feature.spread -= 2;
            }
        }
        let result = align(&source, &timing, &binding, &remote).unwrap();
        assert!(result.offset.lower <= offset && result.offset.upper >= offset);
        assert!(result.offset.upper - result.offset.lower <= MAX_OFFSET_WIDTH);
        assert_eq!(result.windows.len(), 3);
        assert!(!result.two_window_estimate);
        assert!(result
            .windows
            .iter()
            .all(|w| w.matched_frames >= 20 && w.mean_hamming_milli == 4000));
        assert_eq!(result.binding, binding);
    }
}
#[test]
fn an_admitted_quiet_reference_does_not_invalidate_two_measured_scenes() {
    let (mut source, timing, binding, remote) = fixture(0);
    for (index, frame) in source.windows[0].frames.iter_mut().enumerate() {
        frame.feature.gradient = [index.min(16) as u32 ^ (index.min(16) as u32 >> 1), 0, 0, 0];
    }
    assert!(super::super::live_fingerprint::dynamic(&source.windows[0]));
    assert!(!has_motion(source.windows[0].frames.iter().map(|f| &f.feature),true));
    assert!(align(&source, &timing, &binding, &remote[1..]).unwrap().two_window_estimate);
    assert!(align(&source, &timing, &binding, &remote[..2]).is_err());
}
#[test]
fn consistent_moving_edges_survive_transcoding_but_cannot_match_other_scenes() {
    let (source,timing,binding,mut remote)=fixture(450_000);
    for window in &mut remote {
        for frame in &mut window.frames {frame.feature.gradient[0]^=0x7fff;}
    }
    let measured=align(&source,&timing,&binding,&remote[..2]).unwrap();
    assert!(measured.offset.lower<=450_000 && measured.offset.upper>=450_000);
    for (index,frame) in remote[0].frames.iter_mut().enumerate(){frame.feature=feature(index as u64,77);}
    assert!(align(&source,&timing,&binding,&remote[..2]).is_err());
}
#[test]
fn sample_phase_does_not_create_false_subframe_precision() {
    let offset = 10 * HZ as i64;
    let (source, timing, binding, mut remote) = fixture(offset);
    for w in &mut remote {
        for f in &mut w.frames {
            f.media_pts90k += 2700;
        }
    }
    let result = align(&source, &timing, &binding, &remote).unwrap();
    assert!(result.offset.lower <= offset && result.offset.upper >= offset);
    assert!(result.offset.upper - result.offset.lower >= 9000);
}

fn quiet_split_recording() -> (ReferenceSet,RelayTimingSummary,AlignmentBinding,Vec<RemoteWindow>) {
    let (mut source,timing,binding,mut remote)=fixture(450_000);
    let mut observations=Vec::new();
    for (ordinal,(reference,window)) in source.windows.iter_mut().zip(&mut remote).take(2).enumerate() {
        let base=feature(0,ordinal as u64);
        for (index,(s,r)) in reference.frames.iter_mut().zip(&mut window.frames).enumerate() {
            s.feature=base.clone();
            s.feature.gradient[0]^=(1_u32<<(index*3/4))-1;
            r.feature=s.feature.clone();
            r.feature.gradient[2]^=3;
            r.uncertainty_ticks=450;
        }
        for frames in window.frames.chunks(12) {
            let mut half=window.clone();half.capture_id=Uuid::new_v4();half.seek_generation=1;
            half.frames=frames.to_vec();observations.push(half);
        }
    }
    (source,timing,binding,observations)
}

#[test]
fn whole_quiet_sequences_cross_request_edges_and_preserve_independent_uncertainty() {
    let (source,timing,binding,observed)=quiet_split_recording();
    assert!(align_sequences(&source,&timing,&binding,&observed[..3]).is_err());
    let measured=align_sequences(&source,&timing,&binding,&observed).unwrap();
    assert_eq!(measured.windows.len(),2);
    assert!(measured.offset.lower<450_000 && measured.offset.upper>450_000);
    assert!(measured.offset.upper-measured.offset.lower<=MAX_OFFSET_WIDTH);
    assert!(measured.windows.iter().all(|w|w.matched_frames>=20));
}

#[test]
fn a_reopened_archive_needs_its_original_edition_and_a_fresh_compatible_scene() {
    let (source,timing,binding,observed)=quiet_split_recording();
    let original=align_sequences(&source,&timing,&binding,&observed).unwrap();
    let key="selected-edition";
    let saved=SavedAlignment::from_measurement(key.into(),&original).unwrap();
    let selection=Uuid::new_v4();
    let dir=tempfile::tempdir().unwrap();
    {
        let vault=crate::cloud_recording::vault::Vault::open(dir.path()).unwrap();
        vault.write_replay_alignment(selection,&saved).unwrap();
        assert!(vault.read_replay_alignment(Uuid::new_v4()).is_none());
        assert!(!dir.path().join("cloud-recording/state.bin").exists());
    }
    let vault=crate::cloud_recording::vault::Vault::open(dir.path()).unwrap();
    let saved=vault.read_replay_alignment(selection).unwrap();
    assert!(!saved.belongs_to("edited-edition",&source));
    let mut changed=source.clone();changed.windows[0].segment_sha256="f".repeat(64);
    assert!(!saved.belongs_to(key,&changed));
    assert!(saved.confirm(key,&source,&timing,&binding,&[]).is_err());
    let mut fresh=observed[..2].to_vec();
    let mut reopened=binding.clone();reopened.document_epoch+=1;reopened.remote_source_id=Uuid::new_v4();
    for capture in &mut fresh {capture.capture_id=Uuid::new_v4();capture.document_epoch=reopened.document_epoch;capture.source_id=reopened.remote_source_id;}
    let fits=saved.confirm(key,&source,&timing,&reopened,&fresh).unwrap();
    assert!(fits.reconfirmed && fits.windows.len()==1);
    assert!(fits.offset.lower<=original.offset.lower && fits.offset.upper>=original.offset.upper);
    assert!(SavedAlignment::from_measurement(key.into(),&fits).is_none());
    for capture in &mut fresh {for f in &mut capture.frames {f.media_pts90k+=HZ;}}
    assert!(saved.confirm(key,&source,&timing,&reopened,&fresh).is_err());
}

#[test]
fn quiet_sequence_rejects_repetition_gaps_drift_and_foreign_observations() {
    let (source,timing,binding,observed)=quiet_split_recording();
    let mut repeated=observed.clone();
    for window in &observed[..2] {
        let mut duplicate=window.clone();duplicate.capture_id=Uuid::new_v4();
        for f in &mut duplicate.frames {f.media_pts90k+=50*HZ;}
        repeated.push(duplicate);
    }
    error(align_sequences(&source,&timing,&binding,&repeated),AlignmentError::Ambiguous);
    let mut drift=observed.clone();
    for w in &mut drift[2..] {for f in &mut w.frames {f.media_pts90k+=HZ;}}
    error(align_sequences(&source,&timing,&binding,&drift),AlignmentError::OffsetDisagreement);
    let mut gap=observed.clone();gap[0].frames.truncate(8);
    assert!(align_sequences(&source,&timing,&binding,&gap).is_err());
    let mut changed=observed.clone();changed[1].seek_generation+=1;
    error(align_sequences(&source,&timing,&binding,&changed),AlignmentError::Boundary);
    let mut changed=observed.clone();changed[1].ad_observed=true;
    error(align_sequences(&source,&timing,&binding,&changed),AlignmentError::Advertisement);
    let mut changed=observed.clone();changed[0].source_generation+=1;
    error(align_sequences(&source,&timing,&binding,&changed),AlignmentError::RemoteIdentity);
    let mut changed=observed;
    for w in &mut changed {for f in &mut w.frames {f.feature=feature(0,0);}}
    assert!(align_sequences(&source,&timing,&binding,&changed).is_err());
}
#[test]
fn two_distinct_windows_remain_explicit_and_unavailable_history_is_preserved() {
    let (mut source, mut timing, binding, mut remote) = fixture(10 * HZ as i64);
    source.windows.remove(1);
    source.incomplete = true;
    remote.remove(1);
    timing.sidecar_incomplete = true;
    let result = align(&source, &timing, &binding, &remote).unwrap();
    assert!(result.two_window_estimate);
    assert!(result.history_incomplete);
    assert_eq!(result.windows.len(), 2);
    remote.pop();
    error(
        align(&source, &timing, &binding, &remote),
        AlignmentError::InsufficientWindows,
    );
}
#[test]
fn advertisements_buffering_seek_boundaries_and_foreign_generation_are_rejected() {
    let (source, timing, binding, remote) = fixture(10 * HZ as i64);
    let mut changed = remote.clone();
    changed[1].ad_observed = true;
    error(
        align(&source, &timing, &binding, &changed),
        AlignmentError::Advertisement,
    );
    let mut changed = remote.clone();
    changed[1].seeking_observed = true;
    error(
        align(&source, &timing, &binding, &changed),
        AlignmentError::Boundary,
    );
    let mut changed = remote.clone();
    changed[1].buffering_observed = true;
    error(
        align(&source, &timing, &binding, &changed),
        AlignmentError::Boundary,
    );
    let mut changed = remote.clone();
    changed[1].source_generation += 1;
    error(
        align(&source, &timing, &binding, &changed),
        AlignmentError::RemoteIdentity,
    );
    let mut changed = remote.clone();
    changed[1].document_epoch += 1;
    error(
        align(&source, &timing, &binding, &changed),
        AlignmentError::RemoteIdentity,
    );
    let mut changed = remote.clone();
    changed[1].source_id = Uuid::new_v4();
    error(
        align(&source, &timing, &binding, &changed),
        AlignmentError::RemoteIdentity,
    );
    let mut changed = remote.clone();
    changed[1].video_id = "OtherVid__1".into();
    error(
        align(&source, &timing, &binding, &changed),
        AlignmentError::RemoteIdentity,
    );
    let mut changed = remote.clone();
    changed[1].seek_generation = 0;
    error(
        align(&source, &timing, &binding, &changed),
        AlignmentError::Boundary,
    );
    let mut changed = remote.clone();
    changed[1].capture_id = changed[0].capture_id;
    error(
        align(&source, &timing, &binding, &changed),
        AlignmentError::Boundary,
    );
    // Stable, separately requested increasing seek generations are intentional.
    assert!(align(&source, &timing, &binding, &remote).is_ok());
}
#[test]
fn static_or_periodic_content_cannot_choose_an_arbitrary_phase() {
    let (mut source, timing, binding, mut remote) = fixture(10 * HZ as i64);
    for f in &mut source.windows[0].frames {
        f.feature = feature(0, 0);
    }
    error(
        align(&source, &timing, &binding, &remote),
        AlignmentError::Static,
    );
    for (i, f) in source.windows[0].frames.iter_mut().enumerate() {
        f.feature = feature(i as u64 % 8, 0);
    }
    remote[0].frames.truncate(8);
    for (i, f) in remote[0].frames.iter_mut().enumerate() {
        f.feature = feature(i as u64, 0);
    }
    error(
        align(&source, &timing, &binding, &remote),
        AlignmentError::Ambiguous,
    );
}
#[test]
fn repeated_windows_and_reused_content_do_not_supply_independent_anchors() {
    let (mut source, timing, binding, remote) = fixture(10 * HZ as i64);
    let features: Vec<_> = source.windows[0]
        .frames
        .iter()
        .map(|f| f.feature.clone())
        .collect();
    for (frame, feature) in source.windows[1].frames.iter_mut().zip(&features) {
        frame.feature = feature.clone();
    }
    error(
        align(&source, &timing, &binding, &remote),
        AlignmentError::Ambiguous,
    );
    let (source, timing, binding, mut remote) = fixture(10 * HZ as i64);
    for (frame, feature) in remote[1].frames.iter_mut().zip(features) {
        frame.feature = feature;
    }
    error(
        align(&source, &timing, &binding, &remote),
        AlignmentError::ReusedWindow,
    );
}
#[test]
fn drifting_or_edited_remote_timeline_is_not_repaired_with_wallclock() {
    let (source, timing, binding, mut remote) = fixture(10 * HZ as i64);
    for frame in &mut remote[1].frames {
        frame.media_pts90k += HZ;
    }
    error(
        align(&source, &timing, &binding, &remote),
        AlignmentError::OffsetDisagreement,
    );
}
#[test]
fn unknown_transport_ownership_and_partial_collection_do_not_gain_authority() {
    let (source, timing, binding, remote) = fixture(10 * HZ as i64);
    let mut bad = source.clone();
    bad.run_id = Uuid::new_v4();
    error(
        align(&bad, &timing, &binding, &remote),
        AlignmentError::SourceIdentity,
    );
    let mut bad = source.clone();
    bad.queue_dropped = 1;
    error(
        align(&bad, &timing, &binding, &remote),
        AlignmentError::IncompleteSource,
    );
    let mut bad = source.clone();
    bad.decode_failures = 1;
    error(
        align(&bad, &timing, &binding, &remote),
        AlignmentError::IncompleteSource,
    );
    let mut bad = source.clone();
    bad.windows[1].source_origin_ticks = 1;
    error(
        align(&bad, &timing, &binding, &remote),
        AlignmentError::SourceShape,
    );
    let mut bad = timing.clone();
    bad.transport_complete = false;
    error(
        align(&source, &bad, &binding, &remote),
        AlignmentError::IncompleteSource,
    );
    let mut bad = timing.clone();
    bad.stream_id = Some(Uuid::new_v4());
    error(
        align(&source, &bad, &binding, &remote),
        AlignmentError::SourceIdentity,
    );
}
#[test]
fn clock_bounds_uncertainty_and_missing_observations_never_default_to_zero() {
    let (source, timing, binding, remote) = fixture(0);
    error(
        align(&source, &timing, &binding, &[]),
        AlignmentError::InsufficientWindows,
    );
    let mut bad = remote.clone();
    bad[0].frames[0].media_pts90k = u64::MAX;
    error(
        align(&source, &timing, &binding, &bad),
        AlignmentError::Clock,
    );
    let mut bad = remote.clone();
    bad[0].frames[0].uncertainty_ticks = 0;
    error(
        align(&source, &timing, &binding, &bad),
        AlignmentError::Uncertainty,
    );
    let mut bad = remote.clone();
    bad[0].frames[0].uncertainty_ticks = MAX_REMOTE_UNCERTAINTY + 1;
    error(
        align(&source, &timing, &binding, &bad),
        AlignmentError::Uncertainty,
    );
    let mut bad = remote.clone();
    bad[0].frames[1].media_pts90k = bad[0].frames[0].media_pts90k;
    error(
        align(&source, &timing, &binding, &bad),
        AlignmentError::Clock,
    );
    let mut bad = remote.clone();
    for f in &mut bad[1].frames {
        f.feature = feature(f.media_pts90k, 777);
    }
    error(
        align(&source, &timing, &binding, &bad),
        AlignmentError::NoMatch,
    );
}
#[test]
fn compositor_uncertainty_is_retained_and_excessive_measurement_is_refused() {
    let (source, timing, binding, mut remote) = fixture(10 * HZ as i64);
    for window in &mut remote {
        for frame in &mut window.frames {
            frame.uncertainty_ticks = 6_000;
        }
    }
    let result = align(&source, &timing, &binding, &remote).unwrap();
    assert!(result.offset.upper - result.offset.lower >= 21_000);
    for frame in &mut remote[1].frames {
        frame.uncertainty_ticks = 22_500;
    }
    error(
        align(&source, &timing, &binding, &remote),
        AlignmentError::Uncertainty,
    );
}
