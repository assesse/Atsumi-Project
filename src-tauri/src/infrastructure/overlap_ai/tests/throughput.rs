use super::*;
use reqwest::header::HeaderMap;
use std::time::Duration;
use throttle::{rate_limit, Failure};

#[test]
fn distinguishes_spending_caps_from_retryable_limits() {
    let mut headers = HeaderMap::new();
    let short = json!({"error":{"type":"rate_limit_error"}});
    assert!(matches!(
        rate_limit(Provider::OpenAI, &headers, &short),
        Failure::Limited(None)
    ));
    assert!(matches!(
        rate_limit(Provider::Anthropic, &headers, &short),
        Failure::Stop(_)
    ));
    headers.insert("retry-after", "3".parse().unwrap());
    for provider in [Provider::OpenAI, Provider::Anthropic, Provider::Google] {
        assert!(
            matches!(rate_limit(provider,&headers,&short),Failure::Limited(Some(t)) if t.as_secs()==3)
        );
        for code in [
            "insufficient_quota",
            "usage_limit_reached",
            "spend_limit",
            "insufficient_credit",
        ] {
            let body = json!({"error":{"code":code}});
            assert!(matches!(
                rate_limit(provider, &headers, &body),
                Failure::Stop(_)
            ));
        }
    }
    let mut google = json!({"error":{"status":"RESOURCE_EXHAUSTED","message":"Check your plan and billing details", "details":[{"retryDelay":"1.25s"},{"violations":[{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}]}]}});
    assert!(
        matches!(rate_limit(Provider::Google,&HeaderMap::new(),&google),Failure::Limited(Some(t)) if t.as_secs()==2)
    );
    google["error"]["details"][1]["violations"][0]["quotaId"] =
        json!("GenerateRequestsPerDayPerProjectPerModel");
    assert!(matches!(
        rate_limit(Provider::Google, &headers, &google),
        Failure::Stop(_)
    ));
}

#[test]
fn retry_reuses_approval_and_records_only_reported_usage() {
    let (_temp, s) = fixture();
    let preview = json!(s.preview(options(), None, 1, false).unwrap());
    assert_eq!(preview["batch"][0]["images"], 1);
    assert_eq!(preview["batch"][0]["readingImages"], 0);
    assert_eq!(preview["usage"], json!([]));
    assert!(preview["models"][0].get("outputBase").is_none());
    let (plan, cancel) = start(&s);
    let mut first = None;
    s.run_with_log(
        plan,
        &cancel,
        || false,
        |body, log| {
            if let Some(ref previous) = first {
                assert_eq!(&body, previous);
                log.status(200);
                let mut answer = extra();
                answer["usage"] =
                    json!({"prompt_tokens":440,"completion_tokens":60,"total_tokens":500});
                Ok(answer)
            } else {
                first = Some(body);
                log.status(429);
                Err(Failure::Limited(Some(Duration::ZERO)))
            }
        },
    )
    .unwrap();
    s.finish(Ok(()));
    let p = s.preview(options(), None, 1, false).unwrap();
    assert_eq!(
        (
            p.progress.calls,
            p.progress.retries,
            p.progress.done,
            p.progress.images,
            p.progress.tokens
        ),
        (1, 1, 1, 1, 500)
    );
    assert_eq!(p.progress.retry_at_ms, None);
    assert_eq!(
        json!(p)["usage"],
        json!([{"images":1,"calls":1,"input":440,"output":60}])
    );
    let cache = Cache::open(&s.root).unwrap();
    assert!(cache.usage_for(&MODELS[0], true).is_empty());
    assert!(cache.usage_for(&MODELS[1], false).is_empty());
    let log = fs::read_to_string(s.root.join("logs/exchanges.jsonl")).unwrap();
    assert_eq!(log.lines().count(), 4);
    assert!(log.contains("429") && !log.contains("data:image"));
}

#[test]
fn wait_can_be_cancelled_and_a_changed_candidate_is_not_replayed() {
    for interrupt in [true, false] {
        let (_temp, s) = fixture();
        let (plan, cancel) = start(&s);
        let mut called = false;
        s.run_with_log(
            plan,
            &cancel,
            || interrupt && s.lock().unwrap().progress.retry_at_ms.is_some(),
            |_, _| {
                assert!(!called);
                called = true;
                if !interrupt {
                    s.repository
                        .connection()
                        .unwrap()
                        .execute("UPDATE download_overlap_reviews SET revision=2", [])
                        .unwrap();
                }
                Err(Failure::Limited(Some(Duration::from_secs(if interrupt {
                    60
                } else {
                    1
                }))))
            },
        )
        .unwrap();
        assert!(called);
        let p = &s.lock().unwrap().progress;
        assert_eq!(
            (p.retries, p.done, p.skipped, p.retry_at_ms),
            (0, 0, usize::from(!interrupt), None)
        );
    }
}

#[test]
fn usage_splits_include_thinking_and_cache_only_once() {
    assert_eq!(usage::split(Provider::OpenAI, &extra()), None);
    assert_eq!(
        usage::split(
            Provider::Anthropic,
            &json!({"usage":{"input_tokens":100,"cache_creation_input_tokens":3,"cache_read_input_tokens":7,"output_tokens":40}})
        ),
        Some((110, 40))
    );
    for out in [20, 30] {
        assert_eq!(
            usage::split(
                Provider::Google,
                &json!({"usage":{"total_input_tokens":100,"total_output_tokens":out,"total_thought_tokens":10,"total_tokens":130}})
            ),
            Some((100, 30))
        );
    }
}
