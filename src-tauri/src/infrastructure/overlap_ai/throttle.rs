//! Retry only explicit, temporary 429 rejections, never ambiguous transport errors.
use super::{
    audit::Exchange,
    evidence::Batch,
    models::{Preset, Provider},
    Cache, Error, OverlapAi, Pair, Scope,
};
use reqwest::header::HeaderMap;
use serde_json::Value;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const QUOTA: Error = "잔액 또는 결제·사용 한도를 확인하세요. 분석을 중단했습니다.";
const LIMITED: Error = "일시적인 API 요청 제한입니다.";
const MAX_RETRIES: u32 = 6;

#[derive(Debug)]
pub(super) enum Failure {
    Stop(Error),
    Limited(Option<Duration>),
}
impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        Self::Stop(error)
    }
}
impl Failure {
    pub(super) fn message(&self) -> Error {
        match self {
            Self::Stop(e) => e,
            Self::Limited(_) => LIMITED,
        }
    }
    pub(super) fn wait_secs(&self) -> Option<u64> {
        if let Self::Limited(Some(d)) = self {
            Some(d.as_secs())
        } else {
            None
        }
    }
}

fn seconds(value: &str) -> Option<Duration> {
    let n = value.trim().parse::<f64>().ok()?;
    (n >= 0. && n.is_finite()).then(|| Duration::from_secs(n.ceil() as u64))
}

pub(super) fn rate_limit(provider: Provider, headers: &HeaderMap, body: &Value) -> Failure {
    let err = &body["error"];
    let retry_after = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            seconds(v).or_else(|| {
                httpdate::parse_http_date(v)
                    .ok()
                    .map(|at| at.duration_since(SystemTime::now()).unwrap_or_default())
            })
        })
        .or_else(|| {
            headers
                .get("retry-after-ms")?
                .to_str()
                .ok()?
                .parse::<u64>()
                .ok()
                .map(Duration::from_millis)
        })
        .or_else(|| {
            err["details"]
                .as_array()?
                .iter()
                .find_map(|d| seconds(d["retryDelay"].as_str()?.strip_suffix('s')?))
        });
    // Inspect response text locally. Never put it in logs or UI.
    let hard = [
        "insufficient_quota",
        "quota_exceeded",
        "quota_exhausted",
        "billing_hard_limit",
        "billing_not_active",
        "billing limit",
        "billing disabled",
        "credit_balance",
        "insufficient_funds",
        "not enough credits",
        "budget exhausted",
        "quota exhausted",
        "insufficient_credit",
        "insufficient balance",
        "credit balance",
        "payment required",
        "spend_limit",
        "spend limit",
        "hard_limit",
        "usage_limit_reached",
        "perday",
        "per_day",
        "per day",
        "monthly",
        "daily",
        "limit: 0",
        "limit of 0",
    ];
    let denied = |s: &str| {
        let lower = s.to_ascii_lowercase();
        hard.iter().any(|m| lower.contains(m))
    };
    // Gemini gives the same "check your plan and billing details" advice for RPM and daily limits.
    if ["code", "type", "message", "status"]
        .iter()
        .any(|&k| err[k].as_str().is_some_and(denied))
        || err["details"].as_array().is_some_and(|ds| {
            ds.iter().any(|d| {
                d["violations"].as_array().is_some_and(|vs| {
                    vs.iter().any(|v| {
                        v["quotaId"].as_str().is_some_and(denied)
                            || v["quotaValue"] == "0"
                            || v["quotaValue"] == 0
                    })
                })
            })
        })
        || (provider == Provider::Anthropic && retry_after.is_none())
    {
        return Failure::Stop(QUOTA);
    }
    Failure::Limited(retry_after)
}

fn delay(server: Option<Duration>, attempt: u32) -> Duration {
    server
        .unwrap_or_else(|| Duration::from_secs((2u64 << attempt).min(60)))
        .max(Duration::from_secs(1))
}

impl OverlapAi {
    fn pause_for_limit(&self, duration: Duration, stop: &impl Fn() -> bool) -> Result<bool, Error> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        self.lock()?.progress.retry_at_ms = Some(
            now.saturating_add(duration)
                .as_millis()
                .min(u64::MAX as u128) as u64,
        );
        let started = Instant::now();
        let resume = loop {
            if stop() {
                break false;
            }
            if started.elapsed() >= duration {
                break true;
            }
            std::thread::sleep(
                duration
                    .saturating_sub(started.elapsed())
                    .min(Duration::from_millis(150)),
            );
        };
        self.lock()?.progress.retry_at_ms = None;
        Ok(resume)
    }

    pub(super) fn send_approved(
        &self,
        model: &Preset,
        pair: &Pair,
        batch: &Batch<'_>,
        cache: &Cache,
        stop: &impl Fn() -> bool,
        send: &mut impl FnMut(Value, &mut Exchange) -> Result<Value, Failure>,
    ) -> Result<Option<(Exchange, Value)>, Error> {
        let images = &batch.images;
        let reading = !pair.samples.is_empty();
        let scope = if reading {
            Scope::Readability
        } else {
            Scope::Manual
        };
        self.send_checked(
            model,
            pair,
            images,
            1,
            cache,
            stop,
            send,
            || {
                Ok(self.current(scope, pair)?
                    && self.batch_unchanged(batch)
                    && (reading || !cache.finished(pair)?))
            },
            || {
                super::provider::batch_body(
                    model,
                    pair,
                    images,
                    batch.index,
                    batch.evidence.count(),
                    batch.evidence.hints(batch.index),
                )
            },
        )
    }

    pub(super) fn send_checked(
        &self,
        model: &Preset,
        pair: &Pair,
        images: &[super::evidence::Image],
        count: usize,
        cache: &Cache,
        stop: &impl Fn() -> bool,
        send: &mut impl FnMut(Value, &mut Exchange) -> Result<Value, Failure>,
        current: impl Fn() -> Result<bool, Error>,
        body: impl Fn() -> Value,
    ) -> Result<Option<(Exchange, Value)>, Error> {
        let reading = !pair.samples.is_empty();
        let mut retries = 0;
        loop {
            if stop() {
                return Ok(None);
            }
            if (retries > 0 || !reading) && !current()? {
                self.lock()?.progress.skipped += count;
                return Ok(None);
            }
            let request = body();
            if stop() {
                return Ok(None);
            }
            {
                let mut state = self.lock()?;
                if retries == 0 {
                    state.progress.calls += 1;
                    state.progress.images += images.len();
                } else {
                    state.progress.retries += 1;
                }
            }
            match Exchange::send(&self.root, model, pair, images, request, send) {
                Ok((log, response)) => {
                    cache.track_usage(model, reading, images.len(), &response);
                    return Ok(Some((log, response)));
                }
                Err(Failure::Stop(e)) => return Err(e),
                Err(Failure::Limited(server)) => {
                    if retries >= MAX_RETRIES {
                        return Err(
                            "API 요청 제한이 계속돼 중단했습니다. 완료한 판정은 저장했습니다.",
                        );
                    }
                    if !self.pause_for_limit(delay(server, retries), stop)? {
                        return Ok(None);
                    }
                    retries += 1;
                }
            }
        }
    }
}
