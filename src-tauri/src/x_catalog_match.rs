//! Candidate agreement is distinct from proof that a page describes the same
//! edition/product. Fields always stay on the page that actually declared them.
use super::super::{Candidate, Provider, SearchLink};
use super::{PageEvidence, Root, Task, Work};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Claim {
    pub provider: &'static str,
    pub position: usize,
    pub title: String,
    pub url: String,
    pub creator: Option<String>,
    pub similarity: Option<f64>,
    pub metadata: Vec<ClaimField>,
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(super) struct ClaimField {
    label: String,
    value: String,
}
fn bounded(value: &str, max: usize) -> String {
    let mut used = 0;
    value
        .chars()
        .filter(|c| !c.is_control())
        .take_while(|c| {
            used += c.len_utf16();
            used <= max
        })
        .collect()
}
impl Claim {
    pub(super) fn new(
        provider: Provider,
        index: usize,
        candidate: &Candidate,
        link: &SearchLink,
    ) -> Self {
        Self {
            provider: if provider == Provider::Lens {
                "lens"
            } else {
                "saucenao"
            },
            position: index + 1,
            title: bounded(&candidate.title, 512),
            url: link.url.clone(),
            creator: candidate.creator.as_deref().map(|v| bounded(v, 256)),
            similarity: candidate.similarity,
            metadata: candidate
                .source_metadata
                .iter()
                .take(8)
                .map(|v| ClaimField {
                    label: bounded(&v.label, 128),
                    value: bounded(&v.value, 512),
                })
                .collect(),
        }
    }
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Context {
    pub group: usize,
    pub status: &'static str,
    pub kind: &'static str,
    pub association: &'static str,
    pub page_status: &'static str,
    pub page_title: Option<String>,
    pub claims: Vec<Claim>,
    pub reasons: Vec<String>,
}
impl Default for Context {
    fn default() -> Self {
        Self {
            group: 0,
            status: "page",
            kind: "page",
            association: "unverified",
            page_status: "not_read",
            page_title: None,
            claims: vec![],
            reasons: vec![],
        }
    }
}
fn add_claims(target: &mut Vec<Claim>, claims: &[Claim]) {
    for claim in claims {
        if target.len() < 16 && !target.contains(claim) {
            target.push(claim.clone());
        }
    }
    target.sort_by(|a, b| {
        (a.provider != "saucenao")
            .cmp(&(b.provider != "saucenao"))
            .then(a.position.cmp(&b.position))
            .then(a.url.cmp(&b.url))
    });
}
pub(super) fn merge_roots(roots: &mut Vec<Root>) {
    let mut merged: Vec<Root> = Vec::new();
    for root in roots.drain(..) {
        if let Some(existing) = merged.iter_mut().find(|v| v.url == root.url) {
            add_claims(&mut existing.claims, &root.claims);
        } else {
            merged.push(root);
        }
    }
    *roots = merged;
}
fn words(value: &str) -> Vec<String> {
    value
        .nfkc()
        .flat_map(char::to_lowercase)
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}
// Prefix/annotation agreement groups search hypotheses only. It must never be
// used alone to copy a code or offer from another URL into a work.
fn title_agreement(a: &str, b: &str) -> bool {
    let a = words(a);
    let b = words(b);
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b {
        return a.iter().map(String::len).sum::<usize>() >= 4;
    }
    let prefix = a.iter().zip(&b).take_while(|(a, b)| a == b).count();
    let meaningful = a
        .iter()
        .take(prefix)
        .filter(|v| v.chars().any(char::is_alphabetic))
        .count();
    let length = a.iter().take(prefix).map(String::len).sum::<usize>();
    // A trailing edition/episode number is significant even if titles share a
    // long prefix. Date/resolution tails are not converted into identifiers.
    let number = |v: &[String]| {
        v.iter()
            .take(prefix + 3)
            .find(|v| v.chars().all(|c| c.is_ascii_digit()) && v.len() < 4)
            .cloned()
    };
    if let (Some(x), Some(y)) = (number(&a), number(&b)) {
        if x != y {
            return false;
        }
    }
    prefix >= 3
        && meaningful >= 2
        && length >= 10
        && (prefix == a.len().min(b.len())
            || a.get(prefix).is_some_and(|v| annotation(v))
            || b.get(prefix).is_some_and(|v| annotation(v)))
}
fn annotation(value: &str) -> bool {
    matches!(
        value,
        "ep" | "episode" | "episodes" | "ova" | "hd" | "edition" | "vol" | "volume"
    ) || value.chars().all(|c| c.is_ascii_digit())
}
fn resource(value: &str) -> String {
    let Ok(mut url) = tauri::Url::parse(value) else {
        return value.into();
    };
    url.set_fragment(None);
    // Never strip product/edition query parameters or change hosts.
    url.to_string()
}
fn global_codes(work: &Work) -> HashMap<String, HashSet<String>> {
    let mut result: HashMap<String, HashSet<String>> = HashMap::new();
    for field in &work.codes {
        let label = field.label.to_ascii_uppercase();
        let family = if label == "ISBN" {
            "ISBN"
        } else if label.starts_with("GTIN") || matches!(label.as_str(), "JAN" | "EAN" | "UPC") {
            "GTIN"
        } else {
            continue;
        };
        let code = field
            .value
            .chars()
            .filter(|c| *c != '-' && !c.is_whitespace())
            .collect::<String>();
        if let Some(code) = normalized_identifier(family, &code) {
            result.entry(family.into()).or_default().insert(code);
        }
    }
    result
}
fn normalized_identifier(family: &str, code: &str) -> Option<String> {
    if family == "ISBN" && code.len() == 10 {
        let digits: Vec<_> = code
            .chars()
            .enumerate()
            .map(|(i, c)| {
                if i == 9 && matches!(c, 'x' | 'X') {
                    Some(10)
                } else {
                    c.to_digit(10)
                }
            })
            .collect::<Option<Vec<_>>>()?;
        if digits
            .iter()
            .enumerate()
            .map(|(i, n)| (10 - i) as u32 * n)
            .sum::<u32>()
            % 11
            != 0
        {
            return None;
        }
        let prefix = format!("978{}", &code[..9]);
        let sum = prefix
            .bytes()
            .enumerate()
            .map(|(i, n)| u32::from(n - b'0') * if i % 2 == 0 { 1 } else { 3 })
            .sum::<u32>();
        return Some(format!("{prefix}{}", (10 - sum % 10) % 10));
    }
    if !code.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    if family == "ISBN"
        && (code.len() != 13 || !(code.starts_with("978") || code.starts_with("979")))
    {
        return None;
    }
    if !matches!(code.len(), 8 | 12 | 13 | 14) {
        return None;
    }
    let sum = code
        .bytes()
        .rev()
        .enumerate()
        .map(|(i, n)| u32::from(n - b'0') * if i % 2 == 0 { 1 } else { 3 })
        .sum::<u32>();
    if sum % 10 != 0 || code.bytes().all(|c| c == b'0') {
        return None;
    }
    Some(if family == "GTIN" {
        format!("{code:0>14}")
    } else {
        code.into()
    })
}
fn code_relation(a: &Work, b: &Work) -> (bool, bool) {
    let a = global_codes(a);
    let b = global_codes(b);
    let same = a
        .iter()
        .any(|(k, v)| b.get(k).is_some_and(|other| !v.is_disjoint(other)));
    let conflict = a
        .iter()
        .any(|(k, v)| b.get(k).is_some_and(|other| v.is_disjoint(other)));
    (same, conflict)
}
fn work(root: &Root) -> Work {
    Work {
        title: root.claims.first().map(|c| c.title.clone()),
        title_evidence: None,
        url: root.url.clone(),
        root_url: root.via.clone().unwrap_or_else(|| root.url.clone()),
        origin: root.label.clone(),
        observed_at: chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
            .to_rfc3339(),
        codes: vec![],
        sale: vec![],
        ambiguous: false,
        context: Context {
            status: if root.claims.is_empty() {
                "page"
            } else {
                "candidate"
            },
            claims: root.claims.clone(),
            ..Default::default()
        },
    }
}
fn note(work: &mut Work, text: &str) {
    if work.context.reasons.len() < 6 && !work.context.reasons.iter().any(|v| v == text) {
        work.context.reasons.push(text.into());
    }
}
fn conflict(work: &mut Work, text: &str) {
    work.context.status = "conflict";
    work.context.association = "conflict";
    note(work, text);
}

pub(super) fn reconcile(
    roots: &[Root],
    pages: &[(Task, PageEvidence)],
    failed: &HashSet<String>,
    failed_trails: &[Task],
) -> Vec<Work> {
    let mut works: Vec<Work> = roots
        .iter()
        .filter(|r| !r.claims.is_empty())
        .take(24)
        .map(|root| {
            let mut value = work(root);
            if failed.contains(&root.url) {
                value.context.page_status = "unavailable";
                note(&mut value, "페이지를 읽지 못해 검색 후보를 유지했습니다.");
            }
            value
        })
        .collect();
    let mut order: Vec<_> = pages.iter().collect();
    order.sort_by(|(a, _), (b, _)| a.depth.cmp(&b.depth).then(a.url.cmp(&b.url)));
    let mut trails = Vec::new();
    for (task, page) in order {
        let catalog = &page.catalog;
        let existing = works
            .iter()
            .position(|w| w.url == task.url)
            .or_else(|| works.iter().position(|w| w.url == page.url));
        let known_primary_site = tauri::Url::parse(&page.url)
            .ok()
            .filter(|url| super::super::source_sites::is_direct_store_or_viewer_target(url))
            .map(|url| super::super::source_sites::classify_url(&url));
        let explicit_non_derived_trail = task.depth > 0
            && !task.trail.iter().any(|(_, _, r)| *r == "derived")
            && task
                .trail
                .last()
                .is_some_and(|(_, _, r)| matches!(*r, "purchase" | "source" | "offer" | "identity"));
        let useful = !catalog.codes.is_empty()
            || !catalog.sale.is_empty()
            || catalog.title_evidence.is_some()
            || (explicit_non_derived_trail && known_primary_site.is_some());
        if existing.is_none() && (!useful || works.len() >= 48) {
            continue;
        }
        let index = existing.unwrap_or_else(|| {
            works.push(work(&task.root));
            let i = works.len() - 1;
            works[i].url = page.url.clone();
            works[i].context.claims.clear();
            i
        });
        let value = &mut works[index];
        value.context.page_status = "read";
        value.context.kind = if catalog.kind.is_empty() || catalog.kind == "page" {
            match known_primary_site.map(|info| info.role) {
                Some(super::super::source_sites::SiteRole::Store) => "product",
                Some(super::super::source_sites::SiteRole::Viewer) => "work",
                _ => "page",
            }
        } else {
            catalog.kind
        };
        let fallback_page_title = catalog.title.as_deref().or_else(|| {
            page.fields
                .iter()
                .find(|f| matches!(f.label.as_str(), "페이지 제목" | "문서 제목"))
                .map(|f| f.value.as_str())
        });
        value.context.page_title = fallback_page_title.map(|title| bounded(title, 512));
        value.observed_at = page.observed_at.clone();
        value.url = page.url.clone();
        value.ambiguous = catalog.ambiguous;
        if value.context.claims.is_empty() {
            value.title = value.context.page_title.clone().or_else(|| {
                known_primary_site
                    .filter(|info| !info.name.is_empty())
                    .map(|info| format!("{} 페이지", info.name))
            });
            value.title_evidence = catalog
                .title_evidence
                .clone()
                .filter(|_| !catalog.ambiguous);
        } else if value.title == catalog.title && !catalog.ambiguous {
            value.title_evidence = catalog.title_evidence.clone();
        }
        value.codes = catalog.codes.clone();
        value.sale = catalog.sale.clone();
        let agrees = value.context.claims.iter().any(|c| {
            catalog
                .title
                .as_deref()
                .is_some_and(|title| title_agreement(&c.title, title))
        });
        if catalog.ambiguous || global_codes(value).values().any(|ids| ids.len() > 1) {
            conflict(
                value,
                "페이지에 여러 항목이 있어 품번·판매정보를 연결하지 않았습니다.",
            );
        } else if task.root.via.is_some() && !task.trail.iter().any(|(_, _, r)| *r == "derived") {
            value.context.status = "source_link";
            value.context.association = "source_link";
            value.title = value
                .context
                .page_title
                .clone()
                .or_else(|| value.title.clone());
            value.title_evidence = catalog.title_evidence.clone();
            note(value, "원 게시물·게시자 타래에 직접 등록된 링크입니다.");
            if !value.context.claims.is_empty() && !agrees {
                note(value,"검색 제목과 출처 제목이 다릅니다. 게시자가 연결한 페이지의 원문 정보를 표시합니다.");
            }
        } else if !value.context.claims.is_empty() && !agrees && catalog.title.is_some() && useful {
            conflict(
                value,
                "검색 제목과 페이지 제목이 달라 품번·판매정보 연결을 보류했습니다.",
            );
        } else if agrees && matches!(catalog.kind, "work" | "product") {
            value.context.association = "same_page";
            note(
                value,
                "검색 결과가 가리키는 동일 페이지의 명시된 정보입니다.",
            );
        } else if value.context.claims.is_empty()
            && task.depth > 0
            && !task.trail.iter().any(|(_, _, r)| *r == "derived")
        {
            value.context.association = if task.root.claims.is_empty() {
                "source_link"
            } else {
                "explicit_link"
            };
            note(
                value,
                if known_primary_site
                    .is_some_and(|info| info.role == super::super::source_sites::SiteRole::Store)
                {
                    "출처 페이지에 연결된 판매·후원 페이지입니다."
                } else if known_primary_site
                    .is_some_and(|info| info.role == super::super::source_sites::SiteRole::Viewer)
                {
                    "출처 페이지에 연결된 원본 열람 페이지입니다."
                } else {
                    "출처 페이지에 명시된 연결 링크입니다. 검색 이미지와의 일치는 별도 확인이 필요합니다."
                },
            );
        }
        if catalog.kind == "upload" {
            note(
                value,
                "업로드 페이지 제목이며 원본 작품명으로 확정하지 않았습니다.",
            );
        }
        if !task.trail.is_empty() {
            trails.push((page.url.clone(), task.trail.clone()));
        }
    }
    // Preserve discovered outbound Store/Viewer links even when the target site
    // blocks anonymous HTTP reads (e.g., age gates or Cloudflare).
    for task in failed_trails {
        if works.len() >= 48 {
            break;
        }
        if task.trail.iter().any(|(_, _, r)| *r == "derived")
            || !task
                .trail
                .last()
                .is_some_and(|(_, _, r)| matches!(*r, "purchase" | "source" | "offer" | "identity"))
        {
            continue;
        }
        let Some(info) = tauri::Url::parse(&task.url)
            .ok()
            .filter(|url| super::super::source_sites::is_direct_store_or_viewer_target(url))
            .map(|url| super::super::source_sites::classify_url(&url))
        else {
            continue;
        };
        if works
            .iter()
            .any(|w| resource(&w.url) == resource(&task.url))
        {
            continue;
        }
        let mut value = work(&task.root);
        value.url = task.url.clone();
        value.context.claims.clear();
        value.context.status = if task.root.via.is_some() {
            "source_link"
        } else {
            "page"
        };
        value.context.kind = if info.role == super::super::source_sites::SiteRole::Store {
            "product"
        } else {
            "work"
        };
        value.context.association = if task.root.via.is_some() || task.root.claims.is_empty() {
            "source_link"
        } else {
            "explicit_link"
        };
        value.context.page_status = "unavailable";
        value.title = Some(if info.name.is_empty() {
            "연결된 출처 페이지".into()
        } else {
            format!("{} ({})", info.name, info.role.label_ko())
        });
        note(
            &mut value,
            "연령 확인·접근 제한으로 본문을 읽지 못했으나 출처에 연결된 판매·열람 링크를 유지했습니다.",
        );
        trails.push((task.url.clone(), task.trail.clone()));
        works.push(value);
    }
    // Multiple search providers often use the same destination. Keep all
    // claims but do not count two mirrors from one provider as two providers.
    let mut dedup: Vec<Work> = Vec::new();
    for value in works {
        if let Some(existing) = dedup
            .iter_mut()
            .find(|w| resource(&w.url) == resource(&value.url))
        {
            add_claims(&mut existing.context.claims, &value.context.claims);
        } else {
            dedup.push(value);
        }
    }
    let mut works = dedup;
    for (i, w) in works.iter_mut().enumerate() {
        w.context.group = i;
    }
    let mut edges = Vec::new();
    for i in 0..works.len() {
        for j in i + 1..works.len() {
            let (same_code, incompatible_code) = code_relation(&works[i], &works[j]);
            let a = &works[i];
            let b = &works[j];
            let title_match = a
                .title
                .as_deref()
                .zip(b.title.as_deref())
                .is_some_and(|(a, b)| title_agreement(a, b));
            let explicit = trails.iter().any(|(target, trail)| {
                target == &b.url
                    && trail.iter().any(|(from, to, r)| {
                        from == &a.url
                            && to == target
                            && matches!(*r, "identity" | "source" | "offer" | "purchase")
                    })
            }) || trails.iter().any(|(target, trail)| {
                target == &a.url
                    && trail.iter().any(|(from, to, r)| {
                        from == &b.url
                            && to == target
                            && matches!(*r, "identity" | "source" | "offer" | "purchase")
                    })
            });
            if incompatible_code && (title_match || explicit) {
                conflict(
                    &mut works[i],
                    "출처의 식별자가 달라 다른 판본·상품일 수 있습니다.",
                );
                conflict(
                    &mut works[j],
                    "출처의 식별자가 달라 다른 판본·상품일 수 있습니다.",
                );
                continue;
            }
            if works[i].context.status == "conflict" || works[j].context.status == "conflict" {
                continue;
            }
            if explicit
                && !title_match
                && a.title.is_some()
                && b.title.is_some()
                && !matches!(a.context.kind, "upload" | "page")
                && !matches!(b.context.kind, "upload" | "page")
            {
                conflict(
                    &mut works[j],
                    "연결된 페이지의 제목이 달라 같은 작품으로 묶지 않았습니다.",
                );
                continue;
            }
            if same_code || explicit {
                edges.push((i, j));
                for k in [i, j] {
                    works[k].context.association = if same_code {
                        "identifier"
                    } else {
                        "explicit_link"
                    };
                    note(
                        &mut works[k],
                        if same_code {
                            "출처에 명시된 ISBN·GTIN 식별자가 일치합니다."
                        } else {
                            "작품 페이지의 명시된 출처·판매 링크로 연결됩니다."
                        },
                    );
                }
            } else if title_match && !a.context.claims.is_empty() && !b.context.claims.is_empty() {
                edges.push((i, j));
                note(&mut works[i], "검색 제목이 일치하는 후보입니다. 제목만으로 다른 페이지의 판매정보를 연결하지 않습니다.");
                note(&mut works[j], "검색 제목이 일치하는 후보입니다. 제목만으로 다른 페이지의 판매정보를 연결하지 않습니다.");
            }
        }
    }
    // Union only non-conflicting groups; an intermediate title cannot bridge
    // two incompatible editions through transitivity.
    for (a, b) in edges {
        let ga = works[a].context.group;
        let gb = works[b].context.group;
        let left: Vec<_> = works.iter().filter(|w| w.context.group == ga).collect();
        let right: Vec<_> = works.iter().filter(|w| w.context.group == gb).collect();
        if left
            .iter()
            .chain(right.iter())
            .any(|w| w.context.status == "conflict")
            || left
                .iter()
                .any(|x| right.iter().any(|y| code_relation(x, y).1))
        {
            continue;
        }
        for w in &mut works {
            if w.context.group == gb {
                w.context.group = ga;
            }
        }
    }
    let mut providers: HashMap<usize, HashSet<&str>> = HashMap::new();
    for w in &works {
        for c in &w.context.claims {
            providers
                .entry(w.context.group)
                .or_default()
                .insert(c.provider);
        }
    }
    for w in &mut works {
        if !matches!(w.context.status, "conflict" | "source_link")
            && providers.get(&w.context.group).is_some_and(|p| p.len() > 1)
        {
            w.context.status = "supported";
            note(
                w,
                "두 검색 서비스에서 같은 후보가 나타났습니다. 원본 확정은 아닙니다.",
            );
        }
    }
    let rank = |w: &Work| {
        let parsed = tauri::Url::parse(&w.url).ok();
        let is_x = parsed
            .as_ref()
            .is_some_and(super::super::source_sites::is_x_host);
        let role = parsed
            .as_ref()
            .map(|url| super::super::source_sites::classify_url(url).role)
            .unwrap_or(super::super::source_sites::SiteRole::Other);
        if w.context.status == "source_link" {
            0
        } else if w.context.status == "supported" && !is_x {
            1
        } else if role == super::super::source_sites::SiteRole::Store
            && w.context.status != "conflict"
        {
            2
        } else if role == super::super::source_sites::SiteRole::Viewer
            && w.context.status != "conflict"
        {
            3
        } else if is_x {
            7
        } else if w.context.claims.iter().any(|c| c.provider == "lens") {
            4
        } else if !w.context.claims.is_empty() {
            5
        } else {
            6
        }
    };
    works.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then(
                a.context
                    .claims
                    .first()
                    .map(|v| v.position)
                    .unwrap_or(99)
                    .cmp(&b.context.claims.first().map(|v| v.position).unwrap_or(99)),
            )
            .then(a.url.cmp(&b.url))
    });
    works
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatorSummary {
    pub kind: &'static str,
    pub name: String,
    pub sites: Vec<String>,
    pub verified_by_page: bool,
}

fn normalized_creator_key(name: &str) -> String {
    name.nfkc()
        .flat_map(char::to_lowercase)
        .map(|c| if c == '_' || c.is_whitespace() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn creator_site_label(url: &str) -> Option<String> {
    let parsed = tauri::Url::parse(url).ok()?;
    if super::super::source_sites::is_x_host(&parsed) {
        return None;
    }
    let info = super::super::source_sites::classify_url(&parsed);
    if !info.name.is_empty() && info.name != "갤러리 열람" {
        return Some(info.name.to_owned());
    }
    let host = super::super::source_sites::normalized_site_host(&parsed);
    (!host.is_empty() && host != "google.com" && !host.ends_with(".google.com")).then_some(host)
}

fn is_ignored_bracket_tag(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    lower.is_empty()
        || lower.chars().count() < 2
        || lower.chars().count() > 64
        || lower.chars().all(|c| c.is_ascii_digit() || matches!(c, ' ' | '-' | '.' | '/'))
        || matches!(
            lower.as_str(),
            "korean"
                | "english"
                | "japanese"
                | "chinese"
                | "translated"
                | "digital"
                | "uncensored"
                | "decensored"
                | "censored"
                | "full color"
                | "color"
                | "ongoing"
                | "complete"
                | "completed"
                | "ai generated"
                | "ai"
                | "pixiv"
                | "fanbox"
                | "fantia"
                | "patreon"
                | "dl版"
                | "中国翻訳"
                | "中文"
                | "日本語"
                | "韓国語"
                | "한국어"
                | "번역"
                | "무수정"
                | "완결"
                | "컬러"
                | "단편"
                | "동인지"
        )
}

fn parse_title_creators(title: &str) -> Vec<(&'static str, String)> {
    let mut found = Vec::new();
    let mut rest = title.trim();
    // Skip leading doujin event tags like "(C103)", "(COMITIA148)", "(サンクリ2024)".
    for _ in 0..2 {
        if rest.starts_with('(') {
            if let Some(close) = rest.find(')') {
                let tag = rest[1..close].trim();
                if tag.chars().count() <= 32 {
                    rest = rest[close + 1..].trim_start();
                    continue;
                }
            }
        }
        break;
    }
    // Standard doujin/gallery prefix: "[Group (Artist)] Title" or "[Artist] Title"
    if rest.starts_with('[') {
        if let Some(close) = rest.find(']') {
            let inside = rest[1..close].trim();
            if !is_ignored_bracket_tag(inside) {
                if let (Some(open_p), true) = (inside.find('('), inside.ends_with(')')) {
                    let group = inside[..open_p].trim();
                    let artist = inside[open_p + 1..inside.len() - 1].trim();
                    if !is_ignored_bracket_tag(group) {
                        found.push(("group", group.to_owned()));
                    }
                    if !is_ignored_bracket_tag(artist) {
                        for part in artist.split([',', '、', '&']) {
                            let part = part.trim();
                            if !is_ignored_bracket_tag(part) {
                                found.push(("artist", part.to_owned()));
                            }
                        }
                    }
                } else {
                    found.push(("artist", inside.to_owned()));
                }
            }
        }
    }
    // Booru title convention: "... drawn by artist_name | Danbooru"
    let lower = title.to_ascii_lowercase();
    if let Some(pos) = lower.find(" drawn by ") {
        let after = &title[pos + " drawn by ".len()..];
        let cut = after
            .find(" | ")
            .or_else(|| after.find(" - "))
            .or_else(|| after.find(" — "))
            .unwrap_or(after.len());
        let segment = after[..cut].trim();
        for part in segment.split(" and ").flat_map(|s| s.split(',')) {
            let clean = part.trim().trim_matches(|c: char| matches!(c, '(' | ')' | '|'));
            if !is_ignored_bracket_tag(clean) && !clean.eq_ignore_ascii_case("unknown") {
                found.push(("artist", clean.to_owned()));
            }
        }
    }
    found
}

pub(super) fn summarize_creators(
    roots: &[Root],
    pages: &[(Task, PageEvidence)],
) -> Vec<CreatorSummary> {
    struct Entry {
        kind: &'static str,
        name: String,
        sites: Vec<String>,
        verified_by_page: bool,
    }
    let mut map: HashMap<(&'static str, String), Entry> = HashMap::new();
    let mut record = |kind: &'static str, raw_name: &str, site: &str, verified: bool| {
        let name = bounded(raw_name.trim(), 128);
        let key = normalized_creator_key(&name);
        if key.is_empty() || key.chars().count() < 2 {
            return;
        }
        let site = bounded(site.trim(), 64);
        if site.is_empty() {
            return;
        }
        let entry = map.entry((kind, key)).or_insert_with(|| Entry {
            kind,
            name: name.clone(),
            sites: Vec::new(),
            verified_by_page: verified,
        });
        // Prefer page-verified casing or space-separated display over underscore tags.
        if (verified && !entry.verified_by_page)
            || (entry.name.contains('_') && !name.contains('_'))
        {
            entry.name = name;
        }
        entry.verified_by_page |= verified;
        if entry.sites.len() < 6 && !entry.sites.iter().any(|s| s == &site) {
            entry.sites.push(site);
        }
    };

    // 1. Page-verified creator/group declarations from fetched result pages
    for (_, page) in pages {
        let Some(site) = creator_site_label(&page.url) else {
            continue;
        };
        for field in &page.catalog.creators {
            let kind = if field.label == "그룹·서클" {
                "group"
            } else {
                "artist"
            };
            record(kind, &field.value, &site, true);
        }
    }

    // 2. Explicit SauceNAO creator claims & structured doujin/booru titles on known Viewer/Store sites
    for root in roots {
        let parsed = tauri::Url::parse(&root.url).ok();
        let Some(site) = creator_site_label(&root.url) else {
            continue;
        };
        let is_primary_site = parsed
            .as_ref()
            .is_some_and(|u| super::super::source_sites::classify_url(u).role.is_primary_source());
        for claim in &root.claims {
            let claim_site = creator_site_label(&claim.url).unwrap_or_else(|| site.clone());
            if claim.provider == "saucenao" {
                if let Some(creator) = claim.creator.as_deref() {
                    record("artist", creator, &claim_site, false);
                }
                for field in &claim.metadata {
                    if matches!(field.label.as_str(), "Creator" | "Author" | "Member") {
                        record("artist", &field.value, &claim_site, false);
                    }
                }
            }
            if is_primary_site {
                for (kind, name) in parse_title_creators(&claim.title) {
                    record(kind, &name, &claim_site, false);
                }
            }
        }
    }

    let mut list: Vec<CreatorSummary> = map
        .into_values()
        .map(|e| CreatorSummary {
            kind: e.kind,
            name: e.name,
            sites: e.sites,
            verified_by_page: e.verified_by_page,
        })
        .collect();
    list.sort_by(|a, b| {
        b.verified_by_page
            .cmp(&a.verified_by_page)
            .then(b.sites.len().cmp(&a.sites.len()))
            .then((a.kind != "artist").cmp(&(b.kind != "artist")))
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    list.truncate(8);
    list
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn editions_and_short_common_titles_are_not_title_agreement() {
        assert!(!title_agreement(
            "The Complete Example 2",
            "The Complete Example 3"
        ));
        assert!(!title_agreement("A", "A"));
        assert!(!title_agreement(
            "The Complete Example Red",
            "The Complete Example Blue"
        ));
        assert!(title_agreement(
            "Aurora Garden Story",
            "Aurora Garden Story ep 2 HD"
        ));
    }
    #[test]
    fn global_identity_requires_checksum_and_normalizes_equivalent_representations() {
        assert_eq!(
            normalized_identifier("ISBN", "1718500440"),
            normalized_identifier("ISBN", "9781718500440")
        );
        assert!(normalized_identifier("ISBN", "9781718504448").is_some());
        assert!(normalized_identifier("ISBN", "9781718504449").is_none());
        assert!(normalized_identifier("GTIN", "0000000000000").is_none());
        assert_eq!(
            normalized_identifier("GTIN", "036000291452"),
            normalized_identifier("GTIN", "0036000291452")
        );
    }
    #[test]
    fn parses_doujin_and_booru_title_creators_and_merges_cross_site_provenance() {
        let parsed = parse_title_creators("(C104) [Starlight Circle (Hoshino Hana)] Sample Book [Korean]");
        assert_eq!(
            parsed,
            vec![
                ("group", "Starlight Circle".to_owned()),
                ("artist", "Hoshino Hana".to_owned())
            ]
        );
        let booru = parse_title_creators("original character drawn by hoshino_hana | Danbooru");
        assert_eq!(booru, vec![("artist", "hoshino_hana".to_owned())]);
        assert!(parse_title_creators("[Korean] Untitled Post").is_empty());

        let mut page = PageEvidence::empty("https://www.dlsite.com/maniax/work/=/product_id/RJ01234567.html");
        page.catalog.creators.push(super::super::page_evidence::Field {
            label: "원작자".into(),
            value: "Hoshino Hana".into(),
            source: "detail:tr[0]".into(),
        });
        page.catalog.creators.push(super::super::page_evidence::Field {
            label: "그룹·서클".into(),
            value: "Starlight Circle".into(),
            source: "link:group".into(),
        });
        let root_booru = Root {
            url: "https://danbooru.donmai.us/posts/123456".into(),
            label: "Google Lens 1".into(),
            via: None,
            source_status: None,
            claims: vec![Claim {
                provider: "lens",
                position: 1,
                title: "character drawn by hoshino_hana | Danbooru".into(),
                url: "https://danbooru.donmai.us/posts/123456".into(),
                creator: None,
                similarity: None,
                metadata: vec![],
            }],
        };
        let root_x = Root {
            url: "https://x.com/reposter/status/999".into(),
            label: "Google Lens 2".into(),
            via: None,
            source_status: None,
            claims: vec![Claim {
                provider: "lens",
                position: 2,
                title: "[Fake Reposter] Stolen Image".into(),
                url: "https://x.com/reposter/status/999".into(),
                creator: None,
                similarity: None,
                metadata: vec![],
            }],
        };
        let task = Task {
            url: page.url.clone(),
            root: root_booru.clone(),
            depth: 0,
            trail: vec![],
        };
        let summary = summarize_creators(&[root_booru, root_x], &[(task, page)]);
        assert_eq!(summary.len(), 2);
        assert_eq!(summary[0].kind, "artist");
        assert_eq!(summary[0].name, "Hoshino Hana");
        assert!(summary[0].verified_by_page);
        assert_eq!(summary[0].sites, vec!["DLsite", "Danbooru"]);
        assert_eq!(summary[1].kind, "group");
        assert_eq!(summary[1].name, "Starlight Circle");
        assert_eq!(summary[1].sites, vec!["DLsite"]);
    }
}
