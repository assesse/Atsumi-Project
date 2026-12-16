use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::Path};

use super::models::{preset, Preset, Provider, LEGACY_MODEL, MODELS};
use super::{Category, Error, Finding, OverlapAi, Plan, Progress, MAX_DIFF};

const STORAGE: &str = "AI 분류 기록을 읽거나 저장하지 못했습니다.";
const KEY: &str = "API 키를 열 수 없습니다. 키를 다시 등록해 주세요.";
const PAGE_SIZE: usize = 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Scope {
    Manual,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Options {
    pub model: String,
    pub scope: Scope,
    pub difference: u32,
    pub requests: usize,
    pub images: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Pair {
    pub review: String,
    pub candidate: String,
    pub revision: u64,
    pub profile: u32,
    pub policy: u32,
    pub a: i64,
    pub b: i64,
    pub a_print: String,
    pub b_print: String,
    pub a_unique: u32,
    pub b_unique: u32,
    pub matches: u32,
    pub exact: u32,
}

impl Pair {
    pub fn count(&self) -> u32 {
        self.a_unique.saturating_add(self.b_unique)
    }
    pub fn key(&self) -> String {
        // A review can have multiple independently decided candidates. Never
        // carry a finding to another pair, revision or analysis recipe.
        let evidence = serde_json::to_vec(&(
            "overlap-ai-v1",
            // Preserve v1 evidence IDs. Changing model alone must never rebill a pair.
            LEGACY_MODEL,
            &self.review,
            &self.candidate,
            self.revision,
            self.profile,
            self.policy,
            &self.a_print,
            &self.b_print,
            self.a,
            self.b,
            self.a_unique,
            self.b_unique,
            self.matches,
            self.exact,
        ))
        .unwrap();
        format!("{:x}", Sha256::digest(evidence))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchItem {
    candidate_id: String,
    a: i64,
    b: i64,
    images: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    review_id: String,
    revision: u64,
    candidate_id: String,
    a: i64,
    b: i64,
    a_unique: u32,
    b_unique: u32,
    matched: u32,
    evidence: String,
    original_category: Option<Category>,
    #[serde(flatten)]
    finding: Finding,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Preview {
    pub token: String,
    key_saved: bool,
    model: &'static str,
    models: &'static [Preset],
    waiting_images: u64,
    pub requests: usize,
    pub images: u32,
    pub counts: std::collections::BTreeMap<Category, usize>,
    batch: Vec<BatchItem>,
    page: usize,
    filtered: usize,
    pub review_ids: Vec<String>,
    rows: Vec<Row>,
    pub progress: Progress,
}

// Keep this optional feature off the main database's migration path. Never put
// image data, plaintext keys or the provider's raw responses in either DB.
pub(super) struct Cache(Connection);

impl Cache {
    pub fn open(root: &Path) -> Result<Self, Error> {
        std::fs::create_dir_all(root).map_err(|_| STORAGE)?;
        let conn = Connection::open(root.join("results.sqlite3")).map_err(|_| STORAGE)?;
        conn.execute_batch("PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS credential (id INTEGER PRIMARY KEY CHECK(id=1), ciphertext BLOB NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS api_keys (provider TEXT PRIMARY KEY, ciphertext BLOB NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS results (evidence TEXT PRIMARY KEY, finding TEXT NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS review_labels (evidence TEXT PRIMARY KEY, category TEXT NOT NULL) STRICT;").map_err(|_|STORAGE)?;
        Ok(Self(conn))
    }

    fn encrypted(&self, provider: Provider) -> Result<Option<Vec<u8>>, Error> {
        // v1 reserved the single credential slot for OpenAI. Keep that
        // slot and its original ciphertext isolated from third-party keys.
        match provider {
            Provider::OpenAI => {
                self.0
                    .query_row("SELECT ciphertext FROM credential WHERE id=1", [], |r| {
                        r.get(0)
                    })
            }
            _ => self.0.query_row(
                "SELECT ciphertext FROM api_keys WHERE provider=?1",
                [provider.key_id()],
                |r| r.get(0),
            ),
        }
        .optional()
        .map_err(|_| STORAGE)
    }
    pub fn load_key(&self, provider: Provider) -> Result<String, Error> {
        let bytes = self
            .encrypted(provider)?
            .ok_or("선택한 회사의 API 키를 먼저 등록해 주세요.")?;
        let plain = crate::user_secret::crypt(&bytes, false).map_err(|_| KEY)?;
        String::from_utf8(plain).map_err(|_| KEY)
    }
    pub fn set_key(&self, provider: Provider, key: Option<String>) -> Result<(), Error> {
        if let Some(raw) = key {
            let key = raw.trim();
            if !(12..=512).contains(&key.len()) || !key.bytes().all(|c| c.is_ascii_graphic()) {
                return Err("올바른 API 키를 입력해 주세요.");
            }
            let bytes = crate::user_secret::crypt(key.as_bytes(), true)
                .map_err(|_| "Windows 사용자 키 보호를 사용할 수 없습니다.")?;
            match provider {
                Provider::OpenAI => self
                    .0
                    .execute("INSERT OR REPLACE INTO credential VALUES(1,?1)", [bytes]),
                _ => self.0.execute(
                    "INSERT OR REPLACE INTO api_keys VALUES(?1,?2)",
                    params![provider.key_id(), bytes],
                ),
            }
            .map_err(|_| STORAGE)?;
        } else {
            match provider {
                Provider::OpenAI => self.0.execute("DELETE FROM credential WHERE id=1", []),
                _ => self.0.execute(
                    "DELETE FROM api_keys WHERE provider=?1",
                    [provider.key_id()],
                ),
            }
            .map_err(|_| STORAGE)?;
        }
        Ok(())
    }
    pub fn finished(&self, pair: &Pair) -> Result<bool, Error> {
        let finding: Option<String> = self
            .0
            .query_row(
                "SELECT finding FROM results WHERE evidence=?1",
                [pair.key()],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| STORAGE)?;
        match finding {
            None => Ok(false),
            Some(value) => Ok(serde_json::from_str::<Finding>(&value)
                .map_err(|_| STORAGE)?
                .category
                != Category::Unavailable),
        }
    }

    fn labels(&self) -> Result<HashMap<String, Category>, Error> {
        let mut stmt = self
            .0
            .prepare("SELECT evidence, category FROM review_labels")
            .map_err(|_| STORAGE)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|_| STORAGE)?;
        let mut result = HashMap::new();
        for row in rows {
            let (key, label) = row.map_err(|_| STORAGE)?;
            if let Ok(
                category @ (Category::Variant
                | Category::Extra
                | Category::Exclusive
                | Category::Review),
            ) = serde_json::from_value(serde_json::Value::String(label))
            {
                result.insert(key, category);
            }
        }
        Ok(result)
    }

    fn all(&self) -> Result<HashMap<String, Finding>, Error> {
        let mut stmt = self
            .0
            .prepare("SELECT evidence, finding FROM results")
            .map_err(|_| STORAGE)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|_| STORAGE)?;
        let mut result = HashMap::new();
        for row in rows {
            let (key, value) = row.map_err(|_| STORAGE)?;
            result.insert(key, serde_json::from_str(&value).map_err(|_| STORAGE)?);
        }
        Ok(result)
    }
    pub fn save(&self, pair: &Pair, finding: &Finding) -> Result<(), Error> {
        let value = serde_json::to_string(finding).map_err(|_| STORAGE)?;
        self.0
            .execute(
                "INSERT OR REPLACE INTO results VALUES(?1,?2)",
                params![pair.key(), value],
            )
            .map_err(|_| STORAGE)?;
        Ok(())
    }
}

impl OverlapAi {
    // Personal labels survive a model change, but never a new evidence key.
    // The original model classification and its page observations stay intact.
    pub(super) fn classify(
        &self,
        candidate: &str,
        evidence: &str,
        category: Option<Category>,
    ) -> Result<(), Error> {
        const INVALID: &str = "검토 정보가 바뀌었습니다. 새로 고침 후 다시 확인하세요.";
        let mut state = self.lock()?;
        if state.progress.running {
            return Err(super::BUSY);
        }
        let pair = self
            .pairs(Scope::Manual, Some(candidate))?
            .into_iter()
            .find(|pair| pair.key() == evidence)
            .ok_or(INVALID)?;
        let cache = Cache::open(&self.root)?;
        let finding = cache
            .all()?
            .remove(evidence)
            .filter(|f| f.ai)
            .ok_or(INVALID)?;
        if let Some(label) = category {
            if !matches!(
                label,
                Category::Variant | Category::Extra | Category::Exclusive | Category::Review
            ) || (label == Category::Variant
                && (pair.a_unique != 1
                    || pair.b_unique != 1
                    || finding.pages.len() != 2
                    || finding.pages[0].side == finding.pages[1].side))
            {
                return Err("이 비교에는 해당 분류를 적용할 수 없습니다.");
            }
            let value = serde_json::to_value(label).map_err(|_| STORAGE)?;
            cache
                .0
                .execute(
                    "INSERT INTO review_labels (evidence,category) VALUES(?1,?2)
                ON CONFLICT(evidence) DO UPDATE SET category=excluded.category",
                    params![evidence, value.as_str().ok_or(STORAGE)?],
                )
                .map_err(|_| STORAGE)?;
        } else {
            cache
                .0
                .execute("DELETE FROM review_labels WHERE evidence=?1", [evidence])
                .map_err(|_| STORAGE)?;
        }
        state.plan = None;
        Ok(())
    }

    // Use one snapshot for queue membership and the local safety rules.
    // This is also called on the worker immediately before each upload and save.
    pub(super) fn pairs(
        &self,
        Scope::Manual: Scope,
        one: Option<&str>,
    ) -> Result<Vec<Pair>, Error> {
        // read_connection already opens a read-only WAL transaction on disk.
        let snapshot = self.repository.read_connection().map_err(|_| STORAGE)?;
        let automatic: bool = snapshot
            .query_row(
                "SELECT download_overlap_auto_mode='strict_quarantine' FROM settings WHERE singleton=1",
                [],
                |row| row.get(0),
            )
            .map_err(|_| STORAGE)?;
        let which = if one.is_some() {
            "AND c.candidate_id=?1"
        } else {
            ""
        };
        let sql = format!("SELECT r.review_id,c.candidate_id,r.revision,r.profile_version,r.policy_version,
            c.existing_gallery_id,r.incoming_gallery_id,c.existing_fingerprint,r.incoming_fingerprint,
            c.existing_unique_pages,c.incoming_unique_pages,c.matched_pages,c.exact_pages,
            EXISTS (SELECT 1 FROM download_overlap_candidates sibling
                WHERE sibling.review_id=r.review_id AND sibling.decision IS NULL
                AND (sibling.existing_unique_pages=0 OR sibling.incoming_unique_pages=0
                  OR sibling.existing_unique_pages=sibling.incoming_unique_pages))
            FROM download_overlap_candidates c JOIN download_overlap_reviews r ON r.review_id=c.review_id
            JOIN download_entries e ON e.entry_id=r.entry_id AND e.review_id=r.review_id
            WHERE r.state='pending' AND c.decision IS NULL
              AND e.state='review_required' AND e.review_kind='gallery_duplicate'
              AND NOT EXISTS (SELECT 1 FROM download_overlap_decisions d
                WHERE d.review_id=r.review_id AND d.candidate_id=c.candidate_id)
              {which}
            ORDER BY c.existing_unique_pages+c.incoming_unique_pages,r.created_at,c.rank,c.candidate_id");
        let mut stmt = snapshot.prepare(&sql).map_err(|_| STORAGE)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(one), |r| {
                let pair = Pair {
                    review: r.get(0)?,
                    candidate: r.get(1)?,
                    revision: r.get(2)?,
                    profile: r.get(3)?,
                    policy: r.get(4)?,
                    a: r.get(5)?,
                    b: r.get(6)?,
                    a_print: r.get(7)?,
                    b_print: r.get(8)?,
                    a_unique: r.get(9)?,
                    b_unique: r.get(10)?,
                    matches: r.get(11)?,
                    exact: r.get(12)?,
                };
                Ok((pair, r.get::<_, bool>(13)?))
            })
            .map_err(|_| STORAGE)?;
        let mut pairs = Vec::new();
        let mut manual_by_review = HashMap::new();
        for row in rows {
            let (pair, may_resolve_locally) = row.map_err(|_| STORAGE)?;
            // Reordered or AI-matched pages can now supply full local coverage.
            // Only load page mappings if at least one edge could resolve locally.
            // With automation disabled, fully aligned pairs still need a
            // human decision. They get a local label only, never a request.
            if may_resolve_locally && (automatic || pair.count() > 0) {
                let eligible = match manual_by_review.entry(pair.review.clone()) {
                    std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        let review = super::super::sqlite_repository::read_download_overlap_review(
                            &snapshot,
                            &pair.review,
                        )
                        .map_err(|_| STORAGE)?
                        .ok_or(STORAGE)?;
                        let ids = crate::application::manual_overlap_candidate_ids(&review);
                        entry.insert(ids.into_iter().map(str::to_owned).collect::<Vec<_>>())
                    }
                };
                if !eligible.contains(&pair.candidate) {
                    continue;
                }
            }
            pairs.push(pair);
        }
        Ok(pairs)
    }

    pub(super) fn preview(
        &self,
        options: Options,
        filter: Option<Category>,
        page: usize,
        retry: bool,
    ) -> Result<Preview, Error> {
        if !(1..=MAX_DIFF).contains(&options.difference)
            || !(1..=100).contains(&options.requests)
            || !(1..=200).contains(&options.images)
            || page == 0
        {
            return Err("분석 한도를 확인해 주세요.");
        }
        let model = preset(&options.model)?;
        let cache = Cache::open(&self.root)?;
        let key_saved = cache.encrypted(model.provider)?.is_some();
        let cached = cache.all()?;
        let labels = cache.labels()?;
        let mut plan = Plan::new(options.scope, model);
        let mut rows = vec![];
        let mut counts = std::collections::BTreeMap::new();
        let mut images = 0;
        let mut waiting_images = 0;
        for pair in self.pairs(options.scope, None)? {
            let count = pair.count();
            let evidence = pair.key();
            let saved = cached.get(&evidence);
            let mut original_category = None;
            let finding = if let Some(saved) = saved {
                let mut finding = saved.clone();
                if finding.ai && finding.model.is_none() {
                    finding.model = Some(LEGACY_MODEL.into());
                }
                if finding.ai {
                    if let Some(&label) = labels.get(&evidence) {
                        original_category = Some(finding.category);
                        finding.category = label;
                    }
                }
                finding
            } else if count == 0 {
                if pair.matches > 0 && pair.exact == pair.matches {
                    Finding::local(Category::Same, "전체 페이지의 저장 파일 지문이 일치합니다.")
                } else {
                    Finding::local(Category::Aligned, "모든 페이지에 대응하는 쪽이 있어 전송하지 않았습니다. 시각 유사 판정이 포함됩니다.")
                }
            } else if count > options.difference {
                Finding::local(Category::Over, "양쪽 차이 합계가 설정한 한도를 넘습니다.")
            } else {
                Finding::local(Category::Waiting, "아직 분석하지 않은 비교입니다.")
            };
            if finding.category == Category::Waiting {
                waiting_images += u64::from(count);
            }
            if (finding.category == Category::Waiting
                || (retry && finding.category == Category::Unavailable))
                && count > 0
                && count <= options.difference
                && plan.pairs.len() < options.requests
                && images + count <= options.images
            {
                images += count;
                plan.pairs.push(pair.clone());
            }
            *counts.entry(finding.category).or_insert(0) += 1;
            if filter.is_none_or(|category| category == finding.category) {
                rows.push(Row {
                    review_id: pair.review,
                    revision: pair.revision,
                    candidate_id: pair.candidate,
                    a: pair.a,
                    b: pair.b,
                    a_unique: pair.a_unique,
                    b_unique: pair.b_unique,
                    matched: pair.matches,
                    evidence,
                    original_category,
                    finding,
                });
            }
        }
        rows.sort_by_key(|row| row.finding.category);
        let filtered = rows.len();
        // Filter the existing continuous manual review queue, not just this
        // page. The UI re-reads current pending jobs before opening it.
        let review_ids = if filter.is_some() {
            rows.iter()
                .map(|row| row.review_id.clone())
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .collect()
        } else {
            Vec::new()
        };
        let page = page.min(filtered.div_ceil(PAGE_SIZE).max(1));
        let rows = rows
            .into_iter()
            .skip((page - 1) * PAGE_SIZE)
            .take(PAGE_SIZE)
            .collect();
        let mut state = self.lock()?;
        let preview = Preview {
            token: plan.token.clone(),
            key_saved,
            model: model.id,
            models: MODELS,
            waiting_images,
            requests: plan.pairs.len(),
            batch: plan
                .pairs
                .iter()
                .map(|p| BatchItem {
                    candidate_id: p.candidate.clone(),
                    a: p.a,
                    b: p.b,
                    images: p.count(),
                })
                .collect(),
            images,
            counts,
            page,
            filtered,
            review_ids,
            rows,
            progress: state.progress.clone(),
        };
        if !state.progress.running {
            state.plan = Some(plan);
        }
        Ok(preview)
    }
}
