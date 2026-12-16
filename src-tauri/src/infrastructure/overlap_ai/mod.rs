//! Optional, bounded classification of already detected overlap pairs.
//! Never applies a download decision, merge, exclusion or acknowledgement.
mod catalog;
mod evidence;
mod models;
mod provider;
mod trusted;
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
const MAX_DIFF: u32 = 8;
const BUSY: &str = "이미 AI 분류 중입니다.";
const INTERNAL: &str = "AI 분류 작업을 시작하거나 확인하지 못했습니다.";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Category {
    Review,
    Variant,
    Exclusive,
    Extra,
    Same,
    Aligned,
    Waiting,
    Unavailable,
    Over,
}

#[derive(Clone, Serialize, Deserialize)]
struct Observation {
    side: char,
    number: u32,
    peer: Option<u32>,
    category: Category,
    confidence: u8,
    reason: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct Finding {
    category: Category,
    reason: String,
    ai: bool,
    #[serde(default)]
    model: Option<String>,
    tokens: Option<u64>,
    pages: Vec<Observation>,
}
impl Finding {
    fn local(category: Category, reason: &str) -> Self {
        Self {
            category,
            reason: reason.into(),
            ai: false,
            model: None,
            tokens: None,
            pages: vec![],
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
    error: Option<Error>,
}

struct Plan {
    token: String,
    scope: Scope,
    model: &'static Preset,
    pairs: Vec<Pair>,
}
impl Plan {
    fn new(scope: Scope, model: &'static Preset) -> Self {
        Self {
            token: uuid::Uuid::new_v4().to_string(),
            scope,
            model,
            pairs: vec![],
        }
    }
}
#[derive(Default)]
struct State {
    plan: Option<Plan>,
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
        if !state.plan.as_ref().is_some_and(|plan| {
            plan.token == token && plan.model.id == model && !plan.pairs.is_empty()
        }) {
            return Err("분석 대상이 변경되었습니다. 목록을 새로 고쳐 주세요.");
        }
        let mut plan = state.plan.take().ok_or(INTERNAL)?;
        plan.pairs.retain(|p| candidates.contains(&p.candidate));
        if plan.pairs.is_empty() || plan.pairs.len() != candidates.len() {
            return Err("분석할 항목을 다시 선택해 주세요.");
        }
        state.cancel = CancellationToken::new();
        state.progress = Progress {
            running: true,
            total: plan.pairs.len(),
            scope: Some(plan.scope),
            model: Some(plan.model.id),
            ..Progress::default()
        };
        Ok((plan, state.cancel.clone()))
    }
    fn finish(&self, result: Result<(), Error>) {
        if let Ok(mut state) = self.lock() {
            state.progress.error = result.err();
            state.progress.running = false;
        }
    }
    fn current(&self, scope: Scope, pair: &Pair) -> Result<bool, Error> {
        Ok(self.pairs(scope, Some(&pair.candidate))?.first() == Some(pair))
    }

    fn run(
        &self,
        plan: Plan,
        cancel: &CancellationToken,
        quitting: impl Fn() -> bool,
        mut send: impl FnMut(Value) -> Result<Value, Error>,
    ) -> Result<(), Error> {
        let cache = Cache::open(&self.root)?;
        let stop = || cancel.is_cancelled() || quitting();
        for pair in plan.pairs {
            if stop() {
                break;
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
            let images = &evidence.images;
            let finding = if images.is_empty() {
                Finding::local(
                    Category::Same,
                    "페이지 순서를 다시 대조한 결과, 남은 차이가 없습니다.",
                )
            } else {
                let request = provider::body(plan.model, &pair, images);
                {
                    let mut state = self.lock()?;
                    if stop() {
                        break;
                    }
                    state.progress.calls += 1;
                    state.progress.images += images.len();
                }
                let response = send(request)?;
                let finding = provider::parse(plan.model, &response, images);
                if let Some(tokens) = finding.tokens {
                    let mut state = self.lock()?;
                    state.progress.tokens = state.progress.tokens.saturating_add(tokens);
                }
                finding
            };
            // Settle an in-flight paid request on stop. Discard late evidence
            // if the user or the automatic classifier changed the comparison.
            if self.current(plan.scope, &pair)? && self.unchanged(&evidence) {
                cache.save(&pair, &finding)?;
                self.lock()?.progress.done += 1;
            } else {
                self.lock()?.progress.skipped += 1;
            }
            if finding.ai && finding.pages.is_empty() {
                return Err("판정 거절 또는 불완전 응답으로 추가 전송을 멈췄습니다. 해당 쌍은 추가 확인으로 분류했습니다.");
            }
        }
        Ok(())
    }

    fn execute(self: Arc<Self>, request: Request, app: tauri::AppHandle) -> Result<Value, Error> {
        match request {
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
                self.classify(&candidate, &evidence, category)?;
                Ok(Value::Null)
            }
            Request::Key { model, key } => {
                let mut state = self.lock()?;
                if state.progress.running {
                    return Err(BUSY);
                }
                Cache::open(&self.root)?.set_key(preset(&model)?.provider, key)?;
                state.plan = None;
                Ok(Value::Null)
            }
            Request::Status => Ok(json!(self.lock()?.progress)),
            Request::Stop => {
                let mut state = self.lock()?;
                if state.progress.running {
                    state.cancel.cancel();
                    state.progress.stopping = true;
                }
                Ok(json!(state.progress))
            }
            Request::Start {
                model,
                token,
                candidates,
            } => {
                let (plan, cancel) = self.begin(&token, &model, &candidates)?;
                let worker = self.clone();
                let result = std::thread::Builder::new()
                    .name("atsumi-overlap-ai".into())
                    .spawn(move || {
                        let reviews: Vec<_> = plan.pairs.iter().map(|p| p.review.clone()).collect();
                        let work = || {
                            let provider = plan.model.provider;
                            let key = Cache::open(&worker.root)?.load_key(provider)?;
                            let client = provider::client()?;
                            worker.run(
                                plan,
                                &cancel,
                                || app.state::<crate::interface::AppState>().is_quitting(),
                                |body| provider::send(&client, provider, &key, body),
                            )
                        };
                        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
                            .unwrap_or(Err(INTERNAL));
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
