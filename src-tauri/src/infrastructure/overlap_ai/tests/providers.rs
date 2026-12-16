use super::*;

fn result(provider: Provider, label: &str, confidence: u8) -> Value {
    let text = json!({"pages":[{"id":1, "label":label, "confidence":confidence, "peer":0, "reason":"페이지 근거"}]}).to_string();
    match provider {
        Provider::OpenAI => {
            json!({"choices":[{"finish_reason":"stop","message":{"content":text}}],"usage":{"total_tokens":301}})
        }
        Provider::Google => json!({"status":"completed", "steps":[
            {"type":"thought","content":[{"type":"text","text":"ignored"}]},
            {"type":"model_output","content":[{"type":"text","text":text}]}
        ],"usage":{"total_tokens":301}}),
        Provider::Anthropic => json!({"stop_reason":"end_turn","content":[
            {"type":"thinking","thinking":"ignored"},{"type":"text","text":text}],
            "usage":{"input_tokens":240,"output_tokens":50,"cache_creation_input_tokens":10,"cache_read_input_tokens":1}}),
    }
}

fn image() -> Image {
    Image {
        side: 'B',
        number: 4,
        jpeg: vec![1, 2, 3],
    }
}

#[test]
fn all_presets_build_one_bounded_structured_request_to_their_own_host() {
    let client = provider::client().unwrap();
    let mut ids = std::collections::HashSet::new();
    for model in MODELS {
        assert!(ids.insert(model.id));
        let body = provider::body(model, &pair(), &[image()]);
        assert_eq!(body["model"], model.id);
        assert_eq!(body.to_string().matches("AQID").count(), 1);
        let key = "fake-credential-for-shape-test";
        let request = provider::request(&client, model.provider, key, body.clone()).unwrap();
        let headers = request.headers();
        assert!(request.url().query().is_none());
        assert!(!body.to_string().contains(key));
        assert_eq!(request.url().scheme(), "https");
        assert_eq!(request.method(), reqwest::Method::POST);
        let schema = match model.provider {
            Provider::Google => {
                assert_eq!(
                    request.url().as_str(),
                    "https://generativelanguage.googleapis.com/v1beta/interactions"
                );
                assert_eq!(headers["api-revision"], "2026-05-20");
                assert_eq!(headers["x-goog-api-key"], key);
                assert!(!headers.contains_key("authorization"));
                assert_eq!(body["store"], false);
                assert_eq!(body["input"][2]["data"], "AQID");
                assert_eq!(body["input"][2]["mime_type"], "image/jpeg");
                assert_eq!(
                    body["generation_config"]["max_output_tokens"],
                    if model.image_tokens == 280 { 512 } else { 1280 }
                );
                assert_eq!(body["response_format"]["mime_type"], "application/json");
                &body["response_format"]["schema"]
            }
            Provider::Anthropic => {
                assert_eq!(
                    request.url().as_str(),
                    "https://api.anthropic.com/v1/messages"
                );
                assert_eq!(headers["anthropic-version"], "2026-10-21");
                assert!(!headers.contains_key("x-goog-api-key"));
                assert_eq!(headers["authorization"], format!("Bearer {key}"));
                assert_eq!(body["messages"][0]["content"][2]["source"]["data"], "AQID");
                assert_eq!(
                    body["max_tokens"],
                    if model.id == "claude-opus-5-5" {
                        1280
                    } else {
                        256
                    }
                );
                assert_eq!(body["thinking"].is_null(), model.id == "claude-opus-5-5");
                &body["output_config"]["format"]["schema"]
            }
            Provider::OpenAI => {
                assert_eq!(
                    request.url().as_str(),
                    "https://api.openai.com/v1/chat/completions"
                );
                assert!(!headers.contains_key("x-goog-api-key"));
                assert_eq!(headers["authorization"], format!("Bearer {key}"));
                assert_eq!(body["store"], false);
                assert_eq!(
                    body["messages"][1]["content"][2]["image_url"]["detail"],
                    "low"
                );
                assert_eq!(body["max_completion_tokens"], 256);
                &body["response_format"]["json_schema"]["schema"]
            }
        };
        assert_eq!(
            schema["properties"]["pages"]["items"]["additionalProperties"],
            false
        );
    }
    assert_eq!(ids.len(), 7);
    for name in ["", "https://example.invalid/v1", "unknown-model"] {
        assert!(preset(name).is_err());
    }
}

#[test]
fn vendors_share_the_same_confidence_gate_and_stop_on_nonfinal_or_refused_results() {
    for model in MODELS {
        let images = [image()];
        for (label, expected) in [
            ("exclusive", Category::Exclusive),
            ("extra", Category::Extra),
            ("review", Category::Review),
        ] {
            let finding = provider::parse(model, &result(model.provider, label, 85), &images);
            assert_eq!(finding.category, expected);
            assert_eq!(finding.tokens, Some(301));
            assert_eq!(finding.model.as_deref(), Some(model.id));
            assert_eq!(finding.pages[0].reason, "페이지 근거");
            assert_eq!(
                provider::parse(model, &result(model.provider, label, 84), &images).category,
                Category::Review
            );
        }
        let mut bad = result(model.provider, "extra", 95);
        match model.provider {
            Provider::Google => bad["status"] = json!("incomplete"),
            Provider::Anthropic => bad["stop_reason"] = json!("refusal"),
            Provider::OpenAI => bad["choices"][0]["finish_reason"] = json!("content_filter"),
        }
        for response in [bad, json!({}), result(model.provider, "same", 99)] {
            let rejected = provider::parse(model, &response, &images);
            assert_eq!(rejected.category, Category::Review);
            assert!(rejected.pages.is_empty());
        }
    }
}

#[test]
fn selection_is_bound_to_preview_and_cached_across_providers_without_rebilling() {
    let (_temp, service) = fixture();
    let choose = |id: &str| {
        service.preview(
            Options {
                model: id.into(),
                ..options()
            },
            None,
            1,
            false,
        )
    };
    assert!(choose("no-such-model").is_err());
    let first = choose(LEGACY_MODEL).unwrap();
    let google = choose("gemini-3.5-flash-lite").unwrap();
    let ids = vec!["candidate-1".into()];
    assert!(service.begin(&first.token, LEGACY_MODEL, &ids).is_err());
    assert!(service
        .begin(&google.token, "claude-haiku-5-5", &ids)
        .is_err());
    let (plan, cancel) = service
        .begin(&google.token, "gemini-3.5-flash-lite", &ids)
        .unwrap();
    assert_eq!(json!(&google)["waitingImages"], 1);
    service
        .run(
            plan,
            &cancel,
            || false,
            |body| {
                assert_eq!(body["model"], "gemini-3.5-flash-lite");
                assert_eq!(body["input"].as_array().unwrap().len(), 3);
                Ok(result(Provider::Google, "extra", 98))
            },
        )
        .unwrap();
    service.finish(Ok(()));
    let next = choose("claude-opus-5-5").unwrap();
    assert_eq!(next.requests, 0);
    assert_eq!(next.counts[&Category::Extra], 1);
    let next = json!(next);
    assert_eq!(next["rows"][0]["model"], "gemini-3.5-flash-lite");
    assert_eq!(next["waitingImages"], 0);
    assert_eq!(next["progress"]["tokens"], 301);
}

#[cfg(windows)]
#[test]
fn credentials_are_vendor_scoped_and_the_legacy_key_and_findings_remain_readable() {
    let (_temp, service) = fixture();
    let pair = service.pairs(Scope::Manual, None).unwrap().remove(0);
    fs::create_dir_all(&service.root).unwrap();
    let db = rusqlite::Connection::open(service.root.join("results.sqlite3")).unwrap();
    let key = "legacy-openai-secret";
    let protected = crate::user_secret::crypt(key.as_bytes(), true).unwrap();
    db.execute_batch("CREATE TABLE credential(id INTEGER PRIMARY KEY CHECK(id=1), ciphertext BLOB NOT NULL) STRICT;
        CREATE TABLE results(evidence TEXT PRIMARY KEY, finding TEXT NOT NULL) STRICT;").unwrap();
    db.execute("INSERT INTO credential VALUES(1,?1)", [protected])
        .unwrap();
    let legacy =
        json!({"category":"review","reason":"기존 판정","ai":true,"tokens":120,"pages":[]});
    db.execute(
        "INSERT INTO results VALUES(?1,?2)",
        params![pair.key(), legacy.to_string()],
    )
    .unwrap();
    drop(db);
    let cache = Cache::open(&service.root).unwrap();
    assert!(cache.load_key(Provider::Google).is_err());
    assert!(cache.load_key(Provider::Anthropic).is_err());
    cache
        .set_key(Provider::Google, Some("google-secret-1234".into()))
        .unwrap();
    cache
        .set_key(Provider::Anthropic, Some("claude-secret-1234".into()))
        .unwrap();
    assert_eq!(
        cache.load_key(Provider::Google).unwrap(),
        "google-secret-1234"
    );
    let preview = json!(service
        .preview(
            Options {
                model: "gemini-4-carbon".into(),
                ..options()
            },
            None,
            1,
            false
        )
        .unwrap());
    assert_eq!(preview["keySaved"], true);
    assert_eq!(preview["rows"][0]["model"], LEGACY_MODEL);
    assert_eq!(preview["requests"], 0);
    assert!(!preview.to_string().contains("secret"));
    cache.set_key(Provider::Google, None).unwrap();
    assert!(cache.load_key(Provider::Google).is_err());
    assert_eq!(cache.load_key(Provider::OpenAI).unwrap(), key);
    assert_eq!(
        cache.load_key(Provider::Anthropic).unwrap(),
        "claude-secret-1234"
    );
}
