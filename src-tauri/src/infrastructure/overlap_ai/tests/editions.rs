use super::*;
use crate::application::DownloadOverlapRepository;

fn three() -> (tempfile::TempDir, OverlapAi) {
    let (temp, s) = fixture_editions(6, 4, true);
    {
        let db = s.repository.connection().unwrap();
        db.execute_batch("UPDATE download_overlap_candidates SET existing_unique_pages=3, existing_coverage=0.5;
        INSERT INTO download_overlap_candidates(candidate_id,review_id,existing_entry_id,existing_gallery_id,existing_fingerprint,relation,confidence,matched_pages,exact_pages,visual_pages,existing_coverage,incoming_coverage,existing_unique_pages,incoming_unique_pages,longest_aligned_run,rank)
            SELECT 'candidate-2','review-1',entry_id,303,(SELECT fingerprint FROM test_third),'translation_edition',1,3,3,0,0.5,0.75,3,1,3,2 FROM download_entries JOIN download_overlap_candidates ON candidate_id='candidate-1' WHERE gallery_id=303;
        INSERT INTO download_overlap_page_pairs SELECT 'candidate-2',pair_index,existing_source_page,incoming_source_page,1,0,0,0,1,1,0 FROM download_overlap_page_pairs WHERE candidate_id='candidate-1';
        INSERT INTO download_overlap_reviews(review_id,entry_id,incoming_gallery_id,revision,state,profile_version,policy_version,incoming_fingerprint,created_at,updated_at)
            SELECT 'review-2',existing_entry_id,101,1,'pending',1,2,existing_fingerprint,'now','now' FROM download_overlap_candidates WHERE candidate_id='candidate-1';
        UPDATE download_entries SET state='review_required',review_kind='gallery_duplicate',review_id='review-2' WHERE gallery_id=101;
        INSERT INTO download_overlap_candidates(candidate_id,review_id,existing_entry_id,existing_gallery_id,existing_fingerprint,relation,confidence,matched_pages,exact_pages,visual_pages,existing_coverage,incoming_coverage,existing_unique_pages,incoming_unique_pages,longest_aligned_run,rank)
            SELECT 'candidate-3','review-2',existing_entry_id,303,existing_fingerprint,'translation_edition',1,5,5,0,0.83,0.83,1,1,5,1 FROM download_overlap_candidates WHERE candidate_id='candidate-2';
        INSERT INTO download_overlap_page_pairs SELECT 'candidate-3',pair_index,existing_source_page,incoming_source_page,1,0,0,0,1,1,0 FROM download_overlap_page_pairs WHERE candidate_id='candidate-1';
        INSERT INTO download_overlap_page_pairs VALUES('candidate-3',4,4,4,1,0,0,0,1,1,0),('candidate-3',5,5,5,1,0,0,0,1,1,0);
        INSERT INTO duplicate_page_hashes SELECT entry_id,gallery_id,source_page_number,1,sha256,
          printf('%016d',0),printf('%0256d',0),printf('%016d',0),0,0,0,0,600,7,1,'now' FROM download_pages;").unwrap();
    }
    (temp, s)
}

fn start_all(s: &OverlapAi) -> (Plan, CancellationToken) {
    let p = s.preview(options(), None, 1, false).unwrap();
    assert_eq!((p.requests, p.images), (3, 10));
    s.begin(
        &p.token,
        DEFAULT_MODEL,
        &[
            "candidate-1".into(),
            "candidate-2".into(),
            "candidate-3".into(),
        ],
    )
    .unwrap()
}

fn extras(n: usize) -> Value {
    reply(json!((1..=n)
        .map(|id| json!({"id":id,"label":"extra","peer":0,"reason":"후기","confidence":98}))
        .collect::<Vec<_>>()))
}

#[test]
fn budget_is_a_stable_prefix_of_complete_smallest_sets() {
    let (_temp, s) = three();
    let p = s.preview(Options { images: 5, ..options() }, None, 1, false).unwrap();
    assert_eq!((p.requests, p.images), (1, 2));
    let data = json!(p);
    assert_eq!(data["waitingImages"], 10);
    assert_eq!(data["batch"][0]["candidateId"], "candidate-3");
    assert_eq!(data["batch"].as_array().unwrap().len(), 3);
    assert!(s.begin(&p.token, DEFAULT_MODEL, &["candidate-1".into()]).is_err());
}

#[test]
fn three_editions_share_seven_images_but_keep_ten_scoped_verdicts() {
    let (_temp, s) = three();
    let (plan, cancel) = start_all(&s);
    let mut calls = 0;
    s.run(
        plan,
        &cancel,
        || false,
        |body| {
            calls += 1;
            let parts = body["messages"][1]["content"].as_array().unwrap();
            assert_eq!(parts.len(), 15);
            assert!(parts[0]["text"].as_str().unwrap().contains("판정 id 10="));
            assert!(!body.to_string().contains("PRIVATE_NAME"));
            Ok(extras(10))
        },
    )
    .unwrap();
    let saved = Cache::open(&s.root).unwrap().all().unwrap();
    assert_eq!(calls, 1);
    assert_eq!(saved.len(), 3);
    assert_eq!(saved.values().map(|f| f.pages.len()).sum::<usize>(), 10);
    assert_eq!(saved.values().filter_map(|f| f.tokens).sum::<u64>(), 301);
    let state = s.lock().unwrap();
    assert_eq!(
        (
            state.progress.calls,
            state.progress.images,
            state.progress.done
        ),
        (1, 7, 3)
    );
}

#[test]
fn partial_group_cannot_publish_any_removal() {
    let (_temp, s) = three();
    let (plan, cancel) = start_all(&s);
    assert!(s.run(plan, &cancel, || false, |_| Ok(extras(9))).is_err());
    let result = Cache::open(&s.root).unwrap().all().unwrap();
    assert_eq!(result.len(), 3);
    assert!(result
        .values()
        .all(|r| r.category == Category::Review && r.pages.is_empty()));
}

#[test]
fn a_changed_member_drops_the_whole_response() {
    let (_temp, s) = three();
    let (plan, cancel) = start_all(&s);
    s.run(plan,&cancel,||false,|_|{
        s.repository.connection().unwrap().execute("UPDATE download_overlap_reviews SET revision=revision+1 WHERE review_id='review-2'",[]).unwrap();
        Ok(extras(10))
    }).unwrap();
    assert!(Cache::open(&s.root).unwrap().all().unwrap().is_empty());
}

#[test]
fn a_shared_photo_does_not_authorize_a_cross_pair_peer() {
    let model = preset(DEFAULT_MODEL).unwrap();
    let pages = [
        Image {
            side: 'A',
            number: 8,
            jpeg: vec![],
        },
        Image {
            side: 'B',
            number: 7,
            jpeg: vec![],
        },
    ];
    let response = reply(
        json!([{"id":1,"label":"same","peer":2,"reason":"표지","confidence":98},
        {"id":2,"label":"same","peer":1,"reason":"표지","confidence":98}]),
    );
    assert!(provider::parse_scoped(model, &response, &pages, &[0, 1])
        .0
        .pages
        .is_empty());
    assert_eq!(
        provider::parse_scoped(model, &response, &pages, &[0, 0])
            .0
            .pages[0]
            .peer,
        Some(7)
    );
}

#[test]
fn joint_plan_preserves_pair_limits_and_fingerprints() {
    let a = pair();
    let mut b = a.clone();
    b.a = 303;
    b.a_print = "new".to_string();
    let mut outdated = b.clone();
    outdated.b_print = "changed".to_string();
    let mut large = b.clone();
    large.a_unique = 13;
    let mut reading = b.clone();
    reading.samples = vec![(1, 1)];
    let data = [a, b, outdated, large, reading];
    let groups = super::super::editions::blocks(&data);
    assert_eq!(
        groups.iter().map(Vec::len).collect::<Vec<_>>(),
        vec![2, 1, 1, 1]
    );
}

#[test]
fn disallow_unselected_editions_and_reuse_saved_results() {
    let (_temp, s) = three();
    let p = s.preview(options(), None, 1, false).unwrap();
    let (plan, cancel) = s
        .begin(&p.token, DEFAULT_MODEL, &["candidate-3".into()])
        .unwrap();
    s.run(
        plan,
        &cancel,
        || false,
        |body| {
            assert_eq!(body["messages"][1]["content"].as_array().unwrap().len(), 5);
            Ok(extras(2))
        },
    )
    .unwrap();
    s.finish(Ok(()));
    let p = s.preview(options(), None, 1, false).unwrap();
    assert_eq!(p.requests, 2);
    assert_eq!(p.images, 8);
}

#[test]
fn legacy_color_difference_is_lazy_bounded_cached_and_manual() {
    let (temp, s) = fixture_editions(6, 6, true);
    let db = s.repository.connection().unwrap();
    db.execute_batch("UPDATE download_overlap_candidates SET matched_pages=6,exact_pages=0,visual_pages=6,existing_unique_pages=0,incoming_unique_pages=0,longest_aligned_run=6,existing_coverage=1,incoming_coverage=1;
        UPDATE download_overlap_page_pairs SET exact_sha256=0;
        INSERT INTO download_overlap_page_pairs VALUES('candidate-1',4,4,4,0,1,1,1,0.96,0.96,0),('candidate-1',5,5,5,0,1,1,1,0.96,0.96,0),('candidate-1',6,6,6,0,1,1,1,0.96,0.96,0);
        UPDATE galleries SET language='korean',primary_artist='artist'").unwrap();
    drop(db);
    let mut r = s
        .repository
        .overlap_review_get("review-1")
        .unwrap()
        .unwrap();
    assert!(r.candidates[0].color_pending);
    s.check_colors(&mut r, true);
    let c = &r.candidates[0];
    assert_eq!(c.color_incoming, Some(true));
    assert_eq!(c.color_pages.len(), 3);
    assert!(!c.color_pending && !c.trusted_match && c.readability_sample.is_empty());
    assert_eq!(
        s.repository
            .connection()
            .unwrap()
            .query_row("SELECT count(*) FROM overlap_color_v1", [], |r| r
                .get::<_, usize>(0))
            .unwrap(),
        6
    );
    // Prove subsequent snapshot reads cannot depend on opening a sampled file.
    fs::write(temp.path().join("album-101/0002.webp"), b"offline").unwrap();
    let r = s
        .repository
        .overlap_review_get("review-1")
        .unwrap()
        .unwrap();
    assert_eq!(r.candidates[0].color_incoming, Some(true));
    let preview = s.preview(options(), None, 1, false).unwrap();
    assert_eq!(preview.requests, 0);
    assert_eq!(preview.counts[&Category::Review], 1);
    assert_eq!(
        crate::application::manual_overlap_candidate_ids(&r),
        vec!["candidate-1"]
    );
}
