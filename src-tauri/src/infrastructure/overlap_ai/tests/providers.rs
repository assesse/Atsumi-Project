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

#[test]
fn diagnostics_pair_the_request_with_only_public_answer_text_for_every_provider() {
    for model in MODELS {
        let dir = tempfile::tempdir().unwrap();
        let data = [image()];
        let p = pair();
        let body = provider::body(model, &p, &data);
        let (log, response) =
            audit::Exchange::send(dir.path(), model, &p, &data, body, &mut |_, log| {
                log.status(200);
                Ok(result(model.provider, "extra", 96))
            })
            .unwrap();
        let (finding, issue) = provider::parse_checked(model, &response, &data);
        log.finish(&response, issue, json!(finding.category));
        let raw = fs::read_to_string(dir.path().join("logs/exchanges.jsonl")).unwrap();
        for private in [
            "AQID",
            "data:image",
            "ignored",
            "base64",
            "review-1",
            "candidate-1",
        ] {
            assert!(!raw.contains(private), "{private}");
        }
        let rows: Vec<Value> = raw
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["call"], rows[1]["call"]);
        assert_eq!(rows[0]["task"], "difference");
        assert_eq!(rows[0]["detail"]["pages"][0]["page"], 4);
        assert_eq!(rows[0]["detail"]["pages"][0]["label"], "id 1 / B 4쪽");
        assert!(rows[0]["detail"]["system"].is_string());
        assert_eq!(rows[1]["detail"]["tokens"], 301);
        assert_eq!(rows[1]["detail"]["accepted"], true);
        assert!(rows[1]["detail"]["answer"]
            .as_str()
            .unwrap()
            .contains("페이지 근거"));
    }
}

#[test]
fn incomplete_answers_and_failed_calls_keep_diagnostics_but_not_headers_or_error_messages() {
    let (temp, service) = fixture();
    let (plan, cancel) = start(&service);
    let bad = reply(json!([{"id":1,"label":"same","confidence":95,"peer":3,"reason":"틀린 쌍"}]));
    let stop = service
        .run(plan, &cancel, || false, |_| Ok(bad.clone()))
        .unwrap_err();
    assert!(stop.contains("추가 전송을 멈췄습니다"));
    let path = service.root.join("logs/exchanges.jsonl");
    let model = preset(DEFAULT_MODEL).unwrap();
    let data = [image()];
    let body = provider::body(model, &pair(), &data);
    let failed = audit::Exchange::send(
        &service.root,
        model,
        &pair(),
        &data,
        body,
        &mut |_, log| {
            log.status(429);
            log.http_error(&json!({"error":{"code":"quota_exceeded","type":"SENSITIVE","message":"Bearer SENSITIVE"}}),"SENSITIVE");
            Err("한도".into())
        },
    );
    assert!(failed.is_err());
    let raw = fs::read_to_string(path).unwrap();
    assert!(
        !raw.contains("SENSITIVE")
            && !raw.contains("PRIVATE_NAME")
            && !raw.contains(temp.path().to_string_lossy().as_ref())
    );
    let rows: Vec<Value> = raw
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(rows.len(), 4);
    let d = &rows[1]["detail"];
    assert!(d["answer"].as_str().unwrap().contains("틀린 쌍"));
    assert_eq!(d["validation"]["stage"], "peer_range");
    assert_eq!(d["validation"]["page"], 4);
    assert_eq!(d["accepted"], false);
    assert_ne!(rows[0]["call"], rows[2]["call"]);
    assert_eq!(rows[3]["call"], rows[2]["call"]);
    assert_eq!(rows[3]["detail"]["http"]["status"], 429);
    assert_eq!(rows[3]["detail"]["http"]["code"], "quota_exceeded");
}

#[test]
fn refusal_or_invalid_text_is_still_available_for_local_analysis() {
    for (reason, msg) in [
        ("refusal", json!({"refusal":"판정 불가"})),
        ("stop", json!({"content":"{\"pages\":["})),
    ] {
        let (_temp, service) = fixture();
        let (plan, cancel) = start(&service);
        let response = json!({"choices":[{"finish_reason":reason,"message":msg}]});
        let error = service
            .run(plan, &cancel, || false, |_| Ok(response.clone()))
            .unwrap_err();
        service.finish(Err(error));
        let raw = fs::read_to_string(service.root.join("logs/exchanges.jsonl")).unwrap();
        let event: Value = serde_json::from_str(raw.lines().last().unwrap()).unwrap();
        let detail = &event["detail"];
        assert_eq!(detail["accepted"], false);
        if reason == "refusal" {
            assert_eq!(detail["refusal"], "판정 불가");
            assert_eq!(detail["validation"]["stage"], "output");
        } else {
            assert_eq!(detail["answer"], msg["content"]);
            assert_eq!(detail["validation"]["stage"], "schema");
        }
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
        let mut reading = pair();
        reading.samples = vec![(2, 2)];
        let detailed = provider::body(model, &reading, &[image(), image()]);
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
                assert_eq!(body["input"][2]["resolution"], "high");
                assert_eq!(detailed["input"][2]["resolution"], "ultra_high");
                assert_eq!(
                    body["generation_config"]["max_output_tokens"],
                    if model.id == "gemini-3.5-flash-lite" {
                        512
                    } else {
                        1280
                    }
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
                assert!(detailed["messages"][0]["content"][2]
                    .get("detail")
                    .is_none());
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
                    "high"
                );
                assert_eq!(body["max_completion_tokens"], 256);
                assert_eq!(
                    detailed["messages"][1]["content"][2]["image_url"]["detail"],
                    "original"
                );
                &body["response_format"]["json_schema"]["schema"]
            }
        };
        assert_eq!(
            schema["properties"]["pages"]["items"]["additionalProperties"],
            false
        );
    }
    assert_eq!(ids.len(), 6);
    assert_eq!(MODELS[0].id, DEFAULT_MODEL);
    assert!(preset(LEGACY_MODEL).is_err());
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
    assert!(choose(LEGACY_MODEL).is_err());
    assert!(service
        .readability_preview(Options {
            model: LEGACY_MODEL.into(),
            ..options()
        })
        .is_err());
    let first = choose(DEFAULT_MODEL).unwrap();
    let google = choose("gemini-3.5-flash-lite").unwrap();
    let ids = vec!["candidate-1".into()];
    assert!(service.begin(&first.token, DEFAULT_MODEL, &ids).is_err());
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
    let terra = json!(service.preview(options(), None, 1, false).unwrap());
    assert_eq!(terra["keySaved"], true);
    assert_eq!(terra["rows"][0]["model"], LEGACY_MODEL);
    assert_eq!(terra["requests"], 0);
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
