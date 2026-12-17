use super::*;

fn prepared(m: usize) -> (tempfile::TempDir, OverlapAi, Pair) {
    let (tmp, s) = fixture_sizes(5, m);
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
fn readability_requires_approved_scope_charges_only_common_samples_and_keeps_evidence() {
    for (label, confidence, winner) in [
        ("incoming", 91, Some((true, "readability"))),
        ("existing", 97, Some((false, "readability"))),
        ("tie", 99, Some((false, "latest"))),
        ("unsure", 99, None),
        ("incoming", 84, None),
    ] {
        let (_tmp, s, p) = prepared(5);
        assert_eq!(edge(&s).readability_sample, vec![(2, 2), (3, 3)]);
        assert!(!edge(&s).trusted_match);
        let ids = vec![p.candidate.clone()];
        let small = s
            .readability_preview(Options {
                images: 3,
                ..options()
            })
            .unwrap();
        assert!(s
            .begin(small["token"].as_str().unwrap(), DEFAULT_MODEL, &ids)
            .is_err());
        let preview = s.readability_preview(options()).unwrap();
        let ordinary = s.preview(options(), None, 1, false).unwrap();
        assert_eq!(ordinary.requests, 0);
        assert!(s.begin(&ordinary.token, DEFAULT_MODEL, &ids).is_err());
        let (plan, cancel) = s
            .begin(preview["token"].as_str().unwrap(), DEFAULT_MODEL, &ids)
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
                "choice":label,"confidence":confidence,"reason":"글자 대비"
            }).to_string()}}],"usage":{"prompt_tokens":250,"completion_tokens":40,"total_tokens":290}}),
                )
            },
        )
        .unwrap();
        s.finish(Ok(()));
        assert_eq!(calls, 1);
        assert_eq!(s.lock().unwrap().progress.images, 4);
        let stats = s.readability_preview(options()).unwrap();
        assert_eq!(
            stats["usage"],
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
        assert_eq!(json!(original.readability.unwrap())["tokens"], 290);
    }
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
fn stale_reading_plan_never_sends() {
    let (_tmp, s, p) = prepared(5);
    let preview = s.readability_preview(options()).unwrap();
    let (plan, cancel) = s
        .begin(
            preview["token"].as_str().unwrap(),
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
