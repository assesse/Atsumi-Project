//! Undo the last applied composition without consuming its backup. Reuse the
//! merge lease and its startup rollback protocol for the reverse directory swap.
use super::*;
use crate::domain::{SourcePageNumber, ARTIFACT_MANIFEST_SCHEMA_VERSION};
use crate::infrastructure::ExcludedArtifactService;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeHistoryItem {
    pub merge_id: String,
    pub review_id: String,
    pub source_gallery_id: i64,
    pub target_gallery_id: i64,
    pub source_entry_id: String,
    pub target_entry_id: String,
    pub source_pages: u32,
    pub original_pages: u32,
    pub merged_pages: u32,
    pub created_at: String,
    pub restored: bool,
    pub available: bool,
}

fn latest(c: &Connection, id: &str) -> Result<Journal, ApplicationError> {
    let raw:Option<String>=c.query_row("SELECT m.journal_json FROM overlap_page_merges m
        WHERE m.merge_id=?1 AND m.state='applied' AND m.merge_id=json_extract(m.journal_json,'$.merge_id')
        AND m.target_entry_id=json_extract(m.journal_json,'$.target_entry_id')
        AND m.source_entry_id=json_extract(m.journal_json,'$.source_entry_id')
        AND m.review_id=json_extract(m.journal_json,'$.review_id')
        AND NOT EXISTS (SELECT 1 FROM overlap_page_merges n WHERE n.rowid>m.rowid AND n.state='applied'
           AND (n.target_entry_id IN(m.target_entry_id,m.source_entry_id) OR n.source_entry_id IN(m.target_entry_id,m.source_entry_id)))",
        [id],|r|r.get(0)).optional().map_err(sql)?;
    let j: Journal = serde_json::from_str(&raw.ok_or_else(|| {
        invalid("이미 복구했거나 이후 병합이 있습니다. 최근 병합부터 확인하세요.")
    })?)
    .map_err(serialization)?;
    if !j.exclude_source
        || j.original_pages.is_empty()
        || j.original_tree.is_empty()
        || j.merged_tree.is_empty()
        || j.operation_directory != format!(".atsumi-page-merges/{id}")
        || !id
            .strip_prefix("merge-")
            .is_some_and(|x| Uuid::parse_str(x).is_ok())
    {
        return Err(invalid("병합 전 페이지 기록이 불완전합니다."));
    }
    Ok(j)
}

fn check_entries(c: &Connection, j: &Journal) -> Result<(), ApplicationError> {
    let can:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM download_entries e
        JOIN download_artifacts a USING(entry_id,gallery_id) JOIN download_jobs w USING(entry_id,gallery_id)
        WHERE e.entry_id=?1 AND e.gallery_id=?2 AND a.relative_directory=?3 AND a.root_snapshot=?4 AND a.state='complete'
        AND e.state='completed' AND w.state='completed')
        AND EXISTS(SELECT 1 FROM download_entries e JOIN download_artifacts a USING(entry_id,gallery_id)
        JOIN download_jobs w USING(entry_id,gallery_id) JOIN duplicate_hidden_galleries h USING(gallery_id)
        WHERE e.entry_id=?5 AND e.gallery_id=?6 AND h.decision_id=?7 AND e.state='cancelled'
        AND w.state='cancelled' AND a.state IN('complete','incomplete'))
        AND NOT EXISTS(SELECT 1 FROM download_overlap_reviews r LEFT JOIN download_overlap_candidates o USING(review_id)
            WHERE r.state='pending' AND (r.entry_id IN(?1,?5) OR (o.decision IS NULL AND o.existing_entry_id IN(?1,?5))))
        AND NOT EXISTS(SELECT 1 FROM quarantine_records WHERE entry_id IN(?1,?5) AND state<>'restored')
        AND NOT EXISTS(SELECT 1 FROM page_quarantine_records WHERE entry_id IN(?1,?5) AND state<>'restored')",
        params![j.target_entry_id,j.target_gallery_id,j.target_directory,j.target_root,j.source_entry_id,j.source_gallery_id,j.merge_id],|r|r.get(0)).map_err(sql)?;
    if !can {
        return Err(invalid(
            "판본이 변경됐거나 다른 검토·격리 작업과 연결돼 있습니다.",
        ));
    }
    Ok(())
}

pub(super) fn validate(
    c: &Connection,
    reverse: &Journal,
    prior: &str,
) -> Result<(), ApplicationError> {
    let j = latest(c, prior)?;
    check_entries(c, &j)?;
    if j.target_entry_id != reverse.target_entry_id
        || j.source_entry_id != reverse.source_entry_id
        || j.review_id != reverse.review_id
    {
        return Err(invalid("복구 대상이 바뀌었습니다."));
    }
    for (entry, rev) in [
        (&j.target_entry_id, reverse.target_artifact_revision),
        (&j.source_entry_id, reverse.source_artifact_revision),
    ] {
        let current: bool = c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM download_artifacts WHERE entry_id=?1 AND revision=?2)",
                params![entry, rev],
                |r| r.get(0),
            )
            .map_err(sql)?;
        if !current {
            return Err(invalid("복구 도중 판본이 바뀌었습니다."));
        }
    }
    Ok(())
}

// An incoming, excluded donor has verified pages but no final manifest yet.
// Return only the manifest created by this operation on interrupted rollback.
pub(super) fn recover_manifest(c: &Connection, j: &Journal) -> Result<(), ApplicationError> {
    let Some(expected) = &j.undo_manifest else {
        return Ok(());
    };
    let (root,dir):(String,String)=c.query_row("SELECT root_snapshot,relative_directory FROM download_artifacts WHERE entry_id=?1 AND gallery_id=?2 AND revision=?3 AND state='incomplete'",params![j.source_entry_id,j.source_gallery_id,j.source_artifact_revision],|r|Ok((r.get(0)?,r.get(1)?))).map_err(sql)?;
    let published = checked_path(Path::new(&root), &format!("{dir}/manifest.json"))?;
    let staged = checked_path(
        Path::new(&j.target_root),
        &format!("{}/source-manifest.json", j.operation_directory),
    )?;
    if published.exists() && !staged.exists() {
        if digest_file(&published)? != *expected {
            return Err(invalid("원본의 파일 목록이 변경되어 복구를 중단했습니다."));
        }
        rename_no_replace(&published, &staged)?;
    }
    Ok(())
}

fn write_manifest(path: &Path, bundle: &ArtifactBundle) -> Result<(), ApplicationError> {
    let bytes = serde_json::to_vec_pretty(&ArtifactManifest::from_bundle(bundle)?)
        .map_err(serialization)?;
    if path.exists() {
        return write_synced(path, &bytes);
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(io)?;
    file.write_all(&bytes).map_err(io)?;
    file.sync_all().map_err(io)
}

impl OverlapMergeService {
    pub fn history(&self) -> Result<Vec<MergeHistoryItem>, ApplicationError> {
        let c = self.repository.read_connection()?;
        let mut rows=c.prepare("SELECT m.merge_id,m.review_id,m.source_entry_id,m.target_entry_id,
            s.gallery_id,t.gallery_id,s.expected_page_count,json_array_length(m.journal_json,'$.original_pages'),
            COALESCE(NULLIF(json_array_length(m.journal_json,'$.composition'),0),json_array_length(m.journal_json,'$.original_pages')),
            m.created_at,m.state='rolled_back',
            m.state='applied' AND x.state='completed' AND y.state='cancelled'
             AND EXISTS(SELECT 1 FROM duplicate_hidden_galleries h WHERE h.gallery_id=s.gallery_id AND h.decision_id=m.merge_id)
             AND NOT EXISTS(SELECT 1 FROM overlap_page_merges n WHERE n.rowid>m.rowid AND n.state='applied'
                AND (n.target_entry_id IN(m.target_entry_id,m.source_entry_id) OR n.source_entry_id IN(m.target_entry_id,m.source_entry_id)))
            FROM overlap_page_merges m JOIN download_artifacts s ON s.entry_id=m.source_entry_id
            JOIN download_artifacts t ON t.entry_id=m.target_entry_id
            JOIN download_entries x ON x.entry_id=t.entry_id JOIN download_entries y ON y.entry_id=s.entry_id
            WHERE (m.state='applied' OR (m.state='rolled_back' AND json_extract(m.journal_json,'$.undone_by') IS NOT NULL))
            AND json_extract(m.journal_json,'$.exclude_source')=1 AND json_array_length(m.journal_json,'$.original_pages')>0
            ORDER BY m.created_at DESC,m.rowid DESC").map_err(sql)?;
        let out = rows
            .query_map([], |r| {
                Ok(MergeHistoryItem {
                    merge_id: r.get(0)?,
                    review_id: r.get(1)?,
                    source_entry_id: r.get(2)?,
                    target_entry_id: r.get(3)?,
                    source_gallery_id: r.get(4)?,
                    target_gallery_id: r.get(5)?,
                    source_pages: r.get(6)?,
                    original_pages: r.get(7)?,
                    merged_pages: r.get(8)?,
                    created_at: r.get(9)?,
                    restored: r.get(10)?,
                    available: r.get(11)?,
                })
            })
            .map_err(sql)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(sql)?;
        Ok(out)
    }

    pub fn undo(
        &self,
        id: &str,
        review_id: &str,
        excluded: &ExcludedArtifactService,
    ) -> Result<MergeHistoryItem, ApplicationError> {
        let _gate = self
            .gate
            .lock()
            .map_err(|_| invalid("병합 잠금을 확인할 수 없습니다."))?;
        let _durable = DurableWrites::begin(&self.repository)?;
        let mut item = self
            .history()?
            .into_iter()
            .find(|r| r.merge_id == id && r.review_id == review_id && r.available)
            .ok_or_else(|| invalid("지금은 복구할 수 없는 병합입니다."))?;
        let j = {
            let c = self.repository.connection()?;
            let j = latest(&c, id)?;
            check_entries(&c, &j)?;
            j
        };
        let root = Path::new(&j.target_root);
        let live = checked_path(root, &j.target_directory)?;
        let backup = checked_path(root, &format!("{}/original", j.operation_directory))?;
        let mut target = self.bundle(&j.target_entry_id)?;
        let source = self.bundle(&j.source_entry_id)?;
        let source_root = self
            .repository
            .pipeline_artifact_root(&source.artifact.entry_id)?;
        verify_bundle(&source_root, &source)?;
        verify_bundle(root, &target)?;
        let (profile,source_identity):(u32,String)=self.repository.connection()?.query_row(
            "SELECT r.profile_version, CASE WHEN r.entry_id=?3 THEN r.incoming_fingerprint ELSE c.existing_fingerprint END
             FROM download_overlap_reviews r JOIN download_overlap_candidates c USING(review_id)
             WHERE r.review_id=?1 AND c.candidate_id=?2 AND ((r.entry_id=?3 AND c.existing_entry_id=?4) OR
               (r.entry_id=?4 AND c.existing_entry_id=?3))",
            params![review_id,j.candidate_id,j.source_entry_id,j.target_entry_id],|r|Ok((r.get(0)?,r.get(1)?))).map_err(sql)?;
        if overlap_artifact_fingerprint(&source, profile).as_ref() != Some(&source_identity)
            || tree_digest(&backup)? != j.original_tree
        {
            return Err(invalid("원본 또는 병합 전 백업이 변경됐습니다."));
        }
        let before = tree_digest(&live)?;
        let mut expected = j.merged_tree.clone();
        let manifest = target
            .artifact
            .manifest_relative_path
            .as_ref()
            .ok_or_else(|| invalid("파일 목록이 없습니다."))?;
        let manifest_name = relative_inside(manifest.as_str(), &j.target_directory)?.to_string();
        // The download worker writes the manifest after merging a pending target.
        if !expected.contains_key(&manifest_name) && manifest_name == "manifest.json" {
            if let Some(h) = before.get(&manifest_name) {
                expected.insert(manifest_name.clone(), h.clone());
            }
        }
        if expected != before {
            return Err(invalid("병합 이후 파일이 변경되어 덮어쓰지 않았습니다."));
        }
        target.pages.clear();
        target.artifact.expected_page_count = j.original_pages.len() as u32;
        target.gallery.metadata.source_page_count = target.artifact.expected_page_count;
        for (idx, p) in j.original_pages.iter().enumerate() {
            if p.excluded || p.quarantined || p.source_page_number != idx as u32 + 1 {
                return Err(invalid("원본 페이지 순서를 확인할 수 없습니다."));
            }
            let suffix = relative_inside(&p.relative_path, &j.target_directory)?;
            let rel = ArtifactRelativePath::new(p.relative_path.clone())?;
            verify_file(
                &checked_path(&backup, suffix)?,
                p.sha256.as_str(),
                p.byte_length,
            )?;
            target.pages.push(
                PageArtifact::new(
                    target.artifact.entry_id.clone(),
                    target.gallery.id,
                    SourcePageNumber::new(p.source_page_number)?,
                    rel,
                    PageArtifactState::Present,
                    Some(p.byte_length),
                )?
                .with_verification(
                    p.sha256.clone(),
                    p.storage_format,
                    p.source_revision.clone(),
                    "merge-undo",
                )?,
            );
        }
        if overlap_artifact_fingerprint(&target, profile).as_deref()
            != Some(&j.original_fingerprint)
        {
            return Err(invalid("백업의 전체 페이지 지문이 일치하지 않습니다."));
        }
        excluded.restore_then(&[j.source_gallery_id], || {
            let mut source = self.bundle(&j.source_entry_id)?;
            if overlap_artifact_fingerprint(&source, profile).as_ref() != Some(&source_identity)
                || source
                    .artifact
                    .relative_directory
                    .as_str()
                    .starts_with(".atsumi-excluded/")
            {
                return Err(invalid("제외된 판본의 원래 경로를 확인할 수 없습니다."));
            }
            verify_bundle(&source_root, &source)?;
            let mut rev = j.clone();
            rev.undo_of = Some(j.merge_id.clone());
            rev.merge_id = format!("merge-{}", Uuid::new_v4());
            rev.operation_directory = format!(".atsumi-page-merges/{}", rev.merge_id);
            rev.source_artifact_revision = source.artifact.revision;
            rev.target_artifact_revision = target.artifact.revision;
            rev.original_tree = before;
            rev.merged_tree.clear();
            rev.exclude_source = false;
            rev.automation = false;
            let operation = checked_path(root, &rev.operation_directory)?;
            self.claim(&rev)?;
            let result = (|| {
                create_private_directory(&operation)?;
                let staging = operation.join("merged");
                copy_tree(&backup, &staging)?;
                if tree_digest(&staging)? != j.original_tree {
                    return Err(invalid("백업 복사를 확인할 수 없습니다."));
                }
                write_manifest(&staging.join(&manifest_name), &target)?;
                let mut pending = None;
                if source.artifact.state == DownloadArtifactState::Incomplete {
                    let path = ArtifactRelativePath::new(format!(
                        "{}/manifest.json",
                        source.artifact.relative_directory
                    ))?;
                    let final_path = checked_path(&source_root, path.as_str())?;
                    if final_path.exists() {
                        return Err(invalid("원본 경로에 다른 파일 목록이 있습니다."));
                    }
                    source.artifact.state = DownloadArtifactState::Complete;
                    let now: String = self
                        .repository
                        .connection()?
                        .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
                            r.get(0)
                        })
                        .map_err(sql)?;
                    source.artifact = source.artifact.clone().with_manifest(
                        path,
                        ARTIFACT_MANIFEST_SCHEMA_VERSION,
                        env!("CARGO_PKG_VERSION"),
                        source.artifact.hash_profile_version,
                        now,
                    )?;
                    let staged = operation.join("source-manifest.json");
                    write_manifest(&staged, &source)?;
                    rev.undo_manifest = Some(digest_file(&staged)?);
                    pending = Some((staged, final_path));
                }
                rev.merged_tree = tree_digest(&staging)?;
                self.update_journal(&rev, "swapping")?;
                if tree_digest(&live)? != rev.original_tree {
                    return Err(invalid("복구 중 판본이 변경됐습니다."));
                }
                rename_no_replace(&live, &operation.join("original"))?;
                rename_no_replace(&staging, &live)?;
                if let Some((staged, final_path)) = pending {
                    rename_no_replace(&staged, &final_path)?;
                }
                verify_bundle(root, &target)?;
                verify_bundle(&source_root, &source)?;
                self.commit_undo(&rev, &j, &source, &target)
            })();
            if result.is_err() {
                self.rollback(&rev)?;
            }
            result
        })?;
        item.restored = true;
        item.available = false;
        Ok(item)
    }

    fn commit_undo(
        &self,
        rev: &Journal,
        j: &Journal,
        source: &ArtifactBundle,
        target: &ArtifactBundle,
    ) -> Result<(), ApplicationError> {
        let mut c = self.repository.connection()?;
        let t = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql)?;
        validate(&t, rev, &j.merge_id)?;
        if t.execute("UPDATE overlap_page_merges SET state='committing' WHERE merge_id=?1 AND state='swapping'",[&rev.merge_id]).map_err(sql)?!=1 {
            return Err(invalid("복구 잠금이 만료됐습니다."));
        }
        t.execute("CREATE TEMP TABLE undo_hashes AS SELECT * FROM duplicate_page_hashes WHERE entry_id=?1",[&j.target_entry_id]).map_err(sql)?;
        t.execute(
            "DELETE FROM download_pages WHERE entry_id=?1",
            [&j.target_entry_id],
        )
        .map_err(sql)?;
        for p in &j.original_pages {
            t.execute("INSERT INTO download_pages(entry_id,gallery_id,source_page_number,relative_path,state,byte_length,sha256,storage_format,source_revision,verified_at,excluded)
              VALUES(?1,?2,?3,?4,'present',?5,?6,?7,?8,strftime('%Y-%m-%dT%H:%M:%fZ','now'),0)",
              params![j.target_entry_id,j.target_gallery_id,p.source_page_number,p.relative_path,p.byte_length,p.sha256.as_str(),p.storage_format.as_str(),p.source_revision]).map_err(sql)?;
        }
        t.execute("INSERT OR IGNORE INTO duplicate_page_hashes
            (entry_id,gallery_id,source_page_number,profile_version,artifact_sha256,coarse_d_hash_hex,detail_d_hash_hex,p_hash_hex,mean_luma,std_dev,non_uniform_ratio,edge_density,width,height,low_information,computed_at)
            SELECT h.entry_id,h.gallery_id,p.source_page_number,h.profile_version,h.artifact_sha256,h.coarse_d_hash_hex,h.detail_d_hash_hex,h.p_hash_hex,h.mean_luma,h.std_dev,h.non_uniform_ratio,h.edge_density,h.width,h.height,h.low_information,h.computed_at
            FROM undo_hashes h JOIN download_pages p ON p.entry_id=h.entry_id AND p.sha256=h.artifact_sha256",[]).map_err(sql)?;
        t.execute_batch("DROP TABLE undo_hashes").map_err(sql)?;
        if !j.composition.is_empty() {
            // Pre-undo versions of the journal did not store the remote gallery
            // revision. Never invent a remote identifier for a restored album.
            let previous = j.previous_revision.as_deref().or_else(|| {
                j.original_pages
                    .first()?
                    .source_revision
                    .rsplit_once(':')
                    .map(|(head, _)| head)
                    .filter(|s| s.starts_with("local-composition:"))
            });
            t.execute("UPDATE galleries SET source_page_count=?2,source_revision=?3,revision=revision+1 WHERE gallery_id=?1",params![j.target_gallery_id,j.original_pages.len(),previous]).map_err(sql)?;
        }
        for b in [source, target] {
            let a = &b.artifact;
            let id = a.entry_id.as_str();
            if t.execute("UPDATE download_artifacts SET state='complete',revision=revision+1,expected_page_count=?2,manifest_relative_path=?3,manifest_schema_version=?4,writer_version=?5,hash_profile_version=?6,completed_at=?7 WHERE entry_id=?1 AND revision=?8",
                params![id,a.expected_page_count,a.manifest_relative_path.as_ref().map(|p|p.as_str()),a.manifest_schema_version,a.writer_version,a.hash_profile_version,a.completed_at,a.revision]).map_err(sql)?!=1{return Err(invalid("복구 대상의 파일 목록이 바뀌었습니다."));}
            if t.execute("UPDATE download_entries SET state='completed',progress=100,revision=revision+1,review_id=NULL,review_kind=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE entry_id=?1",[id]).map_err(sql)?!=1 ||
               t.execute("UPDATE download_jobs SET state='completed',revision=revision+1,completed_units=?2,total_units=?2,last_error_code=NULL,last_error_message=NULL,last_error_retryable=NULL,finished_at=COALESCE(finished_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE entry_id=?1",params![id,a.expected_page_count]).map_err(sql)?!=1{return Err(invalid("복구 도중 작업 상태가 바뀌었습니다."));}
            t.execute("UPDATE download_attempts SET outcome_state='completed',finished_at=COALESCE(finished_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')),error_code=NULL,error_message=NULL,error_retryable=NULL WHERE EXISTS(SELECT 1 FROM download_jobs w WHERE w.entry_id=?1 AND w.job_id=download_attempts.job_id AND w.attempt=download_attempts.attempt)",[id]).map_err(sql)?;
        }
        if t.execute(
            "DELETE FROM duplicate_hidden_galleries WHERE gallery_id=?1 AND decision_id=?2",
            params![j.source_gallery_id, j.merge_id],
        )
        .map_err(sql)?
            != 1
        {
            return Err(invalid("제외 이력이 바뀌었습니다."));
        }
        t.execute("UPDATE gallery_previews SET candidates_json='[]',algorithm_version=0,analysis_attempted_at=NULL,mode=CASE WHEN manual_source_page>?2 THEN 'automatic' ELSE mode END,manual_source_page=CASE WHEN manual_source_page>?2 THEN NULL ELSE manual_source_page END,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE gallery_id=?1",params![j.target_gallery_id,j.original_pages.len()]).map_err(sql)?;
        t.execute("UPDATE duplicate_candidates SET resolved=1,artifact_stale=1,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE (parent_entry_id=?1 OR candidate_entry_id=?1) AND resolved=0",[&j.target_entry_id]).map_err(sql)?;
        t.execute("UPDATE internal_duplicate_groups SET resolved=1,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE entry_id=?1 AND resolved=0",[&j.target_entry_id]).map_err(sql)?;
        t.execute("UPDATE internal_removal_plans SET state='cancelled',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE entry_id=?1 AND state='prepared'",[&j.target_entry_id]).map_err(sql)?;
        if t.execute("UPDATE overlap_page_merges SET state='rolled_back',journal_json=json_set(journal_json,'$.undone_by',?2),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE merge_id=?1 AND state='applied'",params![j.merge_id,rev.merge_id]).map_err(sql)?!=1{return Err(invalid("이미 복원된 병합입니다."));}
        t.execute("UPDATE overlap_page_merges SET state='rolled_back',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE merge_id=?1 AND state='committing'",[&rev.merge_id]).map_err(sql)?;
        t.commit().map_err(sql)?;
        Ok(())
    }
}
