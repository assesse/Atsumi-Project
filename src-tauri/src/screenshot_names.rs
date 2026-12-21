//! Display names are labels only. Media identity and ownership use the original IDs.
pub(crate) fn filename(provider: &str, channel: &str, created_ms: u64, id: &str) -> String {
    let label = match provider {
        "chzzk" => "치지직",
        "youtube" => "YouTube",
        "soop" => "SOOP",
        _ => "Atsumi",
    };
    // KST, independent of the PC's current timezone. Only Windows-safe leaf names.
    let time = i64::try_from(created_ms)
        .ok()
        .and_then(chrono::DateTime::from_timestamp_millis)
        .and_then(|dt| dt.checked_add_signed(chrono::TimeDelta::hours(9)))
        .map(|dt| dt.format("%Y-%m-%d_%H-%M-%S-%3f").to_string())
        .unwrap_or_else(|| "0000-00-00_00-00-00-000".into());
    let cleaned: String = channel
        .chars()
        .map(|c| {
            if c.is_control()
                || "<>:\"/\\|?*".contains(c)
                || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            {
                ' '
            } else {
                c
            }
        })
        .collect();
    let owner: String = cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(32)
        .collect();
    let owner = owner.trim_matches([' ', '.']);
    let owner = if owner.is_empty()
        || (owner.len() == 32 && owner.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        "스크린샷"
    } else {
        owner
    };
    let suffix: String = id
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .take(10)
        .collect();
    format!("{time}_{label}_{owner}_{suffix}.png")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn screenshot_names_share_kst_and_never_accept_directories() {
        for (provider, label) in [
            ("youtube", "YouTube"),
            ("soop", "SOOP"),
            ("chzzk", "치지직"),
        ] {
            let name = filename(provider, "../고다요:<?>", 54_000_045, "abcdef12-3456-7890");
            assert_eq!(
                name,
                format!("1970-01-02_00-00-00-045_{label}_고다요_abcdef1234.png")
            );
            assert_eq!(std::path::Path::new(&name).components().count(), 1);
        }
    }
}
