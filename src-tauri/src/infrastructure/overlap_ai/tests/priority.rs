use super::*;

#[test]
fn exclusive_content_closes_only_an_isolated_high_confidence_direction() {
    let (_tmp, s, p) = prepared(6);
    let cache = Cache::open(&s.root).unwrap();
    let mut f = cache.all().unwrap().remove(&p.key()).unwrap();
    f.category = Category::Exclusive;
    f.pages[2].category = Category::Exclusive;
    f.pages[2].confidence = 95;
    cache.save(&p, &f).unwrap();
    let winner = edge(&s).edition_choice.unwrap();
    assert!(winner.incoming);
    assert_eq!(winner.reason, "ai_containment");
    assert!(s.pairs(Scope::Manual, None).unwrap().is_empty());
    f.pages[0].confidence = 94;
    cache.save(&p, &f).unwrap();
    assert!(!edge(&s).trusted_match);
    f.pages[0].confidence = 95;
    f.pages[0].category = Category::Exclusive;
    cache.save(&p, &f).unwrap();
    assert!(!edge(&s).trusted_match);
    f.pages[2].category = Category::Extra;
    cache.save(&p, &f).unwrap();
    assert!(!edge(&s).edition_choice.unwrap().incoming);
    f.pages[1].category = Category::Review;
    cache.save(&p, &f).unwrap();
    assert!(!edge(&s).trusted_match);
    f.pages[1].category = Category::Extra;
    cache.save(&p, &f).unwrap();
    s.repository
        .connection()
        .unwrap()
        .execute_batch("UPDATE galleries SET title='uncensored' WHERE gallery_id=202")
        .unwrap();
    assert!(!edge(&s).trusted_match);
    s.repository.connection().unwrap().execute_batch("UPDATE galleries SET title='plain';UPDATE download_overlap_candidates SET confidence=0.84").unwrap();
    assert!(!edge(&s).trusted_match);
    s.repository.connection().unwrap().execute_batch("UPDATE download_overlap_candidates SET confidence=0.92;UPDATE download_entries SET state='cancelled' WHERE gallery_id=101").unwrap();
    assert!(!edge(&s).trusted_match);
}

#[test]
fn ordered_exact_file_set_requires_verified_digests_even_on_blank_pages() {
    let (_tmp, s) = fixture_sizes(3, 4);
    s.repository.connection().unwrap().execute_batch("UPDATE galleries SET language='korean',primary_artist='artist',title='plain';
        UPDATE download_overlap_page_pairs SET low_information=1;
        UPDATE download_pages SET sha256=(select a.sha256 from download_pages a where a.gallery_id=101 and a.source_page_number=download_pages.source_page_number) WHERE gallery_id=202 AND source_page_number<=3;").unwrap();
    let choice = edge(&s).edition_choice.unwrap();
    assert!(choice.incoming);
    assert_eq!(choice.reason, "exact_containment");
    s.repository.connection().unwrap().execute_batch("UPDATE download_pages SET sha256=printf('%064d',99) WHERE gallery_id=202 AND source_page_number=3;").unwrap();
    assert!(!edge(&s).trusted_match);
}

fn prepared(m: usize) -> (tempfile::TempDir, OverlapAi, Pair) {
    reading_fixture(m, true)
}

fn reading_fixture(m: usize, cached: bool) -> (tempfile::TempDir, OverlapAi, Pair) {
    // The two ordinary fixtures reuse the same bytes at page five, which
    // intentionally short-circuits the API. Make the uncached pages distinct.
    let (tmp, s) = fixture_editions(5, m, !cached);
    s.repository.connection().unwrap().execute_batch(&format!("
        UPDATE galleries SET language='korean', primary_artist='artist',
            published_rank=CASE gallery_id WHEN 101 THEN 20261201 ELSE 20250101 END;
        UPDATE settings SET download_overlap_auto_mode='strict_quarantine';
        UPDATE download_overlap_candidates SET matched_pages=4,exact_pages=0,visual_pages=4,existing_unique_pages=1,
           incoming_unique_pages={},longest_aligned_run=4,existing_coverage=0.8,incoming_coverage=0.8;
        UPDATE download_overlap_page_pairs SET exact_sha256=0;
        INSERT INTO download_overlap_page_pairs VALUES('candidate-1',4,4,4,0,1,1,1,0.96,0.96,0);
        INSERT INTO duplicate_page_hashes SELECT entry_id,gallery_id,source_page_number,1,sha256,
          printf('%016d',0),printf('%0256d',0),printf('%016d',0),0,0,0,0,600,7,1,'now' FROM download_pages;
        ",m-4)).unwrap();
    let p = s.pairs(Scope::Manual, None).unwrap().remove(0);
    if !cached {
        return (tmp, s, p);
    }
    let mut f = Finding::local(Category::Extra, "부가 페이지");
    f.ai = true;
    for (side, number) in [('A', 5), ('B', 5)]
        .into_iter()
        .chain((6..=m as u32).map(|n| ('B', n)))
    {
        f.pages.push(Observation {
            side,
            number,
            peer: None,
            category: Category::Extra,
            confidence: 98,
            reason: "후기".into(),
        });
    }
    Cache::open(&s.root).unwrap().save(&p, &f).unwrap();
    (tmp, s, p)
}

fn edge(s: &OverlapAi) -> crate::domain::DownloadOverlapCandidate {
    let db = s.repository.connection().unwrap();
    crate::infrastructure::sqlite_repository::read_download_overlap_review(&db, "review-1")
        .unwrap()
        .unwrap()
        .candidates
        .remove(0)
}

#[test]
fn story_coverage_ignores_only_accounted_extras_and_obeys_priority() {
    let (_tmp, s, p) = prepared(6);
    let choice = edge(&s).edition_choice.unwrap();
    assert_eq!(
        (
            choice.incoming,
            choice.reason,
            choice.matched_body_pages,
            choice.existing_extras,
            choice.incoming_extras
        ),
        (true, "page_count", 4, 1, 2)
    );
    assert_eq!(s.preview(options(), None, 1, false).unwrap().requests, 0);
    assert!(s.pairs(Scope::Manual, None).unwrap().is_empty());
    s.repository
        .connection()
        .unwrap()
        .execute_batch("UPDATE galleries SET title='DECENSORED' WHERE gallery_id=101")
        .unwrap();
    let choice = edge(&s).edition_choice.unwrap();
    assert_eq!((choice.incoming, choice.reason), (false, "uncensored"));
    let cache = Cache::open(&s.root).unwrap();
    let mut f = cache.all().unwrap().remove(&p.key()).unwrap();
    f.pages[2].confidence = 84;
    cache.save(&p, &f).unwrap();
    assert!(!edge(&s).trusted_match);
    f.pages[2].confidence = 99;
    f.pages[2].category = Category::Exclusive;
    cache.save(&p, &f).unwrap();
    assert!(!edge(&s).trusted_match);
    f.pages.pop();
    cache.save(&p, &f).unwrap();
    assert!(!edge(&s).trusted_match);
}

#[test]
fn reciprocal_variant_and_personal_correction_close_a_gap_but_review_blocks_it() {
    let (_tmp, s, p) = prepared(5);
    s.repository
        .connection()
        .unwrap()
        .execute_batch("UPDATE galleries SET title='uncensored' WHERE gallery_id=202")
        .unwrap();
    let cache = Cache::open(&s.root).unwrap();
    let mut f = cache.all().unwrap().remove(&p.key()).unwrap();
    f.category = Category::Variant;
    for x in &mut f.pages {
        x.peer = Some(5);
        x.category = Category::Variant;
    }
    cache.save(&p, &f).unwrap();
    assert!(edge(&s).edition_choice.unwrap().incoming);
    f.pages[1].peer = None;
    cache.save(&p, &f).unwrap();
    assert!(!edge(&s).trusted_match);
    f.category = Category::Review;
    for x in &mut f.pages {
        x.category = Category::Review;
        x.peer = None;
    }
    cache.save(&p, &f).unwrap();
    s.classify(&p.candidate, &p.key(), Some(Category::Review))
        .unwrap();
    assert!(!edge(&s).trusted_match);
    s.classify(&p.candidate, &p.key(), Some(Category::Variant))
        .unwrap();
    let c = edge(&s);
    assert!(c.personal_scene && c.trusted_match && c.edition_choice.unwrap().incoming);
    assert_eq!(c.ai_pairs, vec![(5, 5)]);
    assert_eq!(cache.all().unwrap()[&p.key()].category, Category::Review);
    s.repository
        .connection()
        .unwrap()
        .execute_batch("UPDATE galleries SET language='japanese' WHERE gallery_id=101")
        .unwrap();
    assert!(!edge(&s).trusted_match);
}

#[test]
fn cached_diff_runs_only_remaining_samples_and_keeps_evidence() {
    for (a1, b1, a2, b2, confidence, winner) in [
        (88, 89, 81, 82, 75, Some((true, "readability"))),
        (90, 86, 82, 85, 68, Some((false, "readability"))),
        (85, 90, 88, 83, 74, Some((false, "latest"))),
        (0, 0, 0, 0, 99, None),
        (0, 0, 89, 90, 84, Some((true, "readability"))),
    ] {
        let (_tmp, s, p) = prepared(5);
        assert_eq!(edge(&s).readability_sample, vec![(2, 2), (3, 3)]);
        assert!(!edge(&s).trusted_match);
        let ids = vec![p.candidate.clone()];
        let small = s.preview(Options { images: 3, ..options() }, None, 1, false).unwrap();
        assert_eq!(small.requests, 0);
        assert!(s.begin(&small.token, DEFAULT_MODEL, &ids).is_err());
        let preview = s.preview(options(), None, 1, false).unwrap();
        assert_eq!((preview.requests, preview.images), (1, 4));
        assert_eq!(json!(preview)["batch"][0]["images"], 0);
        let (plan, cancel) = s
            .begin(&preview.token, DEFAULT_MODEL, &ids)
            .unwrap();
        let mut calls = 0;
        s.run(
            plan,
            &cancel,
            || false,
            |body| {
                calls += 1;
                let data = body.to_string();
                assert!(data.contains("가독성") && !data.contains("PRIVATE_NAME"));
                assert_eq!(data.matches("data:image/jpeg").count(), 4);
                assert_eq!(body["messages"][1]["content"][2]["image_url"]["detail"], "original");
                assert!(!data.contains(" 5쪽"));
                Ok(
                    json!({"choices":[{"finish_reason":"stop","message":{"content":json!({
                "scores":[{"scene":2,"comparable":a2+b2>0,"a":a2,"b":b2},
                    {"scene":1,"comparable":a1+b1>0,"a":a1,"b":b1}],
                "confidence":confidence,"reason":"글자 대비"
            }).to_string()}}],"usage":{"prompt_tokens":250,"completion_tokens":40,"total_tokens":290}}),
                )
            },
        )
        .unwrap();
        s.finish(Ok(()));
        assert_eq!(calls, 1);
        assert_eq!(s.lock().unwrap().progress.images, 4);
        let stats = json!(s.preview(options(), None, 1, false).unwrap());
        assert_eq!(
            stats["readingUsage"],
            json!([{"images":4,"calls":1,"input":250,"output":40}])
        );
        let audit = fs::read_to_string(s.root.join("logs/exchanges.jsonl")).unwrap();
        assert!(audit.contains("\"readability\"") && audit.contains("글자 대비"));
        assert!(!audit.contains("PRIVATE_NAME") && !audit.contains("data:image"));
        assert_eq!(
            edge(&s).edition_choice.map(|c| (c.incoming, c.reason)),
            winner
        );
        assert!(s.pairs(Scope::Readability, None).unwrap().is_empty());
        let original = Cache::open(&s.root)
            .unwrap()
            .all()
            .unwrap()
            .remove(&p.key())
            .unwrap();
        assert_eq!(original.category, Category::Extra);
        assert_eq!(original.pages.len(), 2);
        let verdict = original.readability.unwrap();
        assert_eq!(verdict.tokens, Some(290));
        assert_eq!(verdict.scores.unwrap()[0].a, a1 as u8);
        assert!(audit.contains("\"scores\""));
    }
}

#[test]
fn unreadable_or_invalid_scenes_cannot_become_ties() {
    use crate::domain::overlap_ai::{score_choice, Choice, SceneScore};
    let item = |scene, a, b, comparable| SceneScore {
        scene,
        a,
        b,
        comparable,
    };
    assert_eq!(
        score_choice(&[item(1, 0, 0, false)], 1),
        Some(Choice::Unsure)
    );
    assert_eq!(score_choice(&[item(1, 90, 90, true)], 1), Some(Choice::Tie));
    assert_eq!(
        score_choice(&[item(1, 90, 91, true)], 1),
        Some(Choice::Incoming)
    );
    assert_eq!(score_choice(&[item(1, 90, 91, true)], 2), None);
    assert_eq!(
        score_choice(&[item(1, 90, 91, true), item(1, 99, 88, true)], 2),
        None
    );
    for invalid in [
        item(1, 101, 99, true),
        item(1, 90, 101, true),
        item(1, 90, 80, false),
        item(1, 0, 0, true),
        item(0, 85, 85, true),
    ] {
        assert_eq!(score_choice(&[invalid], 1), None);
    }
}

#[test]
fn only_an_explicit_new_score_request_can_replace_an_inconclusive_legacy_answer() {
    let (_tmp, s, p) = prepared(5);
    let cache = Cache::open(&s.root).unwrap();
    let mut f = cache.all().unwrap().remove(&p.key()).unwrap();
    let legacy = |choice: &str, confidence: u8| {
        serde_json::from_value(json!({
            "samples":[[2,2],[3,3]],"choice":choice,"confidence":confidence,
            "reason":"장면별 우세가 다름","model":DEFAULT_MODEL,"tokens":200
        }))
        .unwrap()
    };
    f.readability = Some(legacy("existing", 89));
    cache.save(&p, &f).unwrap();
    assert!(!edge(&s).edition_choice.unwrap().incoming);
    assert!(s.pairs(Scope::Readability, None).unwrap().is_empty());
    f.readability = Some(legacy("unsure", 0));
    cache.save(&p, &f).unwrap();
    assert!(s.pairs(Scope::Readability, None).unwrap().is_empty());
    s.repository
        .connection()
        .unwrap()
        .execute_batch("UPDATE galleries SET published_rank=20230919")
        .unwrap();
    for (choice, confidence) in [("incoming", 83), ("unsure", 75)] {
        f.readability = Some(legacy(choice, confidence));
        cache.save(&p, &f).unwrap();
        assert!(!edge(&s).trusted_match);
        let preview = s.preview(options(), None, 1, false).unwrap();
        assert_eq!(preview.requests, 1);
        assert_eq!(json!(preview)["batch"][0]["readingImages"], 4);
    }
    let preview = s.preview(options(), None, 1, false).unwrap();
    let (plan, cancel) = s
        .begin(
            &preview.token,
            DEFAULT_MODEL,
            std::slice::from_ref(&p.candidate),
        )
        .unwrap();
    s.run(plan,&cancel,||false,|body|{
        let schema=&body["response_format"]["json_schema"]["schema"];
        assert_eq!(schema["properties"]["scores"]["type"],"array");
        assert!(schema["properties"].get("choice").is_none());
        let answer=json!({"scores":[{"scene":1,"comparable":true,"a":90,"b":80},{"scene":2,"comparable":true,"a":75,"b":85}],"confidence":75,"reason":"장면별 우세가 다름"});
        Ok(json!({"choices":[{"finish_reason":"stop","message":{"content":answer.to_string()}}]}))
    }).unwrap();
    s.finish(Ok(()));
    let choice = edge(&s).edition_choice.unwrap();
    assert!(choice.incoming);
    assert_eq!(choice.reason, "latest");
    assert!(s.pairs(Scope::Readability, None).unwrap().is_empty());
    let mut saved = cache.all().unwrap().remove(&p.key()).unwrap();
    saved.readability.as_mut().unwrap().choice = crate::domain::overlap_ai::Choice::Existing;
    cache.save(&p, &saved).unwrap();
    assert!(!edge(&s).trusted_match);
}

#[test]
fn invalid_answer_does_not_promote_a_winner_or_offer_infinite_retries() {
    let (_tmp, s, p) = prepared(5);
    let preview = s.preview(options(), None, 1, false).unwrap();
    let (plan, cancel) = s
        .begin(
            &preview.token,
            DEFAULT_MODEL,
            &[p.candidate],
        )
        .unwrap();
    let bad = json!({"scores":[{"scene":1,"comparable":true,"a":89,"b":90}],"confidence":99,"reason":"불완전"});
    assert!(s
        .run(
            plan,
            &cancel,
            || false,
            |_| Ok(
                json!({"choices":[{"finish_reason":"stop","message":{"content":bad.to_string()}}]})
            )
        )
        .is_err());
    assert!(!edge(&s).trusted_match);
    assert!(s.pairs(Scope::Readability, None).unwrap().is_empty());
}

#[test]
fn manual_history_uses_the_recorded_revision_without_enabling_decisions() {
    let (_tmp, s, pair) = prepared(5);
    let cached = Cache::open(&s.root).unwrap().all().unwrap().remove(&pair.key()).unwrap();
    let execute = |query: &str| s.repository.connection().unwrap().execute_batch(query).unwrap();
    execute(
        "UPDATE download_overlap_reviews SET revision=revision+1, state='resolved';
         UPDATE download_overlap_candidates SET decision='keep_both';
         INSERT INTO download_overlap_decisions
           (decision_id,review_id,review_revision,candidate_id,action,created_at,actor)
         SELECT 'manual',review_id,revision-1,'candidate-1','keep_both_continue','now','human'
         FROM download_overlap_reviews;",
    );
    let history = edge(&s);
    assert_eq!(history.ai_finding.as_deref(), Some(&cached));
    assert!(!history.trusted_match && history.edition_choice.is_none());
    execute("UPDATE download_overlap_decisions SET review_revision=review_revision+1");
    assert!(edge(&s).ai_finding.is_none());
    execute("UPDATE download_overlap_decisions SET review_revision=review_revision-1, candidate_id=NULL");
    assert_eq!(edge(&s).ai_finding.as_deref(), Some(&cached));
    execute("UPDATE download_overlap_reviews SET state='stale'");
    assert!(edge(&s).ai_finding.is_none());
    assert_eq!(s.lock().unwrap().progress.calls, 0);
}

#[test]
fn review_snapshot_only_offers_unmodified_findings_for_the_current_pair() {
    let (_tmp, s, pair) = prepared(5);
    let cache = Cache::open(&s.root).unwrap();
    let mut f = cache.all().unwrap().remove(&pair.key()).unwrap();
    f.category = Category::Review;
    f.pages[0].category = Category::Review;
    f.pages[0].confidence = 73;
    cache.save(&pair, &f).unwrap();
    let current = edge(&s);
    assert_eq!(current.ai_finding.as_deref(), Some(&f));
    assert!(!current.trusted_match);
    let wire = serde_json::to_value(&current).unwrap();
    assert_eq!(wire["aiFinding"]["pages"][0]["number"], 5);
    assert_eq!(wire["aiFinding"]["pages"][0]["confidence"], 73);
    assert_eq!(wire["aiFinding"]["category"], "review");
    s.classify(&pair.candidate, &pair.key(), Some(Category::Exclusive))
        .unwrap();
    assert!(edge(&s).ai_finding.is_none());
    assert_eq!(edge(&s).personal_category, Some(Category::Exclusive));
    s.classify(&pair.candidate, &pair.key(), None).unwrap();
    assert_eq!(edge(&s).ai_finding.as_deref(), Some(&f));
    s.repository
        .connection()
        .unwrap()
        .execute_batch("UPDATE download_overlap_reviews SET revision=revision+1")
        .unwrap();
    assert!(edge(&s).ai_finding.is_none());
    assert_eq!(s.lock().unwrap().progress.calls, 0);
}

#[test]
fn one_start_reserves_optional_samples_and_settles_each_pair_once() {
    for stop in [false, true] {
        let (_tmp, s, p) = reading_fixture(5, false);
        let quote = |images| s.preview(Options { images, ..options() }, None, 1, false).unwrap();
        let small = quote(5);
        assert_eq!((small.requests, small.images), (0, 0));
        assert_eq!(json!(small)["batch"][0]["readingImages"], 4);
        let full = quote(6);
        assert_eq!((full.requests, full.images), (1, 6));
        let (plan, cancel) = s.begin(&full.token, DEFAULT_MODEL, &[p.candidate.clone()]).unwrap();
        let mut calls = 0;
        s.run(plan, &cancel, || false, |body| {
            calls += 1;
            let n = body.to_string().matches("data:image/jpeg").count();
            if calls == 1 {
                assert_eq!(n, 2);
                if stop { cancel.cancel(); }
                return Ok(reply(json!([
                    {"id":1,"label":"extra","confidence":98,"peer":0,"reason":"후기"},
                    {"id":2,"label":"extra","confidence":98,"peer":0,"reason":"광고"}
                ])));
            }
            assert_eq!(n, 4);
            let answer = json!({"scores":[{"scene":1,"comparable":true,"a":70,"b":81},
                {"scene":2,"comparable":true,"a":80,"b":82}],"confidence":91,"reason":"가독성"});
            Ok(json!({"choices":[{"finish_reason":"stop","message":{"content":answer.to_string()}}]}))
        }).unwrap();
        s.finish(Ok(()));
        assert_eq!(calls, if stop { 1 } else { 2 });
        assert_eq!(s.lock().unwrap().progress.done, 1);
        assert_eq!(quote(6).images, if stop { 4 } else { 0 });
        let saved = Cache::open(&s.root).unwrap().all().unwrap().remove(&p.key()).unwrap();
        assert_eq!(saved.pages.len(), 2);
        assert_eq!(saved.readability.is_some(), !stop);
    }
}

#[test]
fn stale_reading_plan_never_sends() {
    let (_tmp, s, p) = prepared(5);
    let preview = s.preview(options(), None, 1, false).unwrap();
    let (plan, cancel) = s
        .begin(
            &preview.token,
            DEFAULT_MODEL,
            &[p.candidate],
        )
        .unwrap();
    s.repository
        .connection()
        .unwrap()
        .execute_batch("UPDATE download_overlap_reviews SET revision=2")
        .unwrap();
    s.run(plan, &cancel, || false, |_| panic!("stale upload"))
        .unwrap();
    assert_eq!(s.lock().unwrap().progress.skipped, 1);
}
