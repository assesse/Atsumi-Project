//! Optional, bounded classification of already detected overlap pairs.
//! Never applies a download decision, merge, exclusion or acknowledgement.
mod audit;
mod automatic;
pub(crate) use automatic::{enqueue_review, revoke_reviews};
mod catalog;
pub(crate) mod color;
mod editions;
mod evidence;
mod groups;
mod models;
mod provider;
mod readability;
mod throttle;
mod trusted;
mod usage;
pub(crate) use trusted::enrich;
#[cfg(test)]
mod tests;

use super::SqliteRepository;
use crate::{application::ArtifactStore, thumbnail::CancellationToken};
use catalog::{Cache, Options, Pair, Scope};
use models::{preset, Preset};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
};
use tauri::{Emitter, Manager};

type Error = &'static str;
const BUSY: &str = "이미 AI 분류 중입니다.";
const INTERNAL: &str = "AI 분류 작업을 시작하거나 확인하지 못했습니다.";

pub(crate) use crate::domain::overlap_ai::Category;
use crate::domain::overlap_ai::{Finding, Observation};

impl Finding {
    fn local(category: Category, reason: &str) -> Self {
        Self {
            category,
            reason: reason.into(),
            ai: false,
            model: None,
            tokens: None,
            pages: vec![],
            readability: None,
        }
    }
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    running: bool,
    stopping: bool,
    scope: Option<Scope>,
    model: Option<&'static str>,
    total: usize,
    done: usize,
    skipped: usize,
    calls: usize,
    images: usize,
    tokens: u64,
    retries: usize,
    retry_at_ms: Option<u64>,
    error: Option<Error>,
}

struct Plan {
    token: String,
    scope: Scope,
    model: &'static Preset,
    pairs: Vec<Pair>,
    // Coordinates potentially needed after the differences have been judged.
    reading_reserve: std::collections::HashMap<String, Vec<(u32, u32)>>,
}
impl Plan {
    fn new(scope: Scope, model: &'static Preset) -> Self {
        Self {
            token: uuid::Uuid::new_v4().to_string(),
            scope,
            model,
            pairs: vec![],
            reading_reserve: Default::default(),
        }
    }
}
#[derive(Default)]
struct State {
    plan: Option<Plan>,
    quote: Option<automatic::Quote>,
    deferred: std::collections::HashSet<String>,
    automatic: bool,
    active_reviews: std::collections::HashSet<String>,
    progress: Progress,
    cancel: CancellationToken,
}

pub(crate) struct OverlapAi {
    repository: Arc<SqliteRepository>,
    store: Arc<dyn ArtifactStore>,
    root: PathBuf,
    state: Mutex<State>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Request {
    Settings,
    Preview {
        options: Options,
        filter: Option<Category>,
        page: usize,
        retry: bool,
    },

    Classify {
        candidate: String,
        evidence: String,
        category: Option<Category>,
    },
    Key {
        model: String,
        key: Option<String>,
    },
    Start {
        model: String,
        token: String,
        candidates: Vec<String>,
    },
    Downloads {
        options: Option<Options>,
        decision: Option<automatic::Decision>,
    },
    OpenLogs,
    Status,
    Stop,
}

impl OverlapAi {
    pub(crate) fn new(
        repository: Arc<SqliteRepository>,
        store: Arc<dyn ArtifactStore>,
        root: PathBuf,
    ) -> Self {
        Self {
            repository,
            store,
            root,
            state: Mutex::default(),
        }
    }
    fn lock(&self) -> Result<MutexGuard<'_, State>, Error> {
        self.state.lock().map_err(|_| INTERNAL)
    }

    // A single-use, native snapshot prevents newly arriving work from being
    // billed under the user's previous preview. No page paths come from IPC.
    fn begin(
        &self,
        token: &str,
        model: &str,
        candidates: &[String],
    ) -> Result<(Plan, CancellationToken), Error> {
        let mut state = self.lock()?;
        if state.progress.running {
            return Err(BUSY);
        }
        let slot = &mut state.plan;
        if !slot.as_ref().is_some_and(|plan| {
            plan.token == token && plan.model.id == model && !plan.pairs.is_empty()
        }) {
            return Err("분석 대상이 변경되었습니다. 목록을 새로 고쳐 주세요.");
        }
        let mut plan = slot.take().ok_or(INTERNAL)?;
        let selected: std::collections::HashSet<_> = candidates.iter().collect();
        plan.pairs.retain(|p| selected.contains(&p.candidate));

        if plan.pairs.is_empty() || plan.pairs.len() != candidates.len() {
            return Err("분석할 항목을 다시 선택해 주세요.");
        }
        Ok(Self::activate(&mut state, plan, false))
    }

    fn activate(state: &mut State, plan: Plan, automatic: bool) -> (Plan, CancellationToken) {
        state.plan = None;
        state.automatic = automatic;
        state.active_reviews = plan.pairs.iter().map(|pair| pair.review.clone()).collect();
        state.cancel = CancellationToken::new();
        state.progress = Progress {
            running: true,
            total: plan.pairs.len(),
            scope: Some(plan.scope),
            model: Some(plan.model.id),
            ..Progress::default()
        };
        (plan, state.cancel.clone())
    }

    fn automatic_allowed(&self) -> bool {
        use crate::application::StateRepository;
        self.repository.settings_get().is_ok_and(|s|
            s.download_check_mode == crate::domain::DownloadCheckMode::LocalAi)
    }

    fn finish(&self, result: Result<(), Error>) {
        if let Ok(mut state) = self.lock() {
            state.progress.error = result.err();
            state.progress.running = false;
            state.active_reviews.clear();
            state.progress.retry_at_ms = None;
        }
    }
    fn current(&self, scope: Scope, pair: &Pair) -> Result<bool, Error> {
        Ok(self.pairs(scope, Some(&pair.candidate))?.first() == Some(pair))
    }

    #[cfg(test)]
    fn run(
        &self,
        plan: Plan,
        cancel: &CancellationToken,
        quitting: impl Fn() -> bool,
        mut send: impl FnMut(Value) -> Result<Value, Error>,
    ) -> Result<(), Error> {
        self.run_with_log(plan, cancel, quitting, |request, _| {
            send(request).map_err(Into::into)
        })
    }

    fn run_with_log(
        &self,
        plan: Plan,
        cancel: &CancellationToken,
        quitting: impl Fn() -> bool,
        mut send: impl FnMut(Value, &mut audit::Exchange) -> Result<Value, throttle::Failure>,
    ) -> Result<(), Error> {
        let cache = Cache::open(&self.root)?;
        let stop = || cancel.is_cancelled() || quitting();
        for block in editions::blocks(&plan.pairs) {
            if stop() {
                break;
            }
            if block.len() > 1
                && self.compare_editions(&plan, &block, &cache, cancel, &stop, &mut send)?
            {
                continue;
            }
            for pair in block.into_iter().cloned() {
                if stop() {
                    break;
                }
                if !pair.samples.is_empty() {
                    self.compare_text(plan.model, &pair, &cache, cancel, &stop, &mut send)?;
                    continue;
                }
                if cache.finished(&pair)? || !self.current(plan.scope, &pair)? {
                    self.lock()?.progress.skipped += 1;
                    continue;
                }
                let evidence = self.prepare(&pair, cancel);
                if stop() {
                    break;
                }
                let Some(evidence) = evidence else {
                    if self.current(plan.scope, &pair)? {
                        cache.save(
                            &pair,
                            &Finding::local(
                                Category::Unavailable,
                                "원본 또는 페이지 대응 정보를 검증할 수 없어 전송하지 않았습니다.",
                            ),
                        )?;
                    }
                    self.lock()?.progress.skipped += 1;
                    continue;
                };
                if !self.unchanged(&evidence) || !self.current(plan.scope, &pair)? {
                    self.lock()?.progress.skipped += 1;
                    continue;
                }
                let finding = if evidence.len() == 0 {
                    Finding::local(
                        Category::Same,
                        "페이지 순서를 다시 대조한 결과, 남은 차이가 없습니다.",
                    )
                } else {
                    let Some(finding) = self.compare_groups(
                        plan.model, &pair, &evidence, &cache, cancel, &stop, &mut send,
                    )?
                    else {
                        continue;
                    };
                    finding
                };
                // Settle an in-flight paid request on stop. Discard late evidence
                // if the user or the automatic classifier changed the comparison.
                if self.current(plan.scope, &pair)? && self.unchanged(&evidence) {
                    cache.save(&pair, &finding)?;
                    self.complete_comparison(&plan, &pair, &cache, cancel, &stop, &mut send)?;
                } else {
                    self.lock()?.progress.skipped += 1;
                }
                if finding.ai && finding.pages.is_empty() {
                    return Err("판정 거절 또는 불완전 응답으로 추가 전송을 멈췄습니다. 해당 쌍은 추가 확인으로 분류했습니다.");
                }
            }
        }
        Ok(())
    }

    fn execute(self: Arc<Self>, request: Request, app: tauri::AppHandle) -> Result<Value, Error> {
        match request {
            Request::Settings => self.settings_snapshot(),
            Request::Preview {
                options,
                filter,
                page,
                retry,
            } => Ok(json!(self.preview(options, filter, page, retry)?)),
            Request::Classify {
                candidate,
                evidence,
                category,
            } => {
                let review = self.classify(&candidate, &evidence, category)?;
                let _ = app.emit_to("main", "atsumi:overlap-evidence", vec![review]);
                Ok(Value::Null)
            }
            Request::Key { model, key } => {
                let mut state = self.lock()?;
                if state.progress.running {
                    return Err(BUSY);
                }
                let provider = preset(&model)?.provider;
                let registered = key.is_some();
                Cache::open(&self.root)?.set_key(provider, key)?;
                state.quote = None;
                if registered {
                    state.deferred.clear();
                }
                if state.progress.error.is_some()
                    && state.progress.model.is_some_and(|id| {
                        preset(id).is_ok_and(|previous| previous.provider == provider)
                    })
                {
                    state.progress = Progress::default();
                }
                state.plan = None;
                Ok(Value::Null)
            }
            Request::OpenLogs => {
                const ERROR: &str = "AI 로그 폴더를 열지 못했습니다.";
                let path = self.root.join("logs");
                std::fs::create_dir_all(&path).map_err(|_| ERROR)?;
                self.store
                    .open_with_default_viewer(&path)
                    .map_err(|_| ERROR)?;
                Ok(Value::Null)
            }
            Request::Status => Ok(json!(self.lock()?.progress)),
            Request::Stop => {
                let mut state = self.lock()?;
                self.stop_active(&mut state)?;
                Ok(json!(state.progress))
            }
            Request::Start {
                model,
                token,
                candidates,
            } => {
                let (plan, cancel) = self.begin(&token, &model, &candidates)?;
                self.launch(plan, cancel, app, false)
            }
            Request::Downloads { options, decision } => {
                match self.begin_downloads(options, decision)? {
                    automatic::Start::Run(plan, cancel) => self.launch(plan, cancel, app, true),
                    automatic::Start::Ask { token, usd } => Ok(json!({ "token": token, "usd": usd })),
                    automatic::Start::Idle => Ok(Value::Null),
                }
            }
        }
    }

    fn launch(self: Arc<Self>, plan: Plan, cancel: CancellationToken, app: tauri::AppHandle, automatic: bool) -> Result<Value, Error> {
        let worker = self.clone();
        let result = std::thread::Builder::new()
            .name("atsumi-overlap-ai".into())
            .spawn(move || {
                let reviews: Vec<_> = plan.pairs.iter().map(|p| p.review.clone()).collect();
                let work = || {
                    let provider = plan.model.provider;
                    let key = Cache::open(&worker.root)?.load_key(provider)?;
                    let client = provider::client()?;
                    worker.run_with_log(
                        plan,
                        &cancel,
                        || app.state::<crate::interface::AppState>().is_quitting(),
                        |body, log| {
                            if automatic && !worker.automatic_allowed() {
                                return Err("다운로드 검사 설정이 바뀌어 자동 분석을 중단했습니다.".into());
                            }
                            provider::send(&client, provider, &key, body, log)
                        },
                    )
                };
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
                    .unwrap_or(Err(INTERNAL));
                let result = if automatic {
                    let complete = result.is_ok() && !cancel.is_cancelled()
                        && !app.state::<crate::interface::AppState>().is_quitting();
                    result.and(worker.settle_downloads(&reviews, complete))
                } else {
                    result
                };
                worker.finish(result);
                // The regular local sweep decides only after the paid batch has
                // settled. The panel may have been closed in the meantime.
                let _ = app.emit_to("main", "atsumi:overlap-evidence", reviews);
            });
        if result.is_err() {
            self.finish(Err(INTERNAL));
            return Err(INTERNAL);
        }
        Ok(json!(self.lock()?.progress))
    }
}

#[tauri::command]
pub(crate) async fn overlap_ai(
    window: tauri::Webview,
    service: tauri::State<'_, Arc<OverlapAi>>,
    request: Request,
) -> Result<Value, Error> {
    let app = window.app_handle().clone();
    let url = window.url().map_err(|_| INTERNAL)?;
    if !crate::frontend_origin::trusted_main(
        window.label(),
        &url,
        cfg!(debug_assertions),
        app.config().build.dev_url.as_ref(),
    ) || app.state::<crate::interface::AppState>().is_quitting()
    {
        return Err("Atsumi 기본 창에서만 사용할 수 있습니다.");
    }
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.execute(request, app))
        .await
        .map_err(|_| INTERNAL)?
}
