mod editions;
mod groups;
mod priority;
mod providers;
mod throughput;
use super::models::{Provider, DEFAULT_MODEL, LEGACY_MODEL, MODELS};
use super::*;
use crate::{
    application::{
        overlap_artifact_fingerprint, ArtifactRepository, DownloadQueueAddOutcome,
        DownloadRepository,
    },
    domain::{DownloadEntryId, GalleryId},
    infrastructure::FilesystemArtifactStore,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use evidence::Image;
use image::{codecs::webp::WebPEncoder, ExtendedColorType, ImageEncoder};
use rusqlite::params;
use sha2::{Digest, Sha256};
use std::fs;

pub(super) fn pair() -> Pair {
    Pair {
        color_incoming: None,
        review: "review-1".into(),
        candidate: "candidate-1".into(),
        revision: 1,
        profile: 1,
        policy: 2,
        a: 101,
        b: 202,
        a_print: "a".repeat(64),
        b_print: "b".repeat(64),
        a_unique: 1,
        b_unique: 1,
        matches: 3,
        exact: 3,
        samples: Vec::new(),
    }
}

fn reply(pages: Value) -> Value {
    json!({"choices":[{"finish_reason":"stop","message":{"content":json!({"pages":pages}).to_string()}}],"usage":{"total_tokens":301}})
}

#[test]
fn only_complete_reciprocal_high_confidence_comparisons_are_equivalent() {
    let images = [
        Image {
            side: 'A',
            number: 2,
            jpeg: vec![1],
        },
        Image {
            side: 'B',
            number: 3,
            jpeg: vec![2],
        },
    ];
    let mut pages = json!([{"id":1,"label":"same","confidence":98,"peer":2,"reason":"같은 본문"},
        {"id":2,"label":"same","confidence":92,"peer":1,"reason":"같은 장면"}]);
    let parsed = provider::parse(
        preset(DEFAULT_MODEL).unwrap(),
        &reply(pages.clone()),
        &images,
    );
    assert_eq!(parsed.category, Category::Same);
    assert_eq!(parsed.pages[0].peer, Some(3));
    for (field, bad) in [
        ("id", json!(1)),
        ("peer", json!(0)),
        ("reason", json!("")),
        ("confidence", json!(84)),
        ("label", json!("waiting")),
    ] {
        let mut edited = pages.clone();
        edited[1][field] = bad;
        assert_eq!(
            provider::parse(preset(DEFAULT_MODEL).unwrap(), &reply(edited), &images).category,
            Category::Review
        );
    }
    pages[1] = json!({"id":2,"label":"extra","confidence":97,"peer":0,"reason":"번역자 후기"});
    pages[0] = json!({"id":1,"label":"exclusive","confidence":91,"peer":0,"reason":"추가 삽화"});
    assert_eq!(
        provider::parse(
            preset(DEFAULT_MODEL).unwrap(),
            &reply(pages.clone()),
            &images
        )
        .category,
        Category::Exclusive
    );
    assert_eq!(
        provider::parse(preset(DEFAULT_MODEL).unwrap(), &reply(pages), &images[..1]).category,
        Category::Review
    );
    for bad in [
        json!({}),
        json!({"choices":[{"message":{"refusal":"no"}}]}),
        reply(json!([])),
    ] {
        assert_eq!(
            provider::parse(preset(DEFAULT_MODEL).unwrap(), &bad, &images).category,
            Category::Review
        );
    }
}

fn fixture() -> (tempfile::TempDir, OverlapAi) {
    fixture_sizes(3, 4)
}
fn fixture_sizes(left: usize, right: usize) -> (tempfile::TempDir, OverlapAi) {
    fixture_editions(left, right, false)
}
fn fixture_editions(left: usize, right: usize, with_third: bool) -> (tempfile::TempDir, OverlapAi) {
    let temp = tempfile::tempdir().unwrap();
    // Exercise the desktop read-only WAL snapshot, including pre-send checks.
    let repo = Arc::new(SqliteRepository::open(temp.path().join("review.sqlite3")).unwrap());
    let seed = |id: i64, n: usize| {
        let DownloadQueueAddOutcome::Added(queued) = repo
            .download_queue_add(&format!("ai-seed-{id}"), &[GalleryId::new(id).unwrap()])
            .unwrap()
        else {
            panic!()
        };
        let entry = queued.entries[0].entry_id.to_string();
        let dir = format!("album-{id}");
        fs::create_dir_all(temp.path().join(&dir)).unwrap();
        let db = repo.connection().unwrap();
        db.execute("INSERT INTO galleries(gallery_id,revision,title,source_page_count) VALUES(?1,0,'PRIVATE_NAME',?2)",params![id,n]).unwrap();
        db.execute(
            "UPDATE download_entries SET state='completed' WHERE entry_id=?1",
            [&entry],
        )
        .unwrap();
        db.execute(
            "UPDATE download_jobs SET state='completed' WHERE entry_id=?1",
            [&entry],
        )
        .unwrap();
        db.execute("INSERT INTO download_artifacts(entry_id,gallery_id,revision,relative_directory,expected_page_count,state,manifest_relative_path,manifest_schema_version,writer_version,hash_profile_version,completed_at,root_snapshot)
            VALUES(?1,?2,0,?3,?4,'complete',?5,1,'fixture',1,'now',?6)",
            params![entry,id,dir,n,format!("{dir}/manifest.json"),temp.path().to_string_lossy()]).unwrap();
        for number in 1..=n {
            let mut bytes = Vec::new();
            let rgb = match (with_third, id) {
                (true, 101) => [number as u8; 3],
                (true, 303) => [number as u8, 90, 60],
                _ => [number as u8, 10, 60],
            };
            WebPEncoder::new_lossless(&mut bytes)
                .write_image(&rgb.repeat(600 * 7), 600, 7, ExtendedColorType::Rgb8)
                .unwrap();
            let path = format!("{dir}/{number:04}.webp");
            db.execute("INSERT INTO download_pages(entry_id,gallery_id,source_page_number,relative_path,state,byte_length,sha256,storage_format,source_revision,verified_at)
                VALUES(?1,?2,?3,?4,'present',?5,?6,'webp','rev','now')",
                params![entry,id,number,path,bytes.len(),format!("{:x}",Sha256::digest(&bytes))]).unwrap();
            fs::write(temp.path().join(path), bytes).unwrap();
        }
        drop(db);
        let bundle = repo
            .artifact_bundle_get(&DownloadEntryId::new(entry.clone()).unwrap())
            .unwrap()
            .unwrap();
        (entry, overlap_artifact_fingerprint(&bundle, 1).unwrap())
    };
    let (a, af) = seed(101, left);
    let (b, bf) = seed(202, right);
    let third = with_third.then(|| seed(303, left));
    {
        let db = repo.connection().unwrap();
        db.execute("INSERT INTO download_overlap_reviews(review_id,entry_id,incoming_gallery_id,revision,state,profile_version,policy_version,incoming_fingerprint,created_at,updated_at)
            VALUES('review-1',?1,202,1,'pending',1,2,?2,'now','now')",params![b,bf]).unwrap();
        db.execute("UPDATE download_entries SET state='review_required', review_kind='gallery_duplicate',review_id='review-1' WHERE entry_id=?1",[&b]).unwrap();
        db.execute("INSERT INTO download_overlap_candidates(candidate_id,review_id,existing_entry_id,existing_gallery_id,existing_fingerprint,relation,confidence,matched_pages,exact_pages,visual_pages,existing_coverage,incoming_coverage,existing_unique_pages,incoming_unique_pages,longest_aligned_run,rank)
            VALUES('candidate-1','review-1',?1,101,?2,'translation_edition',1,3,3,0,1,0.75,0,1,3,1)",params![a,af]).unwrap();
        for x in 1..=3 {
            db.execute("INSERT INTO download_overlap_page_pairs VALUES('candidate-1',?1,?1,?1,1,0,0,0,1,1,0)",[x]).unwrap();
        }
    }
    if let Some((_, fingerprint)) = third {
        repo.connection()
            .unwrap()
            .execute_batch("CREATE TEMP TABLE test_third(fingerprint TEXT);")
            .unwrap();
        repo.connection()
            .unwrap()
            .execute("INSERT INTO test_third VALUES(?1)", [fingerprint])
            .unwrap();
    }
    let service = OverlapAi::new(
        repo,
        Arc::new(FilesystemArtifactStore::new()),
        temp.path().join("overlap-ai"),
    );
    (temp, service)
}

fn options() -> Options {
    Options {
        model: DEFAULT_MODEL.into(),
        scope: Scope::Manual,
        images: 20,
    }
}
fn start(service: &OverlapAi) -> (Plan, CancellationToken) {
    let preview = service.preview(options(), None, 1, false).unwrap();
    let ids = vec!["candidate-1".into()];
    let start = service.begin(&preview.token, DEFAULT_MODEL, &ids).unwrap();
    assert!(service.begin(&preview.token, DEFAULT_MODEL, &ids).is_err());
    start
}
fn extra() -> Value {
    reply(json!([{"id":1,"label":"extra","confidence":93,"peer":0,"reason":"번역 후기"}]))
}

fn enable_automatic(service: &OverlapAi) {
    use crate::application::StateRepository;
    let mut settings = service.repository.settings_get().unwrap();
    let revision = settings.revision;
    settings.download_check_mode = crate::domain::DownloadCheckMode::LocalAi;
    settings.revision += 1;
    assert!(service.repository.settings_compare_and_set(&settings, revision).unwrap());
}

fn enqueue_automatic(service: &OverlapAi) {
    enqueue_review(&service.repository.connection().unwrap(), "review-1").unwrap();
}

#[test]
fn overlap_download_ai_requires_fresh_native_ids_saved_mode_budget_and_key() {
    let (_temp, service) = fixture();
    enable_automatic(&service);
    // The existing manual review does not acquire consent just by changing settings.
    assert!(matches!(service.begin_downloads(Some(options()), None), Ok(automatic::Start::Idle)));
    enqueue_automatic(&service);
    assert!(matches!(service.begin_downloads(Some(options()), None), Err(msg) if msg.contains("API 키")));
    assert_eq!(service.queued_downloads().unwrap().len(), 1);
    service.begin_downloads(None, None).unwrap();
    assert!(service.queued_downloads().unwrap().is_empty());
    assert_eq!(service.preview(options(), None, 1, false).unwrap().requests, 1);
}

#[cfg(windows)]
fn auto_fixture(tokens: u64) -> (tempfile::TempDir, OverlapAi) {
    let (temp, service) = fixture();
    enable_automatic(&service);
    enqueue_automatic(&service);
    let cache = Cache::open(&service.root).unwrap();
    cache.set_key(Provider::OpenAI, Some("test-credential-no-provider".into())).unwrap();
    cache.track_usage(preset(DEFAULT_MODEL).unwrap(), false, 1,
        &json!({"usage": {"prompt_tokens": tokens, "completion_tokens": 1}}));
    (temp, service)
}

#[cfg(windows)]
fn reopen_automatic(dir: &tempfile::TempDir) -> OverlapAi {
    let repo = Arc::new(SqliteRepository::open(dir.path().join("review.sqlite3")).unwrap());
    OverlapAi::new(repo, Arc::new(FilesystemArtifactStore::new()), dir.path().join("overlap-ai"))
}

#[cfg(windows)]
#[test]
fn automatic_overlap_reopens_at_one_dollar_and_never_rebills_saved_findings() {
    let (temp, service) = auto_fixture(999_995); // $1 exactly including the one output token.
    drop(service);
    let service = reopen_automatic(&temp);
    let automatic::Start::Run(plan, _) = service.begin_downloads(Some(options()), None).unwrap() else { panic!() };
    assert_eq!(plan.pairs.len(), 1);
    let expected = plan.pairs[0].key();
    assert!(service.queued_downloads().unwrap()["review-1"].as_ref().unwrap().contains(&expected));
    // Provider failed before a durable result. Do not retry on our own completion event.
    service.settle_downloads(&["review-1".to_owned()], false).unwrap();
    service.finish(Err("test"));
    assert!(matches!(service.begin_downloads(Some(options()), None), Ok(automatic::Start::Idle)));
    drop(service);
    let service = reopen_automatic(&temp);
    let automatic::Start::Run(plan, cancel) = service.begin_downloads(Some(options()), None).unwrap() else { panic!() };
    let mut calls = 0;
    service.run(plan, &cancel, || false, |_| { calls += 1; Ok(extra()) }).unwrap();
    assert_eq!(calls, 1);
    // Simulate quit between saving the paid result and clearing the queue.
    drop(service);
    let service = reopen_automatic(&temp);
    assert!(matches!(service.begin_downloads(Some(options()), None), Ok(automatic::Start::Idle)));
    assert!(service.queued_downloads().unwrap().is_empty());
}

#[cfg(windows)]
#[test]
fn automatic_overlap_stop_only_revokes_the_current_work() {
    let (temp, service) = auto_fixture(1000);
    // A different comparison is already running when this download finishes.
    let (_, cancel) = start(&service);
    {
        let mut state = service.lock().unwrap();
        state.active_reviews = ["other-review".to_owned()].into_iter().collect();
        service.stop_active(&mut state).unwrap();
    }
    assert!(cancel.is_cancelled());
    assert!(service.queued_downloads().unwrap().contains_key("review-1"));
    service.finish(Ok(()));
    let automatic::Start::Run(_, cancel) = service.begin_downloads(Some(options()), None).unwrap() else { panic!() };
    service.stop_active(&mut service.lock().unwrap()).unwrap();
    assert!(cancel.is_cancelled());
    drop(service);
    assert!(reopen_automatic(&temp).queued_downloads().unwrap().is_empty());
}

#[cfg(windows)]
#[test]
fn automatic_overlap_over_one_dollar_requires_current_consent_and_decline_survives_restart() {
    use automatic::{Decision, Start};
    let (temp, service) = auto_fixture(999_996);
    let Start::Ask { token, usd } = service.begin_downloads(Some(options()), None).unwrap() else { panic!() };
    assert!(usd > 1.0);
    assert!(!service.lock().unwrap().progress.running);
    assert!(service.begin_downloads(Some(options()), Some(Decision { token: "wrong".into(), approve: true })).is_err());
    let changed = Options { images: 19, ..options() };
    let Start::Ask { token: next, .. } = service.begin_downloads(Some(changed.clone()),
        Some(Decision { token: token.clone(), approve: true })).unwrap() else { panic!() };
    assert_ne!(next, token);
    let Start::Run(_, _) = service.begin_downloads(Some(changed),
        Some(Decision { token: next.clone(), approve: true })).unwrap() else { panic!() };
    drop(service);
    let service = reopen_automatic(&temp);
    let Start::Ask { token, .. } = service.begin_downloads(Some(options()), None).unwrap() else { panic!() };
    assert_ne!(token, next);
    assert!(matches!(service.begin_downloads(Some(options()), Some(Decision { token, approve: false })), Ok(Start::Idle)));
    drop(service);
    let service = reopen_automatic(&temp);
    assert!(matches!(service.begin_downloads(Some(options()), None), Ok(Start::Idle)));
    assert_eq!(service.preview(options(), None, 1, false).unwrap().requests, 1);
}

#[test]
fn preview_and_run_send_only_verified_differences_cache_and_never_apply_a_decision() {
    let (temp, service) = fixture();
    // Common page bytes are never opened during AI work.
    fs::write(
        temp.path().join("album-101/0001.webp"),
        b"do not decode this matched page",
    )
    .unwrap();
    let p = service.preview(options(), None, 1, false).unwrap();
    assert_eq!((p.requests, p.images), (1, 1));
    assert_eq!(p.counts[&Category::Waiting], 1);
    assert!(service
        .begin(&p.token, DEFAULT_MODEL, &["not-in-plan".into()])
        .is_err());
    let (plan, cancel) = start(&service);
    service
        .run(
            plan,
            &cancel,
            || false,
            |body| {
                assert_eq!(body["store"], false);
                assert!(!body.to_string().contains("PRIVATE_NAME"));
                assert!(!body.to_string().contains("album-"));
                let content = body["messages"][1]["content"].as_array().unwrap();
                assert_eq!(content.len(), 3);
                assert_eq!(content[1]["text"], "id 1 / B 4쪽");
                let data = content[2]["image_url"]["url"]
                    .as_str()
                    .unwrap()
                    .strip_prefix("data:image/jpeg;base64,")
                    .unwrap();
                assert_eq!(
                    image::load_from_memory(&STANDARD.decode(data).unwrap())
                        .unwrap()
                        .width(),
                    600
                );
                Ok(extra())
            },
        )
        .unwrap();
    service.finish(Ok(()));
    let p = service
        .preview(options(), Some(Category::Extra), 1, false)
        .unwrap();
    assert_eq!(p.requests, 0);
    assert_eq!(p.counts[&Category::Extra], 1);
    assert_eq!(
        (p.progress.calls, p.progress.images, p.progress.tokens),
        (1, 1, 301)
    );
    assert_eq!(service.pairs(Scope::Manual, None).unwrap().len(), 1);
    let db = service.repository.connection().unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM download_overlap_decisions", [], |r| r
            .get::<_, u32>(0))
            .unwrap(),
        0
    );
}

#[test]
fn cancellation_broken_pairing_and_tampered_files_never_send() {
    let (temp, service) = fixture();
    let (plan, cancel) = start(&service);
    cancel.cancel();
    service
        .run(plan, &cancel, || false, |_| panic!("cancelled"))
        .unwrap();
    service.finish(Ok(()));
    fs::write(temp.path().join("album-202/0004.webp"), b"changed").unwrap();
    let (plan, cancel) = start(&service);
    service
        .run(plan, &cancel, || false, |_| panic!("tampered"))
        .unwrap();
    service.finish(Ok(()));
    assert_eq!(
        service.preview(options(), None, 1, false).unwrap().counts[&Category::Unavailable],
        1
    );
    assert_eq!(
        service.preview(options(), None, 1, true).unwrap().requests,
        1
    );
    service
        .repository
        .connection()
        .unwrap()
        .execute_batch(
            "UPDATE download_overlap_reviews SET revision=2;
        DELETE FROM download_overlap_page_pairs WHERE pair_index=1;",
        )
        .unwrap();
    let (plan, cancel) = start(&service);
    service
        .run(plan, &cancel, || false, |_| panic!("truncated"))
        .unwrap();
    assert_eq!(service.lock().unwrap().progress.skipped, 1);
}

#[test]
fn response_cannot_apply_to_changed_review_and_history_is_ineligible() {
    let (_temp, service) = fixture();
    let (plan, cancel) = start(&service);
    service.run(plan,&cancel,||false,|_|{
        service.repository.connection().unwrap().execute_batch("UPDATE download_overlap_reviews SET revision=2,state='cancelled';
          INSERT INTO download_overlap_decisions(decision_id,review_id,review_revision,candidate_id,action,created_at,actor)
          VALUES('d','review-1',1,'candidate-1','remove_incoming','now','automation');").unwrap();
        Ok(extra())
    }).unwrap();
    service.finish(Ok(()));
    assert_eq!(
        service.preview(options(), None, 1, false).unwrap().requests,
        0
    );
    assert_eq!(service.lock().unwrap().progress.skipped, 1);
    assert!(serde_json::from_value::<Options>(serde_json::json!({
        "scope": "automated", "model": DEFAULT_MODEL,
        "difference": 4, "requests": 10, "images": 20
    }))
    .is_err());
    assert!(service.pairs(Scope::Manual, None).unwrap().is_empty());
}

#[test]
fn locally_resolvable_pairs_never_reach_the_provider_even_after_preview() {
    let (_temp, service) = fixture();
    let (plan, cancel) = start(&service);
    service
        .repository
        .connection()
        .unwrap()
        .execute_batch(
            "UPDATE download_overlap_candidates SET relation='incoming_contains_existing';",
        )
        .unwrap();
    service
        .run(plan, &cancel, || false, |_| panic!("locally resolvable"))
        .unwrap();
    service.finish(Ok(()));
    let preview = service.preview(options(), None, 1, false).unwrap();
    assert_eq!(preview.progress.skipped, 1);
    assert_eq!(preview.requests, 0);
    assert_eq!(preview.images, 0);
    assert_eq!(preview.counts[&Category::Local], 1);
    let filtered = service.preview(options(), Some(Category::Local), 1, true).unwrap();
    assert_eq!(filtered.review_ids, vec!["review-1"]);
    assert_eq!(filtered.requests, 0);
    assert_eq!(json!(filtered)["rows"][0]["appDecision"], "keep_incoming");
    assert!(service.begin(&filtered.token, DEFAULT_MODEL, &["candidate-1".into()]).is_err());
    service.repository.connection().unwrap().execute_batch(
        "UPDATE download_overlap_candidates SET relation='translation_edition';
         INSERT INTO download_overlap_decisions(decision_id,review_id,review_revision,candidate_id,action,created_at,actor)
         VALUES('d','review-1',1,'candidate-1','remove_incoming','now','automation');"
    ).unwrap();
    assert!(service.pairs(Scope::Manual, None).unwrap().is_empty());
}

#[test]
fn positive_limits_are_user_selected_and_request_errors_stop_without_retry() {
    let (_temp, service) = fixture();
    let large = Options {
        images: 9_000_000_000,
        ..options()
    };
    assert_eq!(service.preview(large, None, 1, false).unwrap().requests, 1);
    let zero = Options { images: 0, ..options() };
    assert!(service.preview(zero, None, 1, false).is_err());
    let (mut plan, cancel) = start(&service);
    plan.pairs.push(plan.pairs[0].clone());
    let mut attempts = 0;
    assert_eq!(
        service.run(
            plan,
            &cancel,
            || false,
            |_| {
                attempts += 1;
                Err("quota")
            }
        ),
        Err("quota")
    );
    assert_eq!(attempts, 1);
}

#[test]
fn both_sides_use_only_unpaired_pages_and_suppress_reordered_copies() {
    let (_temp, service) = fixture();
    {
        let db = service.repository.connection().unwrap();
        db.execute_batch("DELETE FROM download_overlap_page_pairs WHERE pair_index=2;
          UPDATE download_overlap_candidates SET matched_pages=2, exact_pages=2,existing_unique_pages=1,incoming_unique_pages=2;
          INSERT INTO duplicate_page_hashes SELECT entry_id,gallery_id,source_page_number,1,sha256,
          printf('%016d',0),printf('%0256d',0),printf('%016d',0),0,0,0,0,600,7,1,'now' FROM download_pages;").unwrap();
    }
    let p = service
        .preview(
            Options {
                images: 2,
                ..options()
            },
            None,
            1,
            false,
        )
        .unwrap();
    assert_eq!(p.requests, 0);
    assert_eq!(p.counts[&Category::Waiting], 1);
    assert_eq!(json!(p)["batch"][0]["images"], 3);
    let full = service.preview(options(), None, 1, false).unwrap();
    assert_eq!((full.requests, full.images), (1, 3));
    let pair = service.pairs(Scope::Manual, None).unwrap().remove(0);
    let pages = || {
        let evidence = service.prepare(&pair, &CancellationToken::new()).unwrap();
        service
            .load_batch(&evidence, 0, &CancellationToken::new())
            .unwrap()
            .images
            .into_iter()
            .map(|i| (i.side, i.number))
            .collect::<Vec<_>>()
    };
    assert_eq!(pages(), vec![('B', 4)]);
    service.repository.connection().unwrap().execute_batch(
        "UPDATE download_overlap_page_pairs SET incoming_source_page=2,exact_sha256=0 WHERE pair_index=3;"
    ).unwrap();
    assert_eq!(pages(), vec![('A', 2), ('B', 3), ('B', 4)]);
}

#[test]
fn duplicate_work_is_skipped_and_changed_fingerprints_invalidate_cached_results() {
    let (_temp, service) = fixture();
    let cache = Cache::open(&service.root).unwrap();
    let (mut plan, cancel) = start(&service);
    plan.pairs.push(plan.pairs[0].clone());
    let mut calls = 0;
    service
        .run(
            plan,
            &cancel,
            || false,
            |_| {
                calls += 1;
                Ok(extra())
            },
        )
        .unwrap();
    service.finish(Ok(()));
    assert_eq!(calls, 1);
    assert_eq!(
        service
            .preview(options(), Some(Category::Extra), 1, false)
            .unwrap()
            .review_ids,
        vec!["review-1"]
    );
    let pair = service.pairs(Scope::Manual, None).unwrap().remove(0);
    assert!(cache.finished(&pair).unwrap());
    let mut changed = pair.clone();
    changed.a_print = "c".repeat(64);
    assert!(!cache.finished(&changed).unwrap());
}

#[cfg(windows)]
#[test]
fn automatic_overlap_is_one_shot_and_cancellable_without_affecting_manual_runs() {
    use crate::application::StateRepository;
    let (_temp, service) = fixture();
    let mut settings = service.repository.settings_get().unwrap();
    settings.revision += 1;
    settings.download_check_mode = crate::domain::DownloadCheckMode::LocalAi;
    assert!(service.repository.settings_compare_and_set(&settings, settings.revision - 1).unwrap());
    Cache::open(&service.root).unwrap().set_key(Provider::OpenAI, Some("test-credential-no-provider".into())).unwrap();
    enqueue_automatic(&service);
    let automatic::Start::Run(plan, cancel) = service.begin_downloads(Some(options()), None).unwrap() else { panic!() };
    assert_eq!(plan.pairs.len(), 1);
    assert_eq!(plan.pairs[0].review, "review-1");
    service.begin_downloads(None, None).unwrap();
    assert!(cancel.is_cancelled());
    service.finish(Ok(()));
    assert!(matches!(service.begin_downloads(Some(options()), None), Ok(automatic::Start::Idle)));
    let (_, manual) = start(&service);
    service.begin_downloads(None, None).unwrap();
    assert!(!manual.is_cancelled());
}

#[cfg(windows)]
#[test]
fn credential_is_encrypted_and_never_returned_by_preview() {
    let (_temp, service) = fixture();
    let cache = Cache::open(&service.root).unwrap();
    let key = "test-credential-no-provider";
    cache.set_key(Provider::OpenAI, Some(key.into())).unwrap();
    assert_eq!(cache.load_key(Provider::OpenAI).unwrap(), key);
    let preview = service.preview(options(), None, 1, false).unwrap();
    let settings = service.settings_snapshot().unwrap();
    assert!(!settings.to_string().contains(key));
    assert!(settings.get("token").is_none() && settings.get("rows").is_none());
    assert_eq!(settings["running"], false);
    assert!(settings["keys"].as_array().unwrap().contains(&json!(DEFAULT_MODEL)));
    assert!(service.begin(&preview.token, DEFAULT_MODEL, &["candidate-1".into()]).is_ok());
    assert_eq!(service.settings_snapshot().unwrap()["running"], true);
    service.finish(Ok(()));
    let db = fs::read(service.root.join("results.sqlite3")).unwrap();
    assert!(!db.windows(key.len()).any(|s| s == key.as_bytes()));
    assert!(!json!(service.preview(options(), None, 1, false).unwrap())
        .to_string()
        .contains(key));
    cache.set_key(Provider::OpenAI, None).unwrap();
    assert!(cache.load_key(Provider::OpenAI).is_err());
}

#[test]
fn same_scene_edits_require_reciprocal_high_confidence_peers() {
    let images = [
        Image {
            side: 'A',
            number: 12,
            jpeg: vec![1],
        },
        Image {
            side: 'B',
            number: 12,
            jpeg: vec![2],
        },
    ];
    let pages = json!([
        {"id":1,"label":"variant","peer":2,"confidence":99,"reason":"같은 장면의 표현 차이"},
        {"id":2,"label":"variant","peer":1,"confidence":99,"reason":"같은 장면의 표현 차이"}
    ]);
    let parse = |pages| provider::parse(preset(DEFAULT_MODEL).unwrap(), &reply(pages), &images);
    let finding = parse(pages.clone());
    assert_eq!(finding.category, Category::Variant);
    assert!(finding.pages.iter().all(|p| p.peer == Some(12)));
    for (field, value) in [
        ("peer", json!(0)),
        ("label", json!("same")),
        ("confidence", json!(84)),
    ] {
        let mut invalid = pages.clone();
        invalid[1][field] = value;
        assert_eq!(parse(invalid).category, Category::Review);
    }
    let ads = json!([
        {"id":1,"label":"extra","peer":0,"confidence":99,"reason":"방송 광고"},
        {"id":2,"label":"extra","peer":0,"confidence":92,"reason":"그림이 들어간 홍보물"}
    ]);
    assert_eq!(parse(ads).category, Category::Extra);
}

#[test]
fn personal_labels_only_overlay_current_evidence_and_can_be_cleared() {
    let (_temp, service) = fixture();
    let pair = service.pairs(Scope::Manual, None).unwrap().remove(0);
    let mut finding = Finding::local(Category::Exclusive, "원본");
    finding.ai = true;
    finding.model = Some(LEGACY_MODEL.into());
    let cache = Cache::open(&service.root).unwrap();
    cache.save(&pair, &finding).unwrap();
    let label = |category| service.classify(&pair.candidate, &pair.key(), category);
    assert!(label(Some(Category::Variant)).is_err());
    assert!(label(Some(Category::Waiting)).is_err());
    label(Some(Category::Extra)).unwrap();
    let preview = json!(service
        .preview(options(), Some(Category::Extra), 1, false)
        .unwrap());
    assert_eq!(preview["requests"], 0);
    assert_eq!(preview["rows"][0]["originalCategory"], "exclusive");
    assert_eq!(preview["rows"][0]["category"], "extra");
    label(None).unwrap();
    let restored = json!(service
        .preview(options(), Some(Category::Exclusive), 1, false)
        .unwrap());
    assert_eq!(restored["rows"][0]["category"], "exclusive");
    assert!(restored["rows"][0]["originalCategory"].is_null());
    service
        .repository
        .connection()
        .unwrap()
        .execute_batch("UPDATE download_overlap_reviews SET revision=2;")
        .unwrap();
    assert!(label(Some(Category::Extra)).is_err());
}

#[test]
fn verified_same_language_translation_bypasses_ai_before_and_after_preview() {
    let (_temp, service) = fixture();
    let (plan, cancel) = start(&service);
    service
        .repository
        .connection()
        .unwrap()
        .execute_batch(
            "UPDATE galleries SET language='korean',primary_artist='artist';
         UPDATE settings SET download_overlap_auto_mode='strict_quarantine';",
        )
        .unwrap();
    assert!(service.pairs(Scope::Manual, None).unwrap().is_empty());
    service
        .run(
            plan,
            &cancel,
            || false,
            |_| panic!("complete translation sent"),
        )
        .unwrap();
    service.finish(Ok(()));
    assert_eq!(
        service.preview(options(), None, 1, false).unwrap().requests,
        0
    );
    service
        .repository
        .connection()
        .unwrap()
        .execute_batch("UPDATE galleries SET language='japanese' WHERE gallery_id=101;")
        .unwrap();
    assert_eq!(
        service.preview(options(), None, 1, false).unwrap().requests,
        1
    );
}
