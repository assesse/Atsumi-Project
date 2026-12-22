use super::*;

fn large() -> (tempfile::TempDir, OverlapAi) {
    let (temp, s) = fixture_sizes(3, 29);
    s.repository.connection().unwrap().execute_batch("UPDATE download_overlap_candidates SET incoming_unique_pages=26, incoming_coverage=3.0/29").unwrap();
    (temp, s)
}

fn limits() -> Options {
    Options {
        images: 26,
        ..options()
    }
}

fn begin(s: &OverlapAi) -> (Plan, CancellationToken) {
    let preview = s.preview(limits(), None, 1, true).unwrap();
    assert_eq!((preview.requests, preview.images), (1, 26));
    assert_eq!(json!(preview)["groupSize"], 12);
    s.begin(&preview.token, DEFAULT_MODEL, &["candidate-1".into()])
        .unwrap()
}

fn group_reply(request: &Value, group: usize) -> Value {
    let content = request["messages"][1]["content"].as_array().unwrap();
    let intro = content[0]["text"].as_str().unwrap();
    assert!(intro.contains(&format!("묶음 {group}/3")));
    let n = if group == 3 { 2 } else { 12 };
    assert_eq!(content.len(), 1 + 2 * n);
    let mut pages = vec![];
    for id in 1..=n {
        let page = 3 + (group - 1) * 12 + id;
        assert_eq!(content[2 * id - 1]["text"], format!("id {id} / B {page}쪽"));
        pages.push(json!({"id":id,"peer":0,"label":if page==18 {"exclusive"} else {"extra"},"confidence":96,"reason":"페이지 근거"}));
    }
    reply(json!(pages))
}

#[test]
fn full_pair_limits_apply_before_bounded_calls_and_results_use_original_page_numbers() {
    let (_temp, s) = large();
    assert_eq!(
        s.preview(options(), None, 1, false).unwrap().counts[&Category::Waiting],
        1
    );
    assert_eq!(
        s.preview(
            Options {
                images: 25,
                ..limits()
            },
            None,
            1,
            false
        )
        .unwrap()
        .requests,
        0
    );
    let (plan, cancel) = begin(&s);
    let cache = Cache::open(&s.root).unwrap();
    let mut calls = 0;
    s.run(
        plan,
        &cancel,
        || false,
        |body| {
            calls += 1;
            assert!(cache.all().unwrap().is_empty());
            Ok(group_reply(&body, calls))
        },
    )
    .unwrap();
    s.finish(Ok(()));
    let p = s.preview(limits(), None, 1, false).unwrap();
    assert_eq!(p.requests, 0);
    assert_eq!(
        (
            p.progress.done,
            p.progress.calls,
            p.progress.images,
            p.progress.tokens
        ),
        (1, 3, 26, 903)
    );
    let finding = cache.all().unwrap().into_values().next().unwrap();
    assert_eq!(
        (finding.category, finding.tokens),
        (Category::Exclusive, Some(903))
    );
    assert_eq!(
        finding.pages.iter().map(|p| p.number).collect::<Vec<_>>(),
        (4..=29).collect::<Vec<_>>()
    );
    assert_eq!(finding.pages[14].category, Category::Exclusive);
    assert_eq!(
        cache
            .0
            .query_row("SELECT count(*) FROM scene_batches", [], |r| r
                .get::<_, usize>(0))
            .unwrap(),
        0
    );
}

#[test]
fn stop_then_explicit_resume_reuses_accepted_groups_only_and_counts_new_calls() {
    let (_temp, s) = large();
    let (plan, cancel) = begin(&s);
    let cache = Cache::open(&s.root).unwrap();
    s.run(
        plan,
        &cancel,
        || false,
        |body| {
            cancel.cancel();
            Ok(group_reply(&body, 1))
        },
    )
    .unwrap();
    s.finish(Ok(()));
    assert!(cache.all().unwrap().is_empty());
    assert_eq!(
        s.preview(limits(), None, 1, false).unwrap().counts[&Category::Waiting],
        1
    );
    let (plan, cancel) = begin(&s);
    let mut group = 1;
    s.run(
        plan,
        &cancel,
        || false,
        |body| {
            group += 1;
            Ok(group_reply(&body, group))
        },
    )
    .unwrap();
    s.finish(Ok(()));
    let p = s.preview(limits(), None, 1, false).unwrap().progress;
    assert_eq!((p.done, p.calls, p.images, p.tokens), (1, 2, 14, 602));
    assert_eq!(
        cache.all().unwrap().into_values().next().unwrap().tokens,
        Some(903)
    );
}

#[test]
fn incomplete_group_stops_without_exposing_a_partial_recommendation() {
    let (_temp, s) = large();
    let (plan, cancel) = begin(&s);
    let mut calls = 0;
    let result = s.run(
        plan,
        &cancel,
        || false,
        |body| {
            calls += 1;
            if calls == 1 {
                Ok(group_reply(&body, 1))
            } else {
                Ok(reply(json!([])))
            }
        },
    );
    assert!(result.is_err());
    assert_eq!(calls, 2);
    let finding = Cache::open(&s.root)
        .unwrap()
        .all()
        .unwrap()
        .into_values()
        .next()
        .unwrap();
    assert_eq!(
        (finding.category, finding.tokens),
        (Category::Review, Some(602))
    );
    assert!(finding.pages.is_empty());
}

#[test]
fn changed_review_stops_the_next_group_and_does_not_reuse_an_old_revision() {
    let (_temp, s) = large();
    let (plan, cancel) = begin(&s);
    let mut calls = 0;
    s.run(
        plan,
        &cancel,
        || false,
        |body| {
            calls += 1;
            if calls == 2 {
                s.repository
                    .connection()
                    .unwrap()
                    .execute_batch("UPDATE download_overlap_reviews SET revision=2")
                    .unwrap();
            }
            Ok(group_reply(&body, calls))
        },
    )
    .unwrap();
    assert_eq!(calls, 2);
    s.finish(Ok(()));
    assert!(Cache::open(&s.root).unwrap().all().unwrap().is_empty());
    let (plan, cancel) = begin(&s);
    s.run(
        plan,
        &cancel,
        || false,
        |body| {
            cancel.cancel();
            Ok(group_reply(&body, 1))
        },
    )
    .unwrap();
}

#[test]
fn hints_are_not_a_verdict_and_local_ids_map_back_to_both_source_numbers() {
    let model = preset(DEFAULT_MODEL).unwrap();
    let images = [('A', 60), ('B', 62), ('A', 61), ('B', 63)].map(|(side, number)| Image {
        side,
        number,
        jpeg: vec![2],
    });
    let body = provider::batch_body(model, &pair(), &images, 0, 1, 2);
    assert!(body["messages"][1]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("1↔2, 3↔4"));
    let response = reply(json!([
        {"id":1,"peer":4,"label":"same","confidence":92,"reason":"그림 일치"},
        {"id":2,"peer":0,"label":"extra","confidence":95,"reason":"광고"},
        {"id":3,"peer":0,"label":"review","confidence":75,"reason":"삽화 혼재"},
        {"id":4,"peer":1,"label":"same","confidence":90,"reason":"그림 일치"}
    ]));
    let f = provider::parse(model, &response, &images);
    assert_eq!(f.category, Category::Review);
    assert_eq!(
        f.pages.iter().map(|p| p.peer).collect::<Vec<_>>(),
        [Some(63), None, None, Some(60)]
    );
}
