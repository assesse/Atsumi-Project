//! Read the visible player's media clock for a gift committed by the native
//! receiver. SOOP can issue different gift UUIDs to the two connections.
use super::*;
use crate::platform_media::replay_chat::NormalizedChatEvent;

// A dropped or late optional read leaves the gift in the full history.
const MAX_DELAY_NS: u64 = 150_000_000;
const MAX_QUEUED: usize = 8;

struct Gift {
    hash: String,
    service: u16,
    receipt: u64,
    received_ns: u64,
}

#[derive(Default)]
pub(in crate::platform_media::relay_chat) struct GiftProbes {
    queue: VecDeque<Gift>,
    pending: Option<(Uuid, u64, Gift)>,
}

impl Sink {
    pub(in crate::platform_media) fn request_gift_clock(&self, event: &NormalizedChatEvent, receipt: Receipt) {
        if event.kind != "donation" { return; }
        let (Some(gift), Some(hash), Some(received_ns)) =
            (&event.soop_gift, &event.message_id, receipt.monotonic_ns) else { return };
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) { return; }
        let service = gift.service();
        let mut probes = self.0.gift_clocks.lock().unwrap_or_else(|e| e.into_inner());
        if probes.queue.len() < MAX_QUEUED {
            probes.queue.push_back(Gift { hash: hash.clone(), service, receipt: receipt.sequence, received_ns });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn normal_gift() -> NormalizedChatEvent {
        let raw = json!({"kind":"donation","nickname":"Viewer","text":"","messageId":"native-public-gift",
            "extra":{"service":18,"soopGift":{"kind":"balloon","count":10,"relay":false,"isDefault":true}}});
        crate::platform_media::replay_chat::normalize_public_line("soop", &serde_json::to_vec(&raw).unwrap()).unwrap().remove(0)
    }
    fn clock() -> ClockSample {
        serde_json::from_value(json!({"sourceTimeSeconds":12.25,"currentTimeSeconds":14.25,"timestampOffsetSeconds":2.,
            "performanceNowMs":50.,"playbackRate":1.,"paused":false,"seeking":false,"readyState":4})).unwrap()
    }
    #[test]
    fn native_gift_clock_requires_its_own_nonce_a_visible_playing_source_and_a_prompt_read() {
        let (lease, _temp) = test_fixture();
        let sink=lease.sink.as_ref().unwrap();
        let timing=lease.timing();
        let at=timing.core.started;
        let gift=normal_gift();
        let receipt=Receipt{sequence:5,monotonic_ns:Some(1_000_000)};
        sink.request_gift_clock(&gift,receipt);
        assert!(timing.gift_probe(at).is_none());
        let nonce=timing.gift_probe(at+Duration::from_millis(4)).unwrap();
        assert!(!timing.observe_gift(Uuid::new_v4(),Some(clock()),true,at+Duration::from_millis(5)));
        assert!(timing.observe_gift(nonce,Some(clock()),true,at+Duration::from_millis(6)));
        assert!(!timing.observe_gift(nonce,Some(clock()),true,at+Duration::from_millis(7)));
        for (visible,paused,seek,delay) in [(false,false,false,8),(true,true,false,8),(true,false,true,8),(true,false,false,152)] {
            sink.request_gift_clock(&gift,receipt);
            let nonce=timing.gift_probe(at+Duration::from_millis(7)).unwrap();
            let mut sample=clock();sample.paused=paused;sample.seeking=seek;
            assert!(!timing.observe_gift(nonce,Some(sample),visible,at+Duration::from_millis(delay)));
        }
        sink.request_gift_clock(&gift,receipt);
        assert!(timing.gift_probe(at+Duration::from_millis(152)).is_none());
    }
}

impl RelayTimingSink {
    pub(crate) fn gift_probe(&self, now: Instant) -> Option<Uuid> {
        let now = self.ns(now)?;
        let mut probes = self.core.gift_clocks.lock().unwrap_or_else(|e| e.into_inner());
        if probes.pending.as_ref().is_some_and(|(_, _, gift)| now.saturating_sub(gift.received_ns) <= MAX_DELAY_NS) { return None; }
        probes.pending = None;
        while let Some(next) = probes.queue.front() {
            // A receiver can enqueue between the manager's clock sample and this lock.
            let age = now.checked_sub(next.received_ns)?;
            let gift = probes.queue.pop_front()?;
            if age <= MAX_DELAY_NS {
                let nonce = Uuid::new_v4();
                probes.pending = Some((nonce, now, gift));
                return Some(nonce);
            }
        }
        None
    }

    pub(crate) fn observe_gift(&self, nonce: Uuid, sample: Option<ClockSample>, visible: bool, now: Instant) -> bool {
        let mut probes = self.core.gift_clocks.lock().unwrap_or_else(|e| e.into_inner());
        if probes.pending.as_ref().is_none_or(|(id, _, _)| *id != nonce) { return false; }
        let Some((_, before, gift)) = probes.pending.take() else { return false };
        drop(probes);
        let Some(after) = self.ns(now) else { return false };
        if !visible || before > after || after.saturating_sub(gift.received_ns) > MAX_DELAY_NS { return false; }
        let Some(sample) = sample.filter(|s| s.valid() && !s.paused && !s.seeking && s.ready_state >= 2 && s.playback_rate == 1.) else { return false };
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.ended { return false; }
        self.record(&mut state, "native_gift_observation", json!({
            "nonce":nonce, "messageIdSha256":gift.hash, "service":gift.service, "receiptSequence":gift.receipt,
            "receivedNs":gift.received_ns, "nativeBeforeNs":before, "nativeAfterNs":after,
            "sample":sample.value(), "liveVisible":true, "quality":"native-gift-player-read", "archiveMapping":null
        }))
    }
}
