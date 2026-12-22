//! Opt-in passive measurement: samples only this owned official player while it
//! plays. It never seeks, resumes, unmutes, changes speed or touches another view.
//! Failure/insufficient overlap stays unknown; no timing is inferred from length.
use super::{CloudError,live_alignment::{self, WindowMatch},live_replay_session::{LiveReplaySession, observation}};
use crate::youtube::original::NativeFrameWindow;
use std::{sync::atomic::Ordering,time::{Duration,Instant}};
const MAX_CALLS:usize=24;
const MAX_SECONDS:u64=210;
fn insufficient_overlap()->CloudError {
    CloudError::new("CLOUD_LIVE_ALIGNMENT_NO_MATCH","재생된 장면과 저장된 비교 구간의 일치를 확인하지 못했습니다.",true)
}
impl LiveReplaySession {
    pub(super) fn measure_worker(&self){
        let result=self.observe_alignment();
        self.release_samples();
        if result.is_err(){self.clear_alignment();}
        if let Ok(mut error)=self.measure_error.lock(){*error=result.err();}
        self.measuring.store(false,Ordering::Release);
    }
    fn measurement_check(&self,deadline:Instant)->Result<(),CloudError>{
        self.valid()?;
        if self.measure_cancel.load(Ordering::Acquire){return Err(CloudError::cancelled());}
        if Instant::now()>=deadline{return Err(CloudError::new("CLOUD_LIVE_ALIGNMENT_TIMEOUT","현재 재생 구간에서 동기화를 확인하지 못했습니다. 영상과 기록은 보존됩니다.",true));}
        Ok(())
    }
    fn observe_alignment(&self)->Result<(),CloudError>{
        let deadline=Instant::now()+Duration::from_secs(MAX_SECONDS);
        self.measurement_check(deadline)?;
        let reference=self.history.references()?.ok_or_else(||CloudError::new("CLOUD_LIVE_ALIGNMENT_SOURCE","이 전송에는 장면 비교 기록이 없습니다. 저장된 채팅은 열어 볼 수 있습니다.",false))?;
        if reference.references().windows.len() < 2 || !reference.references().supported_window_count()
            || !reference.timing().transport_complete || reference.timing().timing_incomplete {
            return Err(CloudError::new("CLOUD_LIVE_ALIGNMENT_SOURCE_INCOMPLETE","장면 비교 기록이 충분하지 않아 동기화를 확정할 수 없습니다.",false));
        }
        let mut matches: Vec<(WindowMatch, NativeFrameWindow)> = Vec::new();
        let mut captures:Vec<NativeFrameWindow>=Vec::new();
        let reference_gap=reference.references().windows.windows(2)
            .filter_map(|p|Some(p[1].frames.first()?.pts90k.saturating_sub(p[0].frames.last()?.pts90k))).min().unwrap_or(u64::MAX);
        let mut source_checked = false;
        let mut edition_attempts = 0;
        let mut edition_key = None;
        let mut saved_alignment = None;
        let mut next_reference_time = None::<f64>;
        let mut first_sample_failure = None::<Instant>;
        // Each native sample covers about two seconds. On short replays the
        // old fixed two-second gap could skip a whole source reference.
        let gap_seconds = ((self.opened.duration_seconds - 2. * MAX_CALLS as f64)
            / (MAX_CALLS - 1) as f64).clamp(0., 2.);
        let mut calls=0;
        loop{
            self.measurement_check(deadline)?;
            let clock=self.content_clock()?;
            if clock.as_ref().is_some_and(|c|c.fields.ended)||calls>=MAX_CALLS{
                return Err(insufficient_overlap());
            }
            let eligible=clock.as_ref().is_some_and(|c|!c.fields.paused&&!c.fields.seeking&&!c.fields.buffering);
            if !eligible{std::thread::sleep(Duration::from_millis(50));continue;}
            if let Some(target) = next_reference_time {
                if clock.as_ref().and_then(|c| c.fields.current_time).is_some_and(|t| t < target) {
                    std::thread::sleep(Duration::from_millis(40));
                    continue;
                }
                next_reference_time = None;
            }
            if !source_checked {
                let binding = self.alignment_binding(reference)?;
                live_alignment::validate_source(reference.references(), reference.timing(), &binding)
                    .map_err(|_| CloudError::new("CLOUD_LIVE_ALIGNMENT_SOURCE_INCOMPLETE","장면 비교 기록을 검증하지 못했습니다.",false))?;
                source_checked = true;
            }
            // The official clock can become ready just before the first
            // drawable frame, or a compositor callback can miss a frame.
            // A rejected window supplies no evidence and does not consume a
            // slot reserved for an actual observation.
            let window=match self.sample() {
                Ok(window) => { first_sample_failure = None; window }
                Err(error) if matches!(error.code.as_str(),
                    "CLOUD_LIVE_REMOTE_FRAME_NOT_READY" | "CLOUD_LIVE_REMOTE_FRAME_CLOCK") => {
                    if first_sample_failure.get_or_insert_with(Instant::now).elapsed() >= Duration::from_secs(6) {
                        return Err(error);
                    }
                    std::thread::sleep(Duration::from_millis(60));
                    continue;
                }
                Err(error) if error.code=="CLOUD_LIVE_REMOTE_FRAME_SOURCE_CHANGED" => {
                    let after=self.content_clock()?;
                    if clock.as_ref().zip(after.as_ref()).is_some_and(|(a,b)|b.fields.ended
                        && a.document_epoch==b.document_epoch && a.fields.source_id==b.fields.source_id
                        && a.fields.source_generation==b.fields.source_generation && a.fields.seek_generation==b.fields.seek_generation) {
                        return Err(insufficient_overlap());
                    }
                    return Err(error);
                }
                Err(error) => return Err(error),
            };
            // Preserve the first drawable scene before querying optional revision metadata.
            if edition_key.is_none() && edition_attempts < 3 {
                edition_attempts += 1;
                edition_key = self.replay_edition_key(reference);
                saved_alignment = edition_key.as_deref().and_then(|key| self.saved_alignment(key, reference));
                #[cfg(test)]
                if std::env::var("ATSUMI_EXISTING_COLD_MEASUREMENT_QA").as_deref()==Ok(self.opened.selection_id.as_str()) { saved_alignment=None; }
            }
            #[cfg(test)]
            if std::env::var("ATSUMI_TRACE_PASSIVE_OWNER_QA").is_ok_and(|selection|selection==self.opened.selection_id) {
                // Compact numeric evidence from this one admitted observation, without a second network replay.
                eprintln!("PASSIVE_NUMERIC_WINDOW {}",serde_json::json!({
                    "source":window.source_id,"epoch":window.document_epoch,"generation":window.source_generation,"seek":window.seek_generation,
                    "frames":window.frames.iter().map(|f|serde_json::json!([f.media_pts90k,f.uncertainty_ticks,f.feature.gradient,f.feature.mean,f.feature.spread])).collect::<Vec<_>>()
                }));
            }
            calls+=1;
            self.measurement_check(deadline)?;
            let mut current = Vec::new();
            for part in parts(&window, calls == 1) {
                let Ok(fit) = live_alignment::match_reference(reference.references(), &observation(part.clone())) else { continue };
                if calls==1 && current.iter().any(|(prior,_):&(WindowMatch,NativeFrameWindow)|prior.source_ordinal==fit.source_ordinal && prior.offset==fit.offset) {continue;}
                for (earlier, prior) in &matches {
                    if earlier.source_ordinal < fit.source_ordinal && earlier.offset.lower <= fit.offset.upper
                        && fit.offset.lower <= earlier.offset.upper {
                        self.measurement_check(deadline)?;
                        if self.measure(vec![prior.clone(), part.clone()]).is_ok() {
                            self.measurement_check(deadline)?;
                            self.remember_alignment(reference, edition_key.as_deref());
                            return Ok(());
                        }
                    }
                }
                current.push((fit, part));
            }
            #[cfg(test)]
            if std::env::var("ATSUMI_EXISTING_LIVE_ALIGNMENT_QA").as_deref() == Ok("existing-selected-normal-playback") {
                eprintln!("passive archive sample {}–{} ticks, zero-phase diagnostics {:?}, source ordinal and offset bounds {:?}",
                    window.frames.first().map_or(0,|f|f.media_pts90k), window.frames.last().map_or(0,|f|f.media_pts90k),
                    live_alignment::qa_overlap(reference.references(),&observation(window.clone())),
                    current.iter().map(|(m,_)|(m.source_ordinal,m.offset.lower,m.offset.upper)).collect::<Vec<_>>());
            }
            // Aim the next passive sample at a different saved reference. This
            // only schedules observation; both windows still have to match.
            if let Some((fit,_)) = current.iter().min_by_key(|(fit,_)|fit.mean_hamming_milli) {
                if let Some(first) = reference.references().windows.iter().find(|w|w.ordinal>fit.source_ordinal).and_then(|w|w.frames.first()) {
                    let offset = (fit.offset.lower as f64 + fit.offset.upper as f64) / 2.;
                    let media_end = clock.as_ref().and_then(|c|c.fields.duration).unwrap_or(self.opened.duration_seconds);
                    let target = ((first.pts90k as f64 - offset) / 90_000. - 0.12).min(media_end - 2.45);
                    let current_time = window.frames.last().map_or(0.,|f|f.media_pts90k as f64 / 90_000.);
                    if target > current_time && target - current_time < deadline.saturating_duration_since(Instant::now()).as_secs_f64() - 3. {
                        if saved_alignment.is_none() { next_reference_time = Some(target); }
                    }
                }
            }
            matches.extend(current);
            let last_pts=window.frames.last().map_or(0,|f|f.media_pts90k);
            captures.push(window);
            if let (Some(saved), Some(key)) = (saved_alignment.as_ref(), edition_key.as_deref()) {
                if self.confirm_reopened(reference, saved, key, &captures)? {
                    self.measurement_check(deadline)?;
                    return Ok(());
                }
            }
            if captures.len()>=2 && captures[0].frames.first().is_some_and(|f|last_pts.saturating_sub(f.media_pts90k)>=reference_gap)
                && self.measure_sequences(&captures)? {
                self.measurement_check(deadline)?;
                self.remember_alignment(reference, edition_key.as_deref());
                return Ok(());
            }
            let next=(Instant::now()+Duration::from_secs_f64(gap_seconds)).min(deadline);
            while Instant::now()<next{self.measurement_check(deadline)?;std::thread::sleep(Duration::from_millis(50));}
        }
    }
}
fn part_ranges(count:usize,opening:bool)->impl Iterator<Item=std::ops::Range<usize>> {
    // The first observation can start inside the opening reference. All of its
    // contiguous ranges still belong to that one native capture, never two anchors.
    let mut widths=if opening {(8..=count).collect()}else{vec![count,16,12,9,8]};
    widths.sort_unstable_by(|a,b| b.cmp(a));
    widths.dedup();
    widths.into_iter().filter(move|&width|width>=8&&width<=count).flat_map(move|width|{
        let last=count-width;
        (0..=last).filter(move|&start|opening||start%2==0||start==last).map(move|start|start..start+width)
    })
}
fn parts(window:&NativeFrameWindow,opening:bool)->impl Iterator<Item=NativeFrameWindow>+'_ {
    part_ranges(window.frames.len(),opening).map(move|range|{
        let mut part=window.clone();part.frames=window.frames[range].to_vec();part
    })
}
#[cfg(test)]
mod tests {
    use super::part_ranges;
    #[test]
    fn late_opening_includes_each_admissible_native_subwindow_once() {
        let open=part_ranges(21,true).collect::<Vec<_>>();
        assert_eq!(open.len(),105);
        for width in 8..=21 {for start in 0..=21-width {
            assert_eq!(open.iter().filter(|r|r.start==start&&r.end==start+width).count(),1);
        }}
        assert!(!part_ranges(21,false).any(|r|r==(3..14)));
        assert_eq!(part_ranges(7,true).count(),0);
    }
}

