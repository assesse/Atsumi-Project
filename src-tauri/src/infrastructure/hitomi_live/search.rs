use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    thread,
    time::Instant,
};

use uuid::Uuid;

use crate::{
    application::{
        AutoFindSource, AutoFindSourceRequest, AutoFindSourceResult, RepositoryError,
        SearchRepository,
    },
    domain::{
        neighborhood_page_slice, parse_gallery_id_range_token, plan_neighborhood_window,
        GalleryDetail, GalleryId, GalleryIdBounds, GalleryPage, GalleryPageDimension,
        GallerySummary, Language, NeighborhoodScope, NeighborhoodSearchRequest,
        NeighborhoodSearchSubmission, SearchRequest, SearchSort, SearchSubmission,
    },
    source::{
        hitomi::{
            galleries_index_file_url, galleries_index_version_url, gallery_index_term_key,
            parse_gallery_index_data, parse_gallery_index_node, parse_gallery_index_version,
            GalleryIndexLookup, GalleryIndexNode, HitomiGalleryMetadata, HitomiTagKind,
            GALLERIES_INDEX_MAX_DEPTH, GALLERIES_INDEX_NODE_BYTES,
        },
        SourceContractError, SourceErrorCode,
    },
    thumbnail::CancellationToken,
};

use super::{
    check_cancelled, http::ExpectedContent, http::HttpPriority, http::HttpRequest, unpoison,
    HitomiLiveAdapter, TimedValue, ID_BOUNDS_CACHE_TTL, NOZOMI_BOUNDARY_SAMPLE_BYTES,
    NOZOMI_RESPONSE_LIMIT,
};

const AUTO_FIND_CANDIDATE_LIMIT: u32 = 50_000;

pub(super) struct QueryCache {
    capacity: usize,
    values: HashMap<String, Arc<QuerySnapshot>>,
    order: VecDeque<String>,
}

impl QueryCache {
    pub(super) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            values: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn insert(&mut self, id: String, query: Arc<QuerySnapshot>) {
        self.values.insert(id.clone(), query);
        self.order.retain(|candidate| candidate != &id);
        self.order.push_back(id);
        while self.values.len() > self.capacity {
            if let Some(oldest) = self.order.pop_front() {
                self.values.remove(&oldest);
            }
        }
    }

    fn get(&mut self, id: &str) -> Option<Arc<QuerySnapshot>> {
        let value = Arc::clone(self.values.get(id)?);
        self.order.retain(|candidate| candidate != id);
        self.order.push_back(id.to_owned());
        Some(value)
    }

    pub(super) fn clear(&mut self) {
        self.values.clear();
        self.order.clear();
    }
}

struct QuerySnapshot {
    request: SearchRequest,
    source: Arc<QuerySequence>,
    filtered: Mutex<Option<(Vec<u64>, Arc<QuerySequence>)>>,
    random_access: bool,
    page_lead_offset: Option<usize>,
    anchor_id: Option<u64>,
}

struct QuerySequence {
    candidate_ids: Vec<u64>,
    progress: Mutex<QueryProgress>,
}

impl QuerySequence {
    fn new(candidate_ids: Vec<u64>) -> Self {
        Self { candidate_ids, progress: Mutex::new(QueryProgress::default()) }
    }
}

impl QuerySnapshot {
    fn sequence(&self, omitted_ids: &[u64]) -> Arc<QuerySequence> {
        if omitted_ids.is_empty() {
            return Arc::clone(&self.source);
        }
        let mut cached = unpoison(self.filtered.lock());
        if let Some((ids, sequence)) = cached.as_ref() {
            if ids == omitted_ids {
                return Arc::clone(sequence);
            }
        }
        // Apply local visibility to the original ordered IDs before requesting metadata.
        let ids = self.source.candidate_ids.iter().copied()
            .filter(|id| omitted_ids.binary_search(id).is_err()).collect();
        let sequence = Arc::new(QuerySequence::new(ids));
        *cached = Some((omitted_ids.to_vec(), Arc::clone(&sequence)));
        sequence
    }
}

#[derive(Default)]
struct QueryProgress {
    cursor: usize,
    matches: Vec<GallerySummary>,
}

#[derive(Debug, Clone)]
struct TitleTerm {
    value: String,
    negative: bool,
}

impl HitomiLiveAdapter {
    fn build_query_snapshot(
        &self,
        request: &SearchRequest,
    ) -> Result<Arc<QuerySnapshot>, SourceContractError> {
        let direct_gallery_id = direct_gallery_id(request);
        let languages = requested_languages(request);
        let mut ordered = match direct_gallery_id {
            Some(gallery_id) => vec![gallery_id],
            None => self.order_ids(request.sort, &languages)?,
        };
        let language_ids = ordered.iter().copied().collect::<HashSet<_>>();
        let mut structured = Vec::new();
        let mut id_ranges = Vec::new();
        let mut title_terms = Vec::new();

        for value in &request.include_tags {
            structured.push((tag_nozomi_path(value), false));
        }
        for value in &request.exclude_tags {
            structured.push((tag_nozomi_path(value), true));
        }
        for raw_token in request
            .text
            .split_whitespace()
            .filter(|_| direct_gallery_id.is_none())
        {
            if let Some(filter) = parse_gallery_id_range_token(raw_token) {
                id_ranges.push(filter);
                continue;
            }
            let (negative, token) = raw_token
                .strip_prefix('-')
                .map_or((false, raw_token), |value| (true, value));
            if token.is_empty() {
                continue;
            }
            if let Some(path) = prefixed_nozomi_path(token) {
                structured.push((Some(path), negative));
            } else {
                title_terms.extend(normalize_text(token).split_whitespace().map(|value| {
                    TitleTerm {
                        value: value.to_owned(),
                        negative,
                    }
                }));
            }
        }

        // The selected-language order is canonical for paging. Structured
        // indexes and ID ranges only remove IDs from that order, so
        // recent/popular rank stays stable and older ranges escape truncation.
        ordered.retain(|id| language_ids.contains(id));
        if !id_ranges.is_empty() {
            ordered.retain(|&id| id_ranges.iter().all(|filter| filter.matches(id)));
        }
        for (path, negative) in structured {
            let Some(path) = path else {
                continue;
            };
            let ids = self
                .fetch_optional_nozomi_path(&path)?
                .into_iter()
                .collect::<HashSet<_>>();
            if negative {
                ordered.retain(|id| !ids.contains(id));
            } else {
                ordered.retain(|id| ids.contains(id));
            }
        }
        if !ordered.is_empty() && !title_terms.is_empty() {
            let version = self.fetch_galleries_index_version()?;
            let mut node_cache = HashMap::new();
            for term in title_terms {
                let ids = self
                    .fetch_title_index_ids(&version, &term.value, &mut node_cache)?
                    .into_iter()
                    .collect::<HashSet<_>>();
                if term.negative {
                    ordered.retain(|id| !ids.contains(id));
                } else {
                    ordered.retain(|id| ids.contains(id));
                }
                if ordered.is_empty() {
                    break;
                }
            }
        }

        ordered.dedup();
        if request.sort == SearchSort::Random {
            // Keep paging stable inside one query snapshot while giving every new
            // random search an independent ordering across the full source index.
            // The previous fixed rank made a "random" first page repeat forever.
            let uuid = Uuid::new_v4().as_u128();
            let seed = uuid as u64 ^ (uuid >> 64) as u64;
            ordered.sort_by_key(|id| stable_random_rank(*id ^ seed));
        }
        ordered.truncate(self.config.max_candidate_ids);

        Ok(Arc::new(QuerySnapshot {
            request: request.clone(),
            source: Arc::new(QuerySequence::new(ordered)),
            filtered: Mutex::new(None),
            random_access: false,
            page_lead_offset: None,
            anchor_id: None,
        }))
    }

    fn fetch_galleries_index_version(&self) -> Result<String, SourceContractError> {
        let payload = self.transport.execute(HttpRequest {
            url: galleries_index_version_url(),
            expected: ExpectedContent::Index,
            max_bytes: 128,
            range: None,
            priority: HttpPriority::Critical,
            cancellation: None,
        })?;
        parse_gallery_index_version(&payload.bytes)
    }

    fn fetch_title_index_ids(
        &self,
        version: &str,
        term: &str,
        node_cache: &mut HashMap<u64, GalleryIndexNode>,
    ) -> Result<Vec<u64>, SourceContractError> {
        let index_url = galleries_index_file_url(version, "index")?;
        let data_url = galleries_index_file_url(version, "data")?;
        let key = gallery_index_term_key(term);
        let mut address = 0_u64;
        let mut visited = HashSet::new();

        for _ in 0..GALLERIES_INDEX_MAX_DEPTH {
            if !visited.insert(address) {
                return Err(SourceContractError::invalid_data(
                    "galleries index",
                    format!("B-tree traversal revisited node address {address}"),
                ));
            }
            let node = if let Some(node) = node_cache.get(&address) {
                node.clone()
            } else {
                let end_inclusive = address
                    .checked_add(GALLERIES_INDEX_NODE_BYTES - 1)
                    .ok_or_else(|| {
                        SourceContractError::invalid_data(
                            "galleries index node",
                            "byte range overflows u64",
                        )
                    })?;
                let payload = self.transport.execute(HttpRequest {
                    url: index_url.clone(),
                    expected: ExpectedContent::Index,
                    max_bytes: GALLERIES_INDEX_NODE_BYTES as usize,
                    range: Some(format!("bytes={address}-{end_inclusive}")),
                    priority: HttpPriority::Critical,
                    cancellation: None,
                })?;
                let node = parse_gallery_index_node(&payload.bytes)?;
                node_cache.insert(address, node.clone());
                node
            };

            match node.lookup(&key)? {
                GalleryIndexLookup::Missing => return Ok(Vec::new()),
                GalleryIndexLookup::Child(child) => address = child,
                GalleryIndexLookup::Match(range) => {
                    let byte_length = range.length as usize;
                    if byte_length > NOZOMI_RESPONSE_LIMIT {
                        return Err(SourceContractError::invalid_data(
                            "galleries index data",
                            format!(
                                "declared payload exceeds the {NOZOMI_RESPONSE_LIMIT}-byte limit"
                            ),
                        ));
                    }
                    let payload = self.transport.execute(HttpRequest {
                        url: data_url,
                        expected: ExpectedContent::Index,
                        max_bytes: byte_length,
                        range: Some(range.header_value()?),
                        priority: HttpPriority::Critical,
                        cancellation: None,
                    })?;
                    if payload.bytes.len() != byte_length {
                        return Err(SourceContractError::invalid_data(
                            "galleries index data",
                            format!(
                                "expected {byte_length} ranged bytes, got {}",
                                payload.bytes.len()
                            ),
                        ));
                    }
                    return parse_gallery_index_data(&payload.bytes);
                }
            }
        }

        Err(SourceContractError::invalid_data(
            "galleries index",
            format!("B-tree traversal exceeded {GALLERIES_INDEX_MAX_DEPTH} nodes"),
        ))
    }

    fn order_ids(
        &self,
        sort: SearchSort,
        languages: &[Language],
    ) -> Result<Vec<u64>, SourceContractError> {
        let popular_key = match sort {
            SearchSort::PopularToday => Some("today"),
            SearchSort::PopularWeek => Some("week"),
            SearchSort::PopularMonth => Some("month"),
            SearchSort::PopularYear => Some("year"),
            SearchSort::Recent | SearchSort::Random => None,
        };
        let mut ids = Vec::new();
        for language in languages {
            let path = popular_key.map_or_else(
                || format!("n/index-{}.nozomi", language_slug(*language)),
                |key| format!("n/popular/{key}-{}.nozomi", language_slug(*language)),
            );
            ids.extend(self.fetch_optional_nozomi_path(&path)?);
        }
        if popular_key.is_none() {
            ids.sort_unstable_by(|left, right| right.cmp(left));
        }
        let mut seen = HashSet::new();
        ids.retain(|id| seen.insert(*id));
        if popular_key.is_none() {
            let mut key = languages.to_vec();
            key.sort_unstable();
            key.dedup();
            let bounds = ids
                .first()
                .zip(ids.last())
                .map(|(&max_id, &min_id)| GalleryIdBounds { min_id, max_id });
            unpoison(self.id_bounds_cache.lock()).insert(
                key,
                TimedValue {
                    inserted: Instant::now(),
                    value: bounds,
                },
            );
        }
        Ok(ids)
    }

    fn query_page(
        &self,
        snapshot: &QuerySnapshot,
        page: u32,
    ) -> Result<GalleryPage, SourceContractError> {
        self.query_page_with_cancellation(snapshot, page, &[], None, None)
    }

    fn query_page_with_cancellation(
        &self,
        snapshot: &QuerySnapshot,
        page: u32,
        omitted_ids: &[u64],
        requested_page_size: Option<u32>,
        cancellation: Option<&CancellationToken>,
    ) -> Result<GalleryPage, SourceContractError> {
        if page == 0 {
            return Err(SourceContractError::validation("page", "must be one-based"));
        }
        if let Some(cancellation) = cancellation {
            check_cancelled(cancellation)?;
        }
        let page_size = requested_page_size.unwrap_or(snapshot.request.page_size) as usize;
        if snapshot.random_access {
            // Neighborhood queries always pin the anchor gallery while
            // honoring omitted_ids for all surrounding neighbors.
            let filtered_storage: Vec<u64>;
            let candidate_ids: &[u64] = if omitted_ids.is_empty() {
                &snapshot.source.candidate_ids
            } else {
                let pinned = snapshot.anchor_id;
                filtered_storage = snapshot
                    .source
                    .candidate_ids
                    .iter()
                    .copied()
                    .filter(|id| pinned == Some(*id) || omitted_ids.binary_search(id).is_err())
                    .collect();
                &filtered_storage
            };
            let (start, end, total_pages) = neighborhood_page_slice(
                candidate_ids.len(),
                page,
                page_size,
                snapshot.page_lead_offset,
            );
            let slice = &candidate_ids[start..end];
            let mut items = Vec::with_capacity(slice.len());
            for batch in slice.chunks(5) {
                if let Some(cancellation) = cancellation {
                    check_cancelled(cancellation)?;
                }
                let batch_results = thread::scope(|scope| {
                    let handles = batch
                        .iter()
                        .enumerate()
                        .map(|(offset, &id)| {
                            let rank = start + items.len() + offset;
                            scope.spawn(move || {
                                (
                                    rank,
                                    self.fetch_metadata_and_cache_summary(id, cancellation),
                                )
                            })
                        })
                        .collect::<Vec<_>>();
                    handles
                        .into_iter()
                        .map(|handle| {
                            handle.join().unwrap_or_else(|_| {
                                (
                                    0,
                                    Err(SourceContractError::protocol(
                                        "Hitomi neighborhood metadata worker panicked",
                                    )),
                                )
                            })
                        })
                        .collect::<Vec<_>>()
                });
                for (rank, result) in batch_results {
                    match result {
                        Ok(metadata) => {
                            if let Some(cancellation) = cancellation {
                                check_cancelled(cancellation)?;
                            }
                            items.push(gallery_summary(&metadata, snapshot.request.sort, rank)?);
                        }
                        Err(error) if error.code == SourceErrorCode::NotFound => {}
                        Err(error) => return Err(error),
                    }
                }
            }
            return Ok(GalleryPage {
                page,
                total_pages,
                items,
            });
        }
        let wanted = page as usize * page_size;
        let sequence = snapshot.sequence(omitted_ids);
        let mut progress = unpoison(sequence.progress.lock());
        while progress.matches.len() < wanted && progress.cursor < sequence.candidate_ids.len() {
            if let Some(cancellation) = cancellation {
                check_cancelled(cancellation)?;
            }
            let rank = progress.cursor;
            let id = sequence.candidate_ids[rank];
            match self.fetch_metadata_and_cache_summary(id, cancellation) {
                Ok(metadata) => {
                    if let Some(cancellation) = cancellation {
                        check_cancelled(cancellation)?;
                    }
                    progress
                        .matches
                        .push(gallery_summary(&metadata, snapshot.request.sort, rank)?);
                    progress.cursor += 1;
                }
                Err(error) if error.code == SourceErrorCode::NotFound => {
                    progress.cursor += 1;
                }
                Err(error) => return Err(error),
            }
        }

        let complete = progress.cursor == sequence.candidate_ids.len();
        let total_items = if complete {
            progress.matches.len()
        } else {
            sequence.candidate_ids.len()
        };
        let total_pages = if total_items == 0 {
            0
        } else {
            total_items.div_ceil(page_size) as u32
        };
        let start = (page as usize - 1).saturating_mul(page_size);
        let items = progress
            .matches
            .iter()
            .skip(start)
            .take(page_size)
            .cloned()
            .collect();
        Ok(GalleryPage {
            page,
            total_pages,
            items,
        })
    }
}

impl SearchRepository for HitomiLiveAdapter {
    fn search_submit(&self, request: &SearchRequest) -> Result<SearchSubmission, RepositoryError> {
        self.search_submit_visible(request, &[])
    }

    fn search_submit_visible(&self, request: &SearchRequest, omitted_ids: &[u64]) -> Result<SearchSubmission, RepositoryError> {
        let snapshot = self.build_query_snapshot(request)?;
        let first_page = self.query_page_with_cancellation(&snapshot, 1, omitted_ids, None, None)?;
        let query_id = format!("hitomi-{}", Uuid::new_v4());
        unpoison(self.queries.lock()).insert(query_id.clone(), snapshot);
        Ok(SearchSubmission {
            query_id,
            first_page,
        })
    }

    fn search_page_get(
        &self,
        query_id: &str,
        page: u32,
    ) -> Result<Option<GalleryPage>, RepositoryError> {
        let snapshot = unpoison(self.queries.lock()).get(query_id);
        snapshot
            .map(|snapshot| {
                self.query_page(&snapshot, page)
                    .map_err(RepositoryError::Source)
            })
            .transpose()
    }

    fn search_page_get_cancellable(
        &self,
        query_id: &str,
        page: u32,
        omitted_ids: &[u64],
        page_size: Option<u32>,
        cancellation: &CancellationToken,
    ) -> Result<Option<GalleryPage>, RepositoryError> {
        check_cancelled(cancellation)?;
        let snapshot = unpoison(self.queries.lock()).get(query_id);
        snapshot
            .map(|snapshot| {
                self.query_page_with_cancellation(&snapshot, page, omitted_ids, page_size, Some(cancellation))
                    .map_err(RepositoryError::Source)
            })
            .transpose()
    }

    fn gallery_summary_get(
        &self,
        gallery_id: GalleryId,
    ) -> Result<Option<GallerySummary>, RepositoryError> {
        if let Some(summary) = self.cached_summary(gallery_id) {
            return Ok(Some(summary));
        }
        let id = u64::try_from(gallery_id.get())
            .map_err(|_| SourceContractError::validation("galleryId", "must be positive"))?;
        let metadata = match self.fetch_metadata_and_cache_summary(id, None) {
            Ok(metadata) => metadata,
            Err(error) if error.code == SourceErrorCode::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        Ok(Some(gallery_summary(&metadata, SearchSort::Recent, 0)?))
    }

    fn gallery_detail_get(&self, gallery_id: GalleryId) -> Result<Option<GalleryDetail>, RepositoryError> {
        self.detail_with_related(gallery_id, true)
    }
    fn gallery_detail_main_get(&self, gallery_id: GalleryId) -> Result<Option<GalleryDetail>, RepositoryError> {
        self.detail_with_related(gallery_id, false)
    }

    fn search_id_bounds(
        &self,
        languages: &[Language],
    ) -> Result<Option<GalleryIdBounds>, RepositoryError> {
        let mut key = if languages.is_empty() {
            vec![Language::Korean]
        } else {
            languages.to_vec()
        };
        key.sort_unstable();
        key.dedup();
        if let Some(cached) = unpoison(self.id_bounds_cache.lock())
            .get(&key)
            .filter(|entry| entry.inserted.elapsed() < ID_BOUNDS_CACHE_TTL)
        {
            return Ok(cached.value);
        }

        let head_range = format!("bytes=0-{}", NOZOMI_BOUNDARY_SAMPLE_BYTES - 1);
        let tail_range = format!("bytes=-{NOZOMI_BOUNDARY_SAMPLE_BYTES}");
        let paths = key
            .iter()
            .map(|language| format!("n/index-{}.nozomi", language_slug(*language)))
            .collect::<Vec<_>>();
        let sampled = thread::scope(|scope| {
            let mut handles = Vec::with_capacity(paths.len() * 2);
            for path in &paths {
                let head = head_range.as_str();
                let tail = tail_range.as_str();
                handles.push(scope.spawn(move || self.fetch_nozomi_boundary_ids(path, head)));
                handles.push(scope.spawn(move || self.fetch_nozomi_boundary_ids(path, tail)));
            }
            handles
                .into_iter()
                .map(|handle| {
                    handle.join().unwrap_or_else(|_| {
                        Err(SourceContractError::protocol(
                            "Hitomi ID bounds worker panicked",
                        ))
                    })
                })
                .collect::<Vec<_>>()
        });

        let mut min_id: Option<u64> = None;
        let mut max_id: Option<u64> = None;
        for result in sampled {
            for id in result? {
                min_id = Some(min_id.map_or(id, |current| current.min(id)));
                max_id = Some(max_id.map_or(id, |current| current.max(id)));
            }
        }
        let bounds = min_id
            .zip(max_id)
            .map(|(min_id, max_id)| GalleryIdBounds { min_id, max_id });
        unpoison(self.id_bounds_cache.lock()).insert(
            key,
            TimedValue {
                inserted: Instant::now(),
                value: bounds,
            },
        );
        Ok(bounds)
    }

    fn search_neighborhood(
        &self,
        request: &NeighborhoodSearchRequest,
        omitted_ids: &[u64],
    ) -> Result<NeighborhoodSearchSubmission, RepositoryError> {
        let languages = if request.languages.is_empty() {
            vec![Language::Korean]
        } else {
            request.languages.clone()
        };
        let mut ordered = match request.scope {
            NeighborhoodScope::AllLanguages => {
                self.fetch_cached_nozomi_index("index-all.nozomi")?.to_vec()
            }
            NeighborhoodScope::SelectedLanguages => {
                let mut combined = Vec::new();
                for language in &languages {
                    let path = format!("n/index-{}.nozomi", language_slug(*language));
                    combined.extend_from_slice(&self.fetch_cached_nozomi_index(&path)?);
                }
                combined
            }
        };
        ordered.sort_unstable_by(|left, right| right.cmp(left));
        ordered.dedup();
        let anchor_id = request.anchor_id.get() as u64;
        if !omitted_ids.is_empty() {
            ordered.retain(|&id| id == anchor_id || omitted_ids.binary_search(&id).is_err());
        }

        let page_size = request.page_size as usize;
        let max_pages_each_side = (self.config.max_candidate_ids / page_size.max(1) / 2).clamp(1, 50);
        let plan = plan_neighborhood_window(
            &ordered,
            anchor_id,
            page_size,
            max_pages_each_side,
        );
        let snapshot = Arc::new(QuerySnapshot {
            request: SearchRequest {
                text: String::new(),
                include_tags: Vec::new(),
                exclude_tags: Vec::new(),
                languages,
                sort: SearchSort::Recent,
                page_size: request.page_size,
            },
            source: Arc::new(QuerySequence::new(plan.ids)),
            filtered: Mutex::new(None),
            random_access: true,
            page_lead_offset: plan.page_lead_offset,
            anchor_id: Some(anchor_id),
        });
        let first_page = self.query_page_with_cancellation(
            &snapshot,
            plan.anchor_page,
            omitted_ids,
            None,
            None,
        )?;
        let query_id = format!("hitomi-nb-{}", Uuid::new_v4());
        unpoison(self.queries.lock()).insert(query_id.clone(), snapshot);
        Ok(NeighborhoodSearchSubmission {
            query_id,
            anchor_id: request.anchor_id,
            anchor_page: plan.anchor_page,
            first_page,
        })
    }
}

impl AutoFindSource for HitomiLiveAdapter {
    fn auto_find_language_ids(
        &self,
        languages: &[Language],
        cancellation: &CancellationToken,
    ) -> Result<Option<std::sync::Arc<HashSet<u64>>>, RepositoryError> {
        let mut ids = HashSet::new();
        for &language in languages {
            check_auto_find_cancelled(cancellation)?;
            let path = format!("n/index-{}.nozomi", language_slug(language));
            ids.extend(self.fetch_optional_nozomi_path_with_cancellation(&path, cancellation)?);
        }
        Ok(Some(std::sync::Arc::new(ids)))
    }

    fn auto_find_artist_plan(
        &self,
        request: &AutoFindSourceRequest,
        cancellation: &CancellationToken,
    ) -> Result<AutoFindSourceResult, RepositoryError> {
        if !matches!(
            request.namespace,
            crate::domain::FavoriteNamespace::Artist | crate::domain::FavoriteNamespace::Group
        ) {
            return Err(SourceContractError::validation(
                "namespace",
                "Auto Find supports artists and groups",
            )
            .into());
        }
        let artist_path = prefixed_nozomi_path(&format!(
            "{}:{}",
            request.namespace.as_str(),
            request.artist
        ))
        .ok_or_else(|| SourceContractError::validation("artist", "must not be empty"))?;
        // Build the complete ID set first. Gallery metadata is deliberately
        // fetched only after language, artist and history constraints apply.
        let artist_ids = self
            .fetch_optional_nozomi_path_with_cancellation(&artist_path, cancellation)?
            .into_iter()
            .collect::<HashSet<_>>();
        let languages = if request.languages.is_empty() {
            vec![Language::Korean]
        } else {
            request.languages.clone()
        };
        let retain_cutoff = request.retain_after_gallery_id.map(|id| id.get() as u64);
        let incremental_cutoff = request.newer_than_gallery_id.map(|id| id.get() as u64);
        let language_ids = match &request.language_ids {
            Some(ids) => std::sync::Arc::clone(ids),
            None => self
                .auto_find_language_ids(&languages, cancellation)?
                .unwrap_or_default(),
        };
        let mut ids = artist_ids
            .into_iter()
            .filter(|id| language_ids.contains(id))
            .collect::<Vec<_>>();
        ids.sort_unstable_by(|left, right| right.cmp(left));
        let latest_available_gallery_id = ids
            .first()
            .copied()
            .map(|id| {
                i64::try_from(id).map_err(|_| {
                    SourceContractError::invalid_data(
                        "gallery ID",
                        "does not fit the application domain",
                    )
                })
            })
            .transpose()?
            .map(GalleryId::new)
            .transpose()
            .map_err(|error| SourceContractError::invalid_data("gallery ID", error.to_string()))?;
        let all_language_ids = ids
            .iter()
            .copied()
            .map(|id| {
                let id = i64::try_from(id).map_err(|_| {
                    SourceContractError::invalid_data(
                        "gallery ID",
                        "does not fit the application domain",
                    )
                })?;
                GalleryId::new(id).map_err(|error| {
                    SourceContractError::invalid_data("gallery ID", error.to_string())
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        ids.retain(|id| retain_cutoff.is_none_or(|minimum| *id > minimum));
        let matching_ids = ids
            .iter()
            .copied()
            .map(|id| {
                let id = i64::try_from(id).map_err(|_| {
                    SourceContractError::invalid_data(
                        "gallery ID",
                        "does not fit the application domain",
                    )
                })?;
                GalleryId::new(id).map_err(|error| {
                    SourceContractError::invalid_data("gallery ID", error.to_string())
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        ids.retain(|id| {
            incremental_cutoff.is_none_or(|minimum| *id > minimum)
                || request
                    .history_expansion_ceiling
                    .is_some_and(|ceiling| *id <= ceiling.get() as u64)
        });
        let eligible_count = u32::try_from(ids.len()).unwrap_or(u32::MAX);
        let bounded_limit = request.candidate_limit.min(AUTO_FIND_CANDIDATE_LIMIT);
        let limit = usize::try_from(bounded_limit).unwrap_or(usize::MAX);
        let truncated_reason =
            (ids.len() > limit).then_some("candidate_limit_after_cutoff".to_owned());
        ids.truncate(limit);

        Ok(AutoFindSourceResult {
            candidate_ids: ids
                .into_iter()
                .map(|id| {
                    let id = i64::try_from(id).map_err(|_| {
                        SourceContractError::invalid_data(
                            "gallery ID",
                            "does not fit the application domain",
                        )
                    })?;
                    GalleryId::new(id).map_err(|error| {
                        SourceContractError::invalid_data("gallery ID", error.to_string())
                    })
                })
                .collect::<Result<Vec<_>, _>>()?,
            matching_ids,
            all_language_ids,
            latest_available_gallery_id,
            eligible_count,
            limit: bounded_limit,
            truncated_reason,
        })
    }

    fn auto_find_gallery_summary(
        &self,
        gallery_id: GalleryId,
        cancellation: &CancellationToken,
    ) -> Result<Option<GallerySummary>, RepositoryError> {
        check_auto_find_cancelled(cancellation)?;
        let source_id = u64::try_from(gallery_id.get())
            .map_err(|_| SourceContractError::validation("galleryId", "must be positive"))?;
        match self.fetch_metadata_and_cache_summary(source_id, Some(cancellation)) {
            Ok(metadata) => {
                check_auto_find_cancelled(cancellation)?;
                Ok(Some(gallery_summary(&metadata, SearchSort::Recent, 0)?))
            }
            Err(error) if error.code == SourceErrorCode::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }
}

fn direct_gallery_id(request: &SearchRequest) -> Option<u64> {
    let text = request.text.trim();
    (text.len() == 7 && text.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

fn check_auto_find_cancelled(cancellation: &CancellationToken) -> Result<(), SourceContractError> {
    if cancellation.is_cancelled() {
        Err(SourceContractError::cancelled())
    } else {
        Ok(())
    }
}

fn requested_languages(request: &SearchRequest) -> Vec<Language> {
    if request.languages.is_empty() {
        vec![Language::Korean]
    } else {
        request.languages.clone()
    }
}

fn language_slug(language: Language) -> &'static str {
    match language {
        Language::Korean => "korean",
        Language::Japanese => "japanese",
        Language::Chinese => "chinese",
        Language::English => "english",
    }
}

pub(super) fn tag_nozomi_path(value: &str) -> Option<String> {
    let value = value.trim();
    if let Some((kind, name)) = value.split_once(':') {
        let kind = kind.trim().to_ascii_lowercase();
        if matches!(kind.as_str(), "female" | "male") {
            return Some(format!(
                "n/tag/{kind}%3A{}-all.nozomi",
                percent_encode(&normalize_text(name))
            ));
        }
    }
    let normalized = normalize_text(value);
    (!normalized.is_empty()).then(|| format!("n/tag/{}-all.nozomi", percent_encode(&normalized)))
}

pub(super) fn prefixed_nozomi_path(value: &str) -> Option<String> {
    let (prefix, name) = value.split_once(':')?;
    let prefix = prefix.trim().to_ascii_lowercase();
    let name = percent_encode(&normalize_text(name));
    if name.is_empty() {
        return None;
    }
    match prefix.as_str() {
        "female" | "male" => Some(format!("n/tag/{prefix}%3A{name}-all.nozomi")),
        "tag" => Some(format!("n/tag/{name}-all.nozomi")),
        "artist" => Some(format!("n/artist/{name}-all.nozomi")),
        "group" => Some(format!("n/group/{name}-all.nozomi")),
        "series" => Some(format!("n/series/{name}-all.nozomi")),
        "character" => Some(format!("n/character/{name}-all.nozomi")),
        _ => None,
    }
}

fn normalize_text(value: &str) -> String {
    value
        .trim()
        .to_lowercase()
        .replace("\\_", "_")
        .replace('_', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn percent_encode(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        let character = byte as char;
        if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.' | '~') {
            encoded.push(character);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

pub(super) fn gallery_summary(
    metadata: &HitomiGalleryMetadata,
    sort: SearchSort,
    rank: usize,
) -> Result<GallerySummary, SourceContractError> {
    let id_value = i64::try_from(metadata.id).map_err(|_| {
        SourceContractError::invalid_data("gallery ID", "does not fit the application domain")
    })?;
    let id = GalleryId::new(id_value)
        .map_err(|error| SourceContractError::invalid_data("gallery ID", error.to_string()))?;
    let cover = metadata.pages.first();
    let popularity = if matches!(
        sort,
        SearchSort::PopularToday
            | SearchSort::PopularWeek
            | SearchSort::PopularMonth
            | SearchSort::PopularYear
    ) {
        u32::MAX.saturating_sub(rank as u32)
    } else {
        0
    };
    Ok(GallerySummary {
        id,
        title: metadata.title.clone(),
        artist: metadata
            .artists
            .first()
            .cloned()
            .unwrap_or_else(|| "Unknown artist".to_owned()),
        artists: metadata.artists.clone(),
        group: metadata.groups.first().cloned(),
        series: metadata.series.clone(),
        characters: metadata.characters.clone(),
        pages: metadata.pages.len() as u32,
        language: domain_language(metadata.language.as_deref()),
        tags: metadata
            .tags
            .iter()
            .map(|tag| {
                let name = normalize_text(&tag.name).replace(' ', "_");
                match tag.kind {
                    HitomiTagKind::Female => format!("female:{name}"),
                    HitomiTagKind::Male => format!("male:{name}"),
                    HitomiTagKind::General => name,
                }
            })
            .collect(),
        published_rank: published_rank(metadata.published_at.as_deref()),
        popularity,
        thumbnail_key: cover.map(|page| page.source_revision.to_string()),
        thumbnail_width: cover.and_then(|page| page.width).unwrap_or(512),
        thumbnail_height: cover.and_then(|page| page.height).unwrap_or(512),
    })
}

fn domain_language(value: Option<&str>) -> Language {
    match value
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "japanese" => Language::Japanese,
        "chinese" => Language::Chinese,
        "english" => Language::English,
        _ => Language::Korean,
    }
}

fn published_rank(value: Option<&str>) -> u32 {
    let digits: String = value
        .unwrap_or_default()
        .chars()
        .filter(char::is_ascii_digit)
        .take(8)
        .collect();
    digits.parse().unwrap_or_default()
}

fn stable_random_rank(id: u64) -> u64 {
    let mut value = id ^ 0x9e37_79b9_7f4a_7c15;
    value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    value ^ (value >> 31)
}

impl HitomiLiveAdapter {
    fn detail_with_related(
        &self,
        gallery_id: GalleryId,
        include_related: bool,
    ) -> Result<Option<GalleryDetail>, RepositoryError> {
        let id = u64::try_from(gallery_id.get())
            .map_err(|_| SourceContractError::validation("galleryId", "must be positive"))?;
        let metadata = match self.fetch_metadata_and_cache_summary(id, None) {
            Ok(metadata) => metadata,
            Err(error) if error.code == SourceErrorCode::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let summary = gallery_summary(&metadata, SearchSort::Recent, 0)?;
        let mut related = Vec::new();
        for related_id in metadata
            .related_gallery_ids
            .iter()
            .copied()
            .filter(|related_id| *related_id != id)
            .take(if include_related { self.config.related_gallery_limit } else { 0 })
        {
            match self.fetch_metadata(related_id) {
                Ok(metadata) => related.push(gallery_summary(&metadata, SearchSort::Recent, 0)?),
                Err(error) if error.code == SourceErrorCode::NotFound => {}
                Err(error) => {
                    // Related galleries are supplemental. A transient or
                    // malformed related item must not withhold the main
                    // gallery's page dimensions and leave Detail loading
                    // forever. Keep diagnostics sanitized to IDs and code.
                    tracing::debug!(
                        gallery_id = id,
                        related_gallery_id = related_id,
                        code = ?error.code,
                        "skipping unavailable related gallery metadata"
                    );
                }
            }
        }
        let mut known_pages = HashSet::new();
        let page_dimensions = metadata
            .pages
            .iter()
            .filter_map(|page| {
                (page.source_page > 0 && known_pages.insert(page.source_page)).then_some(
                    GalleryPageDimension {
                        source_page: page.source_page,
                        width: page.width.filter(|value| *value > 0),
                        height: page.height.filter(|value| *value > 0),
                    },
                )
            })
            .collect();
        Ok(Some(GalleryDetail {
            summary,
            related,
            page_dimensions,
        }))
    }
}
