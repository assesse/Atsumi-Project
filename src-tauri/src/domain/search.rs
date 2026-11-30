use serde::{Deserialize, Serialize};

use super::{GalleryId, ValidationError};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    Korean,
    Japanese,
    Chinese,
    English,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchSort {
    Recent,
    PopularToday,
    PopularWeek,
    PopularMonth,
    PopularYear,
    Random,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchRequest {
    pub text: String,
    pub include_tags: Vec<String>,
    pub exclude_tags: Vec<String>,
    pub languages: Vec<Language>,
    pub sort: SearchSort,
    pub page_size: u32,
}

impl SearchRequest {
    pub fn normalized(mut self) -> Result<Self, ValidationError> {
        self.text = self.text.trim().to_lowercase();
        if self.text.len() > 500 {
            return Err(ValidationError::new("text", "must be at most 500 bytes"));
        }
        if !(1..=200).contains(&self.page_size) {
            return Err(ValidationError::new(
                "pageSize",
                "must be between 1 and 200",
            ));
        }

        self.include_tags = normalize_search_tags(self.include_tags, "includeTags")?;
        self.exclude_tags = normalize_search_tags(self.exclude_tags, "excludeTags")?;
        self.languages.sort_unstable();
        self.languages.dedup();
        Ok(self)
    }

    pub fn with_global_tags(
        mut self,
        include_tags: &[String],
        exclude_tags: &[String],
    ) -> Result<Self, ValidationError> {
        self.include_tags.extend_from_slice(include_tags);
        self.exclude_tags.extend_from_slice(exclude_tags);
        let mut merged = self.normalized()?;
        let excluded = merged
            .exclude_tags
            .iter()
            .collect::<std::collections::BTreeSet<_>>();
        merged.include_tags.retain(|tag| !excluded.contains(tag));
        Ok(merged)
    }
}

pub(crate) fn normalize_search_tags(
    tags: Vec<String>,
    field: &'static str,
) -> Result<Vec<String>, ValidationError> {
    if tags.len() > 100 {
        return Err(ValidationError::new(field, "must contain at most 100 tags"));
    }

    let mut normalized = Vec::with_capacity(tags.len());
    for tag in tags {
        let tag = tag.trim().to_lowercase();
        if tag.is_empty() {
            return Err(ValidationError::new(field, "must not contain empty tags"));
        }
        if tag.len() > 200 {
            return Err(ValidationError::new(
                field,
                "each tag must be at most 200 bytes",
            ));
        }
        normalized.push(tag);
    }
    normalized.sort_unstable();
    normalized.dedup();
    Ok(normalized)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GallerySummary {
    #[serde(deserialize_with = "deserialize_summary_gallery_id")]
    pub id: GalleryId,
    pub title: String,
    pub artist: String,
    /// Display-only participation metadata. Keep `artist` as the source's
    /// original first name for existing grouping and search behavior.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artists: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    pub series: Vec<String>,
    pub characters: Vec<String>,
    pub pages: u32,
    pub language: Language,
    pub tags: Vec<String>,
    pub published_rank: u32,
    pub popularity: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_key: Option<String>,
    pub thumbnail_width: u32,
    pub thumbnail_height: u32,
}

impl GallerySummary {
    /// Keep raw discoveries durable: tag rules are a reversible projection,
    /// not permanent exclusions or incremental-discovery checkpoints.
    pub fn matches_search_tags(&self, include: &[String], exclude: &[String]) -> bool {
        if include.is_empty() && exclude.is_empty() {
            return true;
        }
        let mut tokens = self
            .tags
            .iter()
            .map(|tag| search_rule_token(tag))
            .collect::<std::collections::HashSet<_>>();
        for artist in std::iter::once(&self.artist).chain(self.artists.iter()) {
            tokens.insert(search_rule_token(&format!("artist:{artist}")));
        }
        if let Some(group) = &self.group {
            tokens.insert(search_rule_token(&format!("group:{group}")));
        }
        for series in &self.series {
            tokens.insert(search_rule_token(&format!("series:{series}")));
        }
        for character in &self.characters {
            tokens.insert(search_rule_token(&format!("character:{character}")));
        }
        tokens.insert(format!(
            "language:{}",
            match self.language {
                Language::Korean => "korean",
                Language::Japanese => "japanese",
                Language::Chinese => "chinese",
                Language::English => "english",
            }
        ));
        let excluded = exclude
            .iter()
            .map(|tag| search_rule_token(tag))
            .collect::<std::collections::HashSet<_>>();
        !excluded.iter().any(|tag| tokens.contains(tag))
            && include
                .iter()
                .map(|tag| search_rule_token(tag))
                .all(|tag| excluded.contains(&tag) || tokens.contains(&tag))
    }
}

fn search_rule_token(value: &str) -> String {
    let normalized = value
        .trim()
        .to_lowercase()
        .replace("\\_", "_")
        .replace('_', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("_");
    normalized
        .strip_prefix("tag:")
        .unwrap_or(&normalized)
        .to_owned()
}

fn deserialize_summary_gallery_id<'de, D>(deserializer: D) -> Result<GalleryId, D::Error>
where
    D: serde::Deserializer<'de>,
{
    GalleryId::new(i64::deserialize(deserializer)?).map_err(serde::de::Error::custom)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryPage {
    pub page: u32,
    pub total_pages: u32,
    pub items: Vec<GallerySummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSubmission {
    pub query_id: String,
    pub first_page: GalleryPage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryIdBounds {
    pub min_id: u64,
    pub max_id: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NeighborhoodScope {
    SelectedLanguages,
    AllLanguages,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NeighborhoodSearchRequest {
    #[serde(deserialize_with = "deserialize_summary_gallery_id")]
    pub anchor_id: GalleryId,
    pub scope: NeighborhoodScope,
    pub languages: Vec<Language>,
    pub page_size: u32,
}

impl NeighborhoodSearchRequest {
    pub fn normalized(mut self) -> Result<Self, ValidationError> {
        if !(1..=200).contains(&self.page_size) {
            return Err(ValidationError::new(
                "pageSize",
                "must be between 1 and 200",
            ));
        }
        self.languages.sort_unstable();
        self.languages.dedup();
        Ok(self)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NeighborhoodSearchSubmission {
    pub query_id: String,
    pub anchor_id: GalleryId,
    pub anchor_page: u32,
    pub first_page: GalleryPage,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NeighborhoodWindowPlan {
    pub ids: Vec<u64>,
    pub anchor_page: u32,
    pub page_lead_offset: Option<usize>,
}

pub fn plan_neighborhood_window(
    ordered_desc: &[u64],
    anchor_id: u64,
    page_size: usize,
    max_pages_each_side: usize,
) -> NeighborhoodWindowPlan {
    let page_size = page_size.max(1);
    let mut ids_source = ordered_desc.to_vec();
    let anchor_idx = match ids_source.binary_search_by(|probe| anchor_id.cmp(probe)) {
        Ok(index) => index,
        Err(insert_at) => {
            ids_source.insert(insert_at, anchor_id);
            insert_at
        }
    };
    let half = page_size.saturating_sub(1) / 2;
    let desired_before = max_pages_each_side
        .saturating_mul(page_size)
        .saturating_add(half);
    let window_start = anchor_idx.saturating_sub(desired_before);
    let anchor_local = anchor_idx - window_start;
    let after_on_anchor_page = page_size.saturating_sub(half);
    let desired_after = max_pages_each_side
        .saturating_mul(page_size)
        .saturating_add(after_on_anchor_page);
    let window_end = anchor_idx
        .saturating_add(desired_after)
        .min(ids_source.len());
    let ids = ids_source[window_start..window_end].to_vec();

    let (anchor_page, page_lead_offset) = if anchor_local <= half {
        (1_u32, None)
    } else {
        let anchor_page_start = anchor_local - half;
        let full_before = anchor_page_start / page_size;
        let lead_rem = anchor_page_start % page_size;
        if lead_rem == 0 {
            ((full_before + 1) as u32, None)
        } else {
            ((full_before + 2) as u32, Some(lead_rem))
        }
    };

    NeighborhoodWindowPlan {
        ids,
        anchor_page,
        page_lead_offset,
    }
}

pub fn neighborhood_page_slice(
    total_items: usize,
    page: u32,
    page_size: usize,
    page_lead_offset: Option<usize>,
) -> (usize, usize, u32) {
    let page_size = page_size.max(1);
    if total_items == 0 {
        return (0, 0, 0);
    }
    match page_lead_offset.filter(|&lead| lead > 0 && lead < total_items) {
        Some(lead) => {
            let total_pages = (1 + (total_items - lead).div_ceil(page_size)) as u32;
            if page <= 1 {
                (0, lead.min(total_items), total_pages)
            } else {
                let start = lead
                    .saturating_add((page as usize - 2).saturating_mul(page_size))
                    .min(total_items);
                let end = start.saturating_add(page_size).min(total_items);
                (start, end, total_pages)
            }
        }
        None => {
            let total_pages = total_items.div_ceil(page_size) as u32;
            let start = (page as usize - 1)
                .saturating_mul(page_size)
                .min(total_items);
            let end = start.saturating_add(page_size).min(total_items);
            (start, end, total_pages)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GalleryIdRangeFilter {
    pub min: Option<u64>,
    pub max: Option<u64>,
    pub negative: bool,
}

impl GalleryIdRangeFilter {
    pub fn matches(self, id: u64) -> bool {
        let in_range = self.min.is_none_or(|min| id >= min)
            && self.max.is_none_or(|max| id <= max);
        if self.negative {
            !in_range
        } else {
            in_range
        }
    }
}

fn parse_positive_gallery_number(raw: &str) -> Option<u64> {
    let cleaned = raw
        .trim()
        .trim_start_matches('#')
        .replace(',', "");
    if cleaned.is_empty() || !cleaned.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let parsed = cleaned.parse::<u64>().ok()?;
    (parsed > 0).then_some(parsed)
}

pub fn parse_gallery_id_range_token(raw: &str) -> Option<GalleryIdRangeFilter> {
    let trimmed = raw.trim();
    let (negative, body) = trimmed
        .strip_prefix('-')
        .map_or((false, trimmed), |value| (true, value));
    let (prefix, expr) = body.split_once(':')?;
    if !prefix.eq_ignore_ascii_case("id") {
        return None;
    }
    let expr = expr.trim();
    if expr.is_empty() {
        return None;
    }
    if let Some((left, right)) = expr.split_once("..") {
        let min = if left.trim().is_empty() {
            None
        } else {
            Some(parse_positive_gallery_number(left)?)
        };
        let max = if right.trim().is_empty() {
            None
        } else {
            Some(parse_positive_gallery_number(right)?)
        };
        if min.is_none() && max.is_none() {
            return None;
        }
        let (min, max) = match (min, max) {
            (Some(lo), Some(hi)) if lo > hi => (Some(hi), Some(lo)),
            other => other,
        };
        return Some(GalleryIdRangeFilter { min, max, negative });
    }
    if let Some(rest) = expr.strip_prefix(">=") {
        let min = parse_positive_gallery_number(rest)?;
        return Some(GalleryIdRangeFilter {
            min: Some(min),
            max: None,
            negative,
        });
    }
    if let Some(rest) = expr.strip_prefix("<=") {
        let max = parse_positive_gallery_number(rest)?;
        return Some(GalleryIdRangeFilter {
            min: None,
            max: Some(max),
            negative,
        });
    }
    if let Some(rest) = expr.strip_prefix('>') {
        let value = parse_positive_gallery_number(rest)?;
        return Some(GalleryIdRangeFilter {
            min: Some(value.saturating_add(1)),
            max: None,
            negative,
        });
    }
    if let Some(rest) = expr.strip_prefix('<') {
        let value = parse_positive_gallery_number(rest)?;
        return Some(GalleryIdRangeFilter {
            min: None,
            max: Some(value.saturating_sub(1)),
            negative,
        });
    }
    let exact = parse_positive_gallery_number(expr)?;
    Some(GalleryIdRangeFilter {
        min: Some(exact),
        max: Some(exact),
        negative,
    })
}

pub fn extract_gallery_id_filters(text: &str) -> (Vec<GalleryIdRangeFilter>, String) {
    let mut filters = Vec::new();
    let mut remaining = Vec::new();
    for token in text.split_whitespace() {
        if let Some(filter) = parse_gallery_id_range_token(token) {
            filters.push(filter);
        } else {
            remaining.push(token);
        }
    }
    (filters, remaining.join(" "))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryDetail {
    #[serde(flatten)]
    pub summary: GallerySummary,
    pub related: Vec<GallerySummary>,
    pub page_dimensions: Vec<GalleryPageDimension>,
}

/// Immutable source-page dimensions from gallery metadata. Detail layout must
/// not fetch image bytes merely to determine its thumbnail grid.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryPageDimension {
    pub source_page: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn global_search_tags_merge_deterministically_and_exclusions_win() {
        let request = SearchRequest {
            text: " artist:sugoi_hi ".into(),
            include_tags: vec!["female:glasses".into(), "full_color".into()],
            exclude_tags: vec!["male:glasses".into()],
            languages: vec![Language::Korean],
            sort: SearchSort::Recent,
            page_size: 50,
        }
        .with_global_tags(
            &["webtoon".into(), "female:glasses".into()],
            &["full_color".into()],
        )
        .expect("merge global tags");

        assert_eq!(request.text, "artist:sugoi_hi");
        assert_eq!(
            request.include_tags,
            vec!["female:glasses".to_owned(), "webtoon".to_owned()]
        );
        assert_eq!(
            request.exclude_tags,
            vec!["full_color".to_owned(), "male:glasses".to_owned()]
        );
    }

    #[test]
    fn gallery_id_range_tokens_parse_open_closed_operator_and_negated_forms() {
        let open_min = parse_gallery_id_range_token("id:2000000..").unwrap();
        assert_eq!(open_min.min, Some(2_000_000));
        assert_eq!(open_min.max, None);
        assert!(!open_min.negative);
        assert!(open_min.matches(2_000_000));
        assert!(open_min.matches(4_367_066));
        assert!(!open_min.matches(1_999_999));

        let open_max = parse_gallery_id_range_token("id:..#2,500,000").unwrap();
        assert_eq!(open_max.min, None);
        assert_eq!(open_max.max, Some(2_500_000));
        assert!(open_max.matches(8_035));
        assert!(open_max.matches(2_500_000));
        assert!(!open_max.matches(2_500_001));

        let reversed = parse_gallery_id_range_token("id:3000000..1500000").unwrap();
        assert_eq!(reversed.min, Some(1_500_000));
        assert_eq!(reversed.max, Some(3_000_000));
        assert!(reversed.matches(2_000_000));
        assert!(!reversed.matches(1_000_000));

        let negated = parse_gallery_id_range_token("-id:..1500000").unwrap();
        assert!(negated.negative);
        assert!(!negated.matches(1_428_749));
        assert!(negated.matches(1_500_001));

        let gt = parse_gallery_id_range_token("id:>100").unwrap();
        assert!(!gt.matches(100));
        assert!(gt.matches(101));

        let lt = parse_gallery_id_range_token("id:<100").unwrap();
        assert!(lt.matches(99));
        assert!(!lt.matches(100));

        assert!(parse_gallery_id_range_token("id:..").is_none());
        assert!(parse_gallery_id_range_token("id:abc").is_none());
        assert!(parse_gallery_id_range_token("artist:foo").is_none());

        let (filters, remaining) = extract_gallery_id_filters("artist:foo id:100..200 sunlit");
        assert_eq!(filters.len(), 1);
        assert_eq!(remaining, "artist:foo sunlit");
    }

    #[test]
    fn neighborhood_window_centers_anchor_and_preserves_stable_pages() {
        let desc = (1_u64..=500).rev().collect::<Vec<_>>();
        // Anchor deep in the list -> exact centered page with no partial lead.
        let plan = plan_neighborhood_window(&desc, 250, 40, 5);
        assert_eq!(plan.anchor_page, 6);
        assert_eq!(plan.page_lead_offset, None);
        let (start, end, total_pages) =
            neighborhood_page_slice(plan.ids.len(), plan.anchor_page, 40, plan.page_lead_offset);
        assert_eq!(end - start, 40);
        assert_eq!(plan.ids[start + 19], 250);
        assert!(total_pages >= 11);

        // Anchor close enough to the newest edge to create a partial leading page.
        let near_top = plan_neighborhood_window(&desc, 395, 40, 5);
        assert_eq!(near_top.anchor_page, 4);
        assert_eq!(near_top.page_lead_offset, Some(6));
        let (s4, e4, _) = neighborhood_page_slice(
            near_top.ids.len(),
            near_top.anchor_page,
            40,
            near_top.page_lead_offset,
        );
        assert_eq!(e4 - s4, 40);
        assert_eq!(near_top.ids[s4 + 19], 395);

        // Missing anchor is inserted at its chronological ID position.
        let sparse = vec![4_239_600, 4_239_593, 4_239_584];
        let inserted = plan_neighborhood_window(&sparse, 4_239_596, 10, 2);
        assert_eq!(inserted.ids, vec![4_239_600, 4_239_596, 4_239_593, 4_239_584]);
        assert_eq!(inserted.anchor_page, 1);
    }
}
