//! SOOP-only source position projection using saved normalized public UUIDs.
//! Official appearance/assets remain in the original ReplayChatItem unchanged.
use super::*;
use crate::platform_media::replay_chat::{ReplayChatItem,ReplayChatPage};
use timing::EventPosition;
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub(crate) struct SoopSourceChatPage {
    pub page:ReplayChatPage,
    pub positions:Vec<SoopSourceChatItem>,
    pub remote_anchor:&'static str,
}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub(crate) struct SoopSourceChatItem {
    pub id:String,
    pub position:Option<SoopSourceChatPosition>,
    pub unmapped_reason:Option<&'static str>,
}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub(crate) struct SoopSourceChatPosition {
    pub source_ticks90k:u64,pub transport_ticks90k:u64,pub service:u16,
    #[serde(skip_serializing_if="Option::is_none")]
    pub observation_sequence:Option<u64>,
    #[serde(skip_serializing_if="Option::is_none")]
    pub native_receipt_sequence:Option<u64>,
    #[serde(skip_serializing_if="Option::is_none")]
    pub player_read_delay_ns:Option<u64>,
    pub segment_ordinal:u64,pub segment_sha256:String,pub numeric_uncertainty_ticks90k:u32,
    pub presentation_uncertainty:&'static str,
}
fn identity(item:&ReplayChatItem)->Option<&str>{item.relay_message_id_sha256.as_deref()}
impl LiveHistoryLease {
    /// No page-provided identity/path and no receive-time fallback. This method
    /// consumes the existing source parser while all history files stay pinned.
    pub(crate) fn soop_source_chat_page(&self,cursor:Option<&str>,limit:usize)->Result<SoopSourceChatPage,CloudError>{
        let _active=self.work.begin()?;self.valid()?;
        if self.provider!="soop"{return Err(unavailable());}
        let LiveHistoryPage::Soop(page)=self.page(cursor,limit)? else{return Err(unavailable());};
        let ids:Vec<_>=page.items.iter().map(identity).collect();
        let clocks=self.timing.soop_event_clocks(&ids,&self.work.cancel).map_err(|_|unavailable())?;
        if clocks.len() != page.items.len() { return Err(unavailable()); }
        let mut points = Vec::new();
        let prepared = page.items.iter().zip(clocks).map(|(item,clock)| {
            let (ticks,service,dispatch,receipt,delay) = match clock {
                EventPosition::Source {ticks90k,service,observation_sequence} =>
                    (ticks90k,service,Some(observation_sequence),None,None),
                EventPosition::GiftRead {ticks90k,service,receipt_sequence,read_delay_ns} => {
                    if item.kind != "donation" || item.soop_gift.as_ref().is_none_or(|g|g.service()!=service) {
                        return Err("incompatible_event_source_clock");
                    }
                    (ticks90k,service,None,Some(receipt_sequence),Some(read_delay_ns))
                }
                EventPosition::Unknown(reason) => return Err(reason),
            };
            let index = points.len();
            points.push(ticks);
            Ok((index,service,dispatch,receipt,delay))
        }).collect::<Vec<_>>();
        let mapped=self.timing.map_video_observations(&points,&self.work.cancel).map_err(|_|unavailable())?;
        if mapped.len() != points.len() { return Err(unavailable()); }
        let mut positions=Vec::with_capacity(prepared.len());
        for (item, prepared_clock) in page.items.iter().zip(prepared) {
            let result = prepared_clock.and_then(|(index,service,dispatch,receipt,delay)| {
                let point = mapped[index].as_ref().ok_or("outside_acknowledged_envelope")?;
                let uncertainty = 2 + delay.map_or(0,|ns|(ns*90_000).div_ceil(1_000_000_000) as u32);
                Ok(SoopSourceChatPosition {
                    source_ticks90k:points[index],transport_ticks90k:point.transport_ticks90k,service,
                    observation_sequence:dispatch,native_receipt_sequence:receipt,player_read_delay_ns:delay,
                    segment_ordinal:point.ordinal,segment_sha256:point.segment_sha256.clone(),
                    numeric_uncertainty_ticks90k:uncertainty,presentation_uncertainty:"unknown",
                })
            });
            let (position,unmapped_reason)=match result {Ok(value)=>(Some(value),None),Err(reason)=>(None,Some(reason))};
            positions.push(SoopSourceChatItem{id:item.id.clone(),position,unmapped_reason});
        }
        self.valid()?;Ok(SoopSourceChatPage{page,positions,remote_anchor:"unknown"})
    }
}
