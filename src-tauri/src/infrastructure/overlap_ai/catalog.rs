use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::Path};

use crate::application::{overlap_app_decisions, AppDecision};
use super::models::{preset, Preset, Provider, LEGACY_MODEL, MODELS};
use super::{Category, Error, Finding, OverlapAi, Plan, Progress};

const STORAGE: &str = "AI 분류 기록을 읽거나 저장하지 못했습니다.";
const KEY: &str = "API 키를 열 수 없습니다. 키를 다시 등록해 주세요.";
const PAGE_SIZE: usize = 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Scope {
    Manual,
    #[serde(skip_deserializing)]
    Readability,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Options {
    pub model: String,
    pub scope: Scope,
    pub images: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Pair {
    pub color_incoming: Option<bool>,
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
    pub samples: Vec<(u32, u32)>,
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
    reading_images: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    #[serde(skip_serializing_if = "Option::is_none")]
    app_decision: Option<AppDecision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    color_incoming: Option<bool>,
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
    pub(super) key_saved: bool,
    model: &'static str,
    models: &'static [Preset],
    waiting_images: u64,
    group_size: usize,
    pub(super) reading_usage: Vec<super::usage::Usage>,
    pub(super) usage: Vec<super::usage::Usage>,
    pub requests: usize,
    pub images: u64,
    ai_count: usize,
    pub counts: std::collections::BTreeMap<Category, usize>,
    batch: Vec<BatchItem>,
    page: usize,
    filtered: usize,
    pub review_ids: Vec<String>,
    following: Vec<(String, i64, String)>,
    rows: Vec<Row>,
    pub progress: Progress,
}

// Keep this optional feature off the main database's migration path. Never put
// image data, plaintext keys or the provider's raw responses in either DB.
pub(super) struct Cache(pub(super) Connection);

impl Cache {
    pub fn open(root: &Path) -> Result<Self, Error> {
        std::fs::create_dir_all(root).map_err(|_| STORAGE)?;
        let conn = Connection::open(root.join("results.sqlite3")).map_err(|_| STORAGE)?;
        conn.execute_batch("PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS credential (id INTEGER PRIMARY KEY CHECK(id=1), ciphertext BLOB NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS api_keys (provider TEXT PRIMARY KEY, ciphertext BLOB NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS results (evidence TEXT PRIMARY KEY, finding TEXT NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS scene_batches (evidence TEXT NOT NULL, batch TEXT NOT NULL, finding TEXT NOT NULL, PRIMARY KEY(evidence,batch)) STRICT;
            CREATE TABLE IF NOT EXISTS usage_by_size(model TEXT NOT NULL, reading INTEGER NOT NULL, edge INTEGER NOT NULL, images INTEGER NOT NULL, calls INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, PRIMARY KEY(model,reading,edge,images)) STRICT;
            CREATE TABLE IF NOT EXISTS review_labels (evidence TEXT PRIMARY KEY, category TEXT NOT NULL) STRICT;").map_err(|_|STORAGE)?;
        Ok(Self(conn))
    }

    pub(super) fn registered_models(&self) -> Result<Vec<&'static str>, Error> {
        let mut ids = Vec::new();
        for preset in MODELS {
            if self.encrypted(preset.provider)?.is_some() {
                ids.push(preset.id);
            }
        }
        Ok(ids)
    }
    pub(super) fn encrypted(&self, provider: Provider) -> Result<Option<Vec<u8>>, Error> {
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

    // Queue discovery is read-only. In particular, don't initialize an empty
    // credential database on a profile that hasn't enabled the optional panel.
    fn known_keys(root: &Path) -> Result<std::collections::HashSet<String>, Error> {
        let path = root.join("results.sqlite3");
        if !path.is_file() {
            return Ok(Default::default());
        }
        let connection =
            Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|_| STORAGE)?;
        let mut stmt = connection
            .prepare("SELECT evidence FROM results")
            .map_err(|_| STORAGE)?;
        let keys = stmt.query_map([], |r| r.get(0)).map_err(|_| STORAGE)?;
        keys.collect::<Result<_, _>>().map_err(|_| STORAGE)
    }

    pub(super) fn all(&self) -> Result<HashMap<String, Finding>, Error> {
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
    // Partial groups are not a finding: only the execution path can read
    // them, and only with the same evidence, request layout and model.
    pub fn load_batch(&self, evidence: &str, batch: &str) -> Result<Option<Finding>, Error> {
        let value: Option<String> = self
            .0
            .query_row(
                "SELECT finding FROM scene_batches WHERE evidence=?1 AND batch=?2",
                params![evidence, batch],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| STORAGE)?;
        value
            .map(|raw| serde_json::from_str(&raw).map_err(|_| STORAGE))
            .transpose()
    }
    pub fn save_batch(&self, evidence: &str, batch: &str, finding: &Finding) -> Result<(), Error> {
        let value = serde_json::to_string(finding).map_err(|_| STORAGE)?;
        self.0
            .execute(
                "INSERT OR REPLACE INTO scene_batches VALUES(?1,?2,?3)",
                params![evidence, batch, value],
            )
            .map_err(|_| STORAGE)?;
        Ok(())
    }
    pub fn save(&self, pair: &Pair, finding: &Finding) -> Result<(), Error> {
        self.save_together(std::iter::once((pair, finding)))
    }
    pub(super) fn save_together<'a>(
        &self,
        rows: impl IntoIterator<Item = (&'a Pair, &'a Finding)>,
    ) -> Result<(), Error> {
        let tx = self.0.unchecked_transaction().map_err(|_| STORAGE)?;
        for (pair, finding) in rows {
            let value = serde_json::to_string(finding).map_err(|_| STORAGE)?;
            let key = pair.key();
            tx.execute(
                "INSERT OR REPLACE INTO results VALUES(?1,?2)",
                params![key, value],
            )
            .map_err(|_| STORAGE)?;
            if finding.category != Category::Unavailable {
                tx.execute("DELETE FROM scene_batches WHERE evidence=?1", [key])
                    .map_err(|_| STORAGE)?;
            }
        }
        tx.commit().map_err(|_| STORAGE)
    }
}

impl OverlapAi {
    // Settings must not scan the review queue or replace the preview token.
    pub(super) fn settings_snapshot(&self) -> Result<serde_json::Value, Error> {
        let cache = Cache::open(&self.root)?;
        Ok(serde_json::json!({
            "models": MODELS, "keys": cache.registered_models()?,
            "running": self.lock()?.progress.running
        }))
    }

    // Personal labels survive a model change, but never a new evidence key.
    // The original model classification and its page observations stay intact.
    pub(super) fn classify(
        &self,
        candidate: &str,
        evidence: &str,
        category: Option<Category>,
    ) -> Result<String, Error> {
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
        Ok(pair.review)
    }

    // Use one snapshot for queue membership and the local safety rules.
    // This is also called on the worker immediately before each upload and save.
    pub(super) fn pairs(&self, scope: Scope, one: Option<&str>) -> Result<Vec<Pair>, Error> {
        Ok(self.pending_pairs(scope, one, None)?.into_iter()
            .filter_map(|(pair, decision, _)| decision.is_none().then_some(pair))
            .collect())
    }

    fn pending_pairs(
        &self, scope: Scope, one: Option<&str>, downloads: Option<&super::automatic::Queue>,
    ) -> Result<Vec<(Pair, Option<AppDecision>, Vec<(u32, u32)>)>, Error> {
        // read_connection already opens a read-only WAL transaction on disk.
        let snapshot = self.repository.read_connection().map_err(|_| STORAGE)?;
        let review_ids = downloads.map(|ids| serde_json::to_string(&ids.keys().collect::<Vec<_>>())
            .map_err(|_| STORAGE)).transpose()?;
        let which = if one.is_some() {
            "AND c.candidate_id=?1"
        } else if review_ids.is_some() {
            "AND r.review_id IN (SELECT value FROM json_each(?1))"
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
            OR EXISTS(SELECT 1 FROM download_pages p JOIN overlap_color_v1 color ON color.digest=p.sha256
                 WHERE p.entry_id=r.entry_id AND p.excluded=0 AND color.score>=8)
            OR EXISTS(SELECT 1 FROM download_pages p JOIN overlap_color_v1 color ON color.digest=p.sha256
                 WHERE p.entry_id=c.existing_entry_id AND p.excluded=0 AND color.score>=8)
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
            .query_map(rusqlite::params_from_iter(one.or(review_ids.as_deref())), |r| {
                let pair = Pair {
                    color_incoming: None,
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
                    samples: Vec::new(),
                };
                Ok((pair, r.get::<_, bool>(13)?))
            })
            .map_err(|_| STORAGE)?;
        let rows = rows.collect::<Result<Vec<_>, _>>().map_err(|_| STORAGE)?;
        let mut pairs = Vec::new();
        let mut routes_by_review = HashMap::new();
        // Unequal counts can now be resolved by a prior afterword classification.
        // Include the siblings of cached comparisons, even if the requested edge
        // itself has no finding. A single-item final check always loads the review.
        let saved = if one.is_none() {
            Some(Cache::known_keys(&self.root)?)
        } else {
            None
        };
        let affected: std::collections::HashSet<String> = rows
            .iter()
            .filter(|(p, _)| saved.as_ref().is_some_and(|s| s.contains(&p.key())))
            .map(|(p, _)| p.review.clone())
            .collect();
        for (mut pair, may_resolve_locally) in rows {
            let mut decision = None;
            let mut reserve = Vec::new();
            if scope == Scope::Readability
                && one.is_none()
                && !saved.as_ref().is_some_and(|s| s.contains(&pair.key()))
            {
                continue;
            }
            if one.is_some()
                || affected.contains(&pair.review)
                || may_resolve_locally
            {
                let routes = match routes_by_review.entry(pair.review.clone()) {
                    std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        let review = super::super::sqlite_repository::read_download_overlap_review(
                            &snapshot,
                            &pair.review,
                        )
                        .map_err(|_| STORAGE)?
                        .ok_or(STORAGE)?;
                        let decisions = overlap_app_decisions(&review);
                        entry.insert(
                            review
                                .candidates
                                .iter()
                                .filter(|c| c.decision.is_none())
                                .map(|c| {
                                    // Quote saved coordinates only, without opening any files.
                                    let potential = if one.is_none() && scope == Scope::Manual
                                        && c.color_incoming.is_none() && c.readability_sample.is_empty()
                                        && c.existing_unique_pages > 0
                                        && c.existing_unique_pages == c.incoming_unique_pages
                                        && super::trusted::reading_tie(c, &review.incoming)
                                    {
                                        super::readability::samples(c)
                                    } else {
                                        Vec::new()
                                    };
                                    (
                                        c.candidate_id.clone(),
                                        (c.readability_sample.clone(), c.color_incoming,
                                            decisions.get(c.candidate_id.as_str()).copied(), potential),
                                    )
                                })
                                .collect::<HashMap<_, _>>(),
                        )
                    }
                };
                let Some((sample, color, app_decision, potential)) = routes.get(&pair.candidate) else {
                    continue;
                };
                decision = *app_decision;
                pair.color_incoming = *color;
                if scope == Scope::Readability && (color.is_some() || sample.is_empty()) {
                    continue;
                }
                if scope == Scope::Readability || one.is_none() {
                    pair.samples.clone_from(sample);
                    reserve.clone_from(potential);
                }
            }
            pairs.push((pair, decision, reserve));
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
        let (mut preview, plan) = self.build_preview(options, filter, page, retry, None)?;
        let mut state = self.lock()?;
        if !state.progress.running {
            state.plan = Some(plan);
        }
        preview.progress = state.progress.clone();
        Ok(preview)
    }

    pub(super) fn build_preview(
        &self, options: Options, filter: Option<Category>, page: usize, retry: bool,
        downloads: Option<&super::automatic::Queue>,
    ) -> Result<(Preview, Plan), Error> {
        if options.images == 0 || page == 0 {
            return Err("각 항목에 1 이상의 정수를 입력하세요.");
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
        let mut jobs = Vec::new();
        let mut seen_reading = std::collections::HashSet::new();
        let mut ai_count = 0;
        for (pair, app_decision, reserve) in self.pending_pairs(options.scope, None, downloads)? {
            let count = u64::from(pair.count());
            let evidence = pair.key();
            let saved = cached.get(&evidence);
            if let Some(queue) = downloads {
                match queue.get(&pair.review) {
                    // An interrupted batch can resume only the original evidence,
                    // including outstanding readability samples after a saved diff.
                    Some(Some(selected)) if selected.contains(&evidence) => {}
                    Some(None) if saved.is_none() => {}
                    _ => continue,
                }
            }
            let mut original_category = None;
            let mut finding = if let Some(saved) = saved {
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
            } else if app_decision.is_some() {
                Finding::local(Category::Local, "앱 판정으로 전송 대상에서 제외했습니다.")
            } else {
                Finding::local(Category::Waiting, "아직 분석하지 않은 비교입니다.")
            };
            if pair.color_incoming.is_some() {
                finding.category = Category::Review;
                finding.reason = "컬러·흑백 판본은 직접 선택하세요.".into();
            }
            ai_count += usize::from(finding.ai);
            if app_decision.is_none() && pair.color_incoming.is_none() {
                let reading_only = !pair.samples.is_empty() && finding.ai
                    && seen_reading.insert((pair.a.min(pair.b), pair.a.max(pair.b)));
                let needs_diff = count > 0 && (finding.category == Category::Waiting
                    || (retry && finding.category == Category::Unavailable));
                if reading_only || needs_diff {
                    let samples = if reading_only { &pair.samples } else { &reserve };
                    let item = BatchItem {
                        candidate_id: pair.candidate.clone(),
                        a: pair.a,
                        b: pair.b,
                        images: if reading_only { 0 } else { pair.count() },
                        reading_images: samples.len() as u32 * 2,
                    };
                    let total = u64::from(item.images) + u64::from(item.reading_images);
                    waiting_images += total;
                    jobs.push((total, pair.clone(), reserve, item));
                }
            }
            *counts.entry(finding.category).or_insert(0) += 1;
            if filter.is_none_or(|category| category == finding.category) {
                rows.push(Row {
                    app_decision,
                    color_incoming: pair.color_incoming,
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
        // The slider covers the whole queue. Bind only the affordable prefix
        // to the token. Equal weights keep the repository's stable order.
        jobs.sort_by_key(|job| job.0);
        let mut batch = Vec::with_capacity(jobs.len());
        for (total, pair, reserve, item) in jobs {
            batch.push(item);
            if total <= options.images.saturating_sub(images) {
                images += total;
                if !reserve.is_empty() {
                    plan.reading_reserve.insert(pair.candidate.clone(), reserve);
                }
                plan.pairs.push(pair);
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
        // Continue through this filter in display order without sending off-page findings.
        let following = rows
            .iter()
            .skip(page * PAGE_SIZE)
            .map(|row| (row.review_id.clone(), row.b, row.candidate_id.clone()))
            .collect();
        let rows = rows
            .into_iter()
            .skip((page - 1) * PAGE_SIZE)
            .take(PAGE_SIZE)
            .collect();
        let preview = Preview {
            token: plan.token.clone(),
            key_saved,
            model: model.id,
            models: MODELS,
            waiting_images,
            group_size: super::evidence::BATCH_IMAGES,
            reading_usage: cache.usage_for(model, true),
            usage: cache.usage_for(model, false),
            requests: plan.pairs.len(),
            batch,
            images,
            counts,
            ai_count,
            page,
            filtered,
            review_ids,
            following,
            rows,
            progress: Progress::default(),
        };
        Ok((preview, plan))
    }
}
