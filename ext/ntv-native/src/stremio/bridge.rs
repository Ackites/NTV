//! Douban -> IMDb cached bridge resolver.
//!
//! Resolves a media entry (`title`, `originalTitle`, `aliases`, `year`, `kind`) to a canonical
//! IMDb ID (`tt...`) with strict title/year scoring and ambiguity rejection:
//! 1. Process-wide bounded LRU cache (30-day positive TTL, 24-hour negative TTL; transient
//!    network failures and cancellations are never negatively cached).
//! 2. Cinemeta catalog search (`https://v3-cinemeta.strem.io/catalog/{movie|series}/top/search=`).
//! 3. Optional TMDB `/search/{movie|tv}` + `/external_ids` fallback when `tmdbToken` is supplied.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use serde::Deserialize;

use super::{
    client::{ClientError, MAX_RESOURCE_BYTES, StremioClient, TIMEOUT_CATALOG_META},
    mapper::{extract_year_from_str, is_imdb_id, parse_catalog_page},
    types::StremioImdbResolveRequest,
    url::encode_rfc3986,
};
use crate::{domain::MediaKind, infrastructure::script::cancel::CancelToken};

const CINEMETA_BASE: &str = "https://v3-cinemeta.strem.io";
const TMDB_API_BASE: &str = "https://api.themoviedb.org/3";

const MAX_CACHE_ENTRIES: usize = 512;
const POSITIVE_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const NEGATIVE_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// Minimum score required to accept an IMDb match without human disambiguation.
const MIN_ACCEPT_SCORE: u32 = 75;
/// Early-exit threshold when a Cinemeta query yields a high-confidence match (exact title + year).
const HIGH_CONFIDENCE_SCORE: u32 = 90;
/// Minimum lead over the runner-up candidate required to avoid ambiguous guesses.
const AMBIGUITY_MARGIN: u32 = 10;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    kind: u8,
    title: String,
    original_title: String,
    year: Option<u32>,
}

#[derive(Clone)]
struct CacheEntry {
    imdb_id: Option<String>,
    tried_tmdb: bool,
    expires_at: Instant,
    used: u64,
}

struct BridgeCacheState {
    entries: HashMap<CacheKey, CacheEntry>,
    tick: u64,
}

impl BridgeCacheState {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            tick: 0,
        }
    }

    fn get(&mut self, key: &CacheKey, has_tmdb: bool, now: Instant) -> Option<Option<String>> {
        let entry = self.entries.get(key)?;
        if now >= entry.expires_at {
            self.entries.remove(key);
            return None;
        }
        // A positive hit is always valid; a negative miss without TMDB must not block a lookup
        // that now supplies a TMDB token.
        if entry.imdb_id.is_none() && has_tmdb && !entry.tried_tmdb {
            return None;
        }
        self.tick += 1;
        let entry = self.entries.get_mut(key)?;
        entry.used = self.tick;
        Some(entry.imdb_id.clone())
    }

    fn put(&mut self, key: CacheKey, imdb_id: Option<String>, tried_tmdb: bool, now: Instant) {
        if self.entries.len() >= MAX_CACHE_ENTRIES && !self.entries.contains_key(&key) {
            self.evict_one(now);
        }
        self.tick += 1;
        let ttl = if imdb_id.is_some() {
            POSITIVE_TTL
        } else {
            NEGATIVE_TTL
        };
        self.entries.insert(
            key,
            CacheEntry {
                imdb_id,
                tried_tmdb,
                expires_at: now + ttl,
                used: self.tick,
            },
        );
    }

    fn evict_one(&mut self, now: Instant) {
        self.entries.retain(|_, e| now < e.expires_at);
        if self.entries.len() < MAX_CACHE_ENTRIES {
            return;
        }
        if let Some(oldest_key) = self
            .entries
            .iter()
            .min_by_key(|(_, e)| e.used)
            .map(|(k, _)| k.clone())
        {
            self.entries.remove(&oldest_key);
        }
    }
}

/// Thread-safe bounded LRU + TTL cache for Douban -> IMDb resolutions.
#[derive(Clone)]
pub struct ImdbBridgeCache(Arc<Mutex<BridgeCacheState>>);

impl ImdbBridgeCache {
    /// Returns the process-wide shared bridge cache.
    pub fn global() -> &'static Self {
        static CACHE: OnceLock<ImdbBridgeCache> = OnceLock::new();
        CACHE.get_or_init(Self::new)
    }

    /// Creates an isolated cache instance for unit tests.
    pub fn new() -> Self {
        Self(Arc::new(Mutex::new(BridgeCacheState::new())))
    }

    fn get(&self, key: &CacheKey, has_tmdb: bool, now: Instant) -> Option<Option<String>> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key, has_tmdb, now)
    }

    fn put(&self, key: CacheKey, imdb_id: Option<String>, tried_tmdb: bool, now: Instant) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .put(key, imdb_id, tried_tmdb, now);
    }
}

impl Default for ImdbBridgeCache {
    fn default() -> Self {
        Self::new()
    }
}

/// Resolves a media title to its canonical IMDb ID using the shared process cache.
pub async fn resolve_imdb_id(
    client: &StremioClient,
    req: &StremioImdbResolveRequest,
    cancel: &CancelToken,
) -> Result<Option<String>, ClientError> {
    resolve_imdb_id_with_cache(
        client,
        ImdbBridgeCache::global(),
        CINEMETA_BASE,
        TMDB_API_BASE,
        req,
        cancel,
    )
    .await
}

/// Resolves a media title against injectable cache and endpoint bases (used by tests).
pub(crate) async fn resolve_imdb_id_with_cache(
    client: &StremioClient,
    cache: &ImdbBridgeCache,
    cinemeta_base: &str,
    tmdb_base: &str,
    req: &StremioImdbResolveRequest,
    cancel: &CancelToken,
) -> Result<Option<String>, ClientError> {
    if cancel.is_cancelled() {
        return Err(ClientError::Cancelled);
    }
    let target = MatchTarget::from_request(req);
    if target.primary.is_empty() && target.aliases.is_empty() {
        return Ok(None);
    }

    let tmdb_token = req
        .tmdb_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let has_tmdb = tmdb_token.is_some();
    let cache_key = target.cache_key(req.kind);

    if let Some(hit) = cache.get(&cache_key, has_tmdb, Instant::now()) {
        return Ok(hit);
    }

    let mut had_success = false;
    let cinemeta_result = search_cinemeta(client, cinemeta_base, req, &target, cancel).await?;
    had_success |= cinemeta_result.succeeded;
    if let Some(imdb_id) = cinemeta_result.imdb_id {
        cache.put(cache_key, Some(imdb_id.clone()), has_tmdb, Instant::now());
        return Ok(Some(imdb_id));
    }

    if let Some(token) = tmdb_token {
        let tmdb_result = search_tmdb(client, tmdb_base, req, &target, token, cancel).await?;
        had_success |= tmdb_result.succeeded;
        if let Some(imdb_id) = tmdb_result.imdb_id {
            cache.put(cache_key, Some(imdb_id.clone()), true, Instant::now());
            return Ok(Some(imdb_id));
        }
    }

    if had_success {
        cache.put(cache_key, None, has_tmdb, Instant::now());
    }
    Ok(None)
}

struct SearchOutcome {
    imdb_id: Option<String>,
    succeeded: bool,
}

async fn search_cinemeta(
    client: &StremioClient,
    cinemeta_base: &str,
    req: &StremioImdbResolveRequest,
    target: &MatchTarget,
    cancel: &CancelToken,
) -> Result<SearchOutcome, ClientError> {
    let media_type = match req.kind {
        MediaKind::Movie => "movie",
        MediaKind::Tv => "series",
    };
    let queries = build_cinemeta_queries(req);
    let mut scores: HashMap<String, u32> = HashMap::new();
    let mut succeeded = false;

    for query in queries {
        if cancel.is_cancelled() {
            return Err(ClientError::Cancelled);
        }
        let url = format!(
            "{}/catalog/{media_type}/top/search={}.json",
            cinemeta_base.trim_end_matches('/'),
            encode_rfc3986(&query)
        );
        let body = match client
            .fetch_json_bytes(
                &url,
                Vec::new(),
                MAX_RESOURCE_BYTES,
                TIMEOUT_CATALOG_META,
                true,
                cancel,
            )
            .await
        {
            Ok(body) => {
                succeeded = true;
                body
            }
            Err(ClientError::Cancelled) => return Err(ClientError::Cancelled),
            Err(_) => continue,
        };
        let Ok(page) = parse_catalog_page(&body) else {
            continue;
        };
        for item in &page.items {
            if item.media_type != media_type || !is_imdb_id(&item.id) {
                continue;
            }
            let cand_year = item.year.as_deref().and_then(parse_year_u32);
            if let Some(score) = score_candidate(target, &[item.name.as_str()], cand_year) {
                let entry = scores.entry(item.id.clone()).or_insert(0);
                if score > *entry {
                    *entry = score;
                }
            }
        }
        // Short-circuit once an unambiguous high-confidence match is found.
        if let Some((best_id, best_score)) = select_best_candidate(&scores)
            && best_score >= HIGH_CONFIDENCE_SCORE
        {
            return Ok(SearchOutcome {
                imdb_id: Some(best_id),
                succeeded: true,
            });
        }
    }

    let imdb_id = select_best_candidate(&scores).map(|(id, _)| id);
    Ok(SearchOutcome { imdb_id, succeeded })
}

async fn search_tmdb(
    client: &StremioClient,
    tmdb_base: &str,
    req: &StremioImdbResolveRequest,
    target: &MatchTarget,
    tmdb_token: &str,
    cancel: &CancelToken,
) -> Result<SearchOutcome, ClientError> {
    #[derive(Deserialize)]
    struct TmdbSearchResponse {
        #[serde(default)]
        results: Vec<TmdbSearchItem>,
    }
    #[derive(Deserialize)]
    struct TmdbSearchItem {
        id: u64,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        original_title: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        original_name: Option<String>,
        #[serde(default)]
        release_date: Option<String>,
        #[serde(default)]
        first_air_date: Option<String>,
    }
    #[derive(Deserialize)]
    struct TmdbExternalIds {
        #[serde(default)]
        imdb_id: Option<String>,
    }

    let (kind_path, year_param) = match req.kind {
        MediaKind::Movie => ("movie", "year"),
        MediaKind::Tv => ("tv", "first_air_date_year"),
    };
    let auth_header = vec![("Authorization".to_owned(), format!("Bearer {tmdb_token}"))];
    let queries = build_tmdb_queries(req);
    let mut scores: HashMap<String, u32> = HashMap::new();
    let mut succeeded = false;

    for query in queries {
        if cancel.is_cancelled() {
            return Err(ClientError::Cancelled);
        }
        let mut url = format!(
            "{}/search/{kind_path}?query={}&language=zh-CN",
            tmdb_base.trim_end_matches('/'),
            encode_rfc3986(&query)
        );
        if let Some(year) = target.year {
            url.push('&');
            url.push_str(year_param);
            url.push('=');
            url.push_str(&year.to_string());
        }
        let body = match client
            .fetch_json_bytes(
                &url,
                auth_header.clone(),
                MAX_RESOURCE_BYTES,
                TIMEOUT_CATALOG_META,
                false,
                cancel,
            )
            .await
        {
            Ok(body) => {
                succeeded = true;
                body
            }
            Err(ClientError::Cancelled) => return Err(ClientError::Cancelled),
            Err(_) => continue,
        };
        let Ok(resp) = serde_json::from_slice::<TmdbSearchResponse>(&body) else {
            continue;
        };
        for item in resp.results {
            let mut names = Vec::with_capacity(2);
            if let Some(t) = item.title.as_deref().or(item.name.as_deref()) {
                names.push(t);
            }
            if let Some(orig) = item
                .original_title
                .as_deref()
                .or(item.original_name.as_deref())
            {
                names.push(orig);
            }
            let cand_year = item
                .release_date
                .as_deref()
                .or(item.first_air_date.as_deref())
                .and_then(extract_year_from_str)
                .and_then(|y| parse_year_u32(&y));
            if let Some(score) = score_candidate(target, &names, cand_year) {
                let id_key = item.id.to_string();
                let entry = scores.entry(id_key).or_insert(0);
                if score > *entry {
                    *entry = score;
                }
            }
        }
        if let Some((_, best_score)) = select_best_candidate(&scores)
            && best_score >= HIGH_CONFIDENCE_SCORE
        {
            break;
        }
    }

    let Some((tmdb_id, _)) = select_best_candidate(&scores) else {
        return Ok(SearchOutcome {
            imdb_id: None,
            succeeded,
        });
    };

    let ext_url = format!(
        "{}/{kind_path}/{tmdb_id}/external_ids",
        tmdb_base.trim_end_matches('/')
    );
    let body = match client
        .fetch_json_bytes(
            &ext_url,
            auth_header,
            MAX_RESOURCE_BYTES,
            TIMEOUT_CATALOG_META,
            false,
            cancel,
        )
        .await
    {
        Ok(body) => body,
        Err(ClientError::Cancelled) => return Err(ClientError::Cancelled),
        Err(_) => {
            return Ok(SearchOutcome {
                imdb_id: None,
                succeeded: false,
            });
        }
    };
    let imdb_id = serde_json::from_slice::<TmdbExternalIds>(&body)
        .ok()
        .and_then(|ext| ext.imdb_id)
        .map(|s| s.trim().to_owned())
        .filter(|s| is_imdb_id(s));

    Ok(SearchOutcome {
        imdb_id,
        succeeded: true,
    })
}

// ---------- Query Ordering & Strict Title/Year Scoring ----------

fn build_cinemeta_queries(req: &StremioImdbResolveRequest) -> Vec<String> {
    let mut queries = Vec::with_capacity(3);
    let mut push = |raw: &str| {
        let trimmed = raw.trim();
        if trimmed.is_empty() || queries.len() >= 3 {
            return;
        }
        if !queries
            .iter()
            .any(|q: &String| q.eq_ignore_ascii_case(trimmed))
        {
            queries.push(trimmed.to_owned());
        }
    };
    // Prefer originalTitle first (English/original titles hit IMDb/Cinemeta most reliably).
    if let Some(orig) = req.original_title.as_deref() {
        push(orig);
    }
    // Try a Latin alias before falling back to a purely CJK primary title.
    if let Some(latin_alias) = req
        .aliases
        .iter()
        .find(|a| a.trim().chars().any(|c| c.is_ascii_alphabetic()))
    {
        push(latin_alias);
    }
    push(&req.title);
    for alias in &req.aliases {
        push(alias);
    }
    queries
}

fn build_tmdb_queries(req: &StremioImdbResolveRequest) -> Vec<String> {
    let mut queries = Vec::with_capacity(2);
    let mut push = |raw: &str| {
        let trimmed = raw.trim();
        if trimmed.is_empty() || queries.len() >= 2 {
            return;
        }
        if !queries
            .iter()
            .any(|q: &String| q.eq_ignore_ascii_case(trimmed))
        {
            queries.push(trimmed.to_owned());
        }
    };
    push(&req.title);
    if let Some(orig) = req.original_title.as_deref() {
        push(orig);
    }
    queries
}

#[derive(Debug, Clone)]
struct NormalizedTitle {
    exact: String,
    loose: String,
}

impl NormalizedTitle {
    fn parse(raw: &str) -> Option<Self> {
        let exact = normalize_compact(raw);
        if exact.is_empty() {
            return None;
        }
        let loose = normalize_loose(raw);
        Some(Self { exact, loose })
    }
}

struct MatchTarget {
    primary: Vec<NormalizedTitle>,
    aliases: Vec<NormalizedTitle>,
    year: Option<u32>,
    raw_title_norm: String,
    raw_orig_norm: String,
}

impl MatchTarget {
    fn from_request(req: &StremioImdbResolveRequest) -> Self {
        let mut seen = HashSet::new();
        let mut primary = Vec::new();
        let raw_title_norm = normalize_compact(&req.title);
        let raw_orig_norm = req
            .original_title
            .as_deref()
            .map(normalize_compact)
            .unwrap_or_default();

        for raw in std::iter::once(req.title.as_str()).chain(req.original_title.as_deref()) {
            if let Some(parsed) = NormalizedTitle::parse(raw)
                && seen.insert(parsed.exact.clone())
            {
                primary.push(parsed);
            }
        }

        let mut aliases = Vec::new();
        for raw in &req.aliases {
            if let Some(parsed) = NormalizedTitle::parse(raw)
                && seen.insert(parsed.exact.clone())
            {
                aliases.push(parsed);
            }
        }

        let year = req
            .year
            .as_deref()
            .and_then(extract_year_from_str)
            .and_then(|y| parse_year_u32(&y));

        Self {
            primary,
            aliases,
            year,
            raw_title_norm,
            raw_orig_norm,
        }
    }

    fn cache_key(&self, kind: MediaKind) -> CacheKey {
        CacheKey {
            kind: match kind {
                MediaKind::Movie => 0,
                MediaKind::Tv => 1,
            },
            title: self.raw_title_norm.clone(),
            original_title: self.raw_orig_norm.clone(),
            year: self.year,
        }
    }
}

/// Scores one candidate against `target`. Returns `None` when the year conflicts (`gap > 1`)
/// or the title does not match.
fn score_candidate(
    target: &MatchTarget,
    candidate_titles: &[&str],
    candidate_year: Option<u32>,
) -> Option<u32> {
    let year_points = match (target.year, candidate_year) {
        (Some(ty), Some(cy)) => match ty.abs_diff(cy) {
            0 => 30,
            1 => 10,
            _ => return None,
        },
        _ => 5,
    };

    let mut best_title = 0u32;
    for raw in candidate_titles {
        let Some(cand) = NormalizedTitle::parse(raw) else {
            continue;
        };
        for t in &target.primary {
            best_title = best_title.max(compare_title_pair(t, &cand, true));
        }
        for a in &target.aliases {
            best_title = best_title.max(compare_title_pair(a, &cand, false));
        }
    }
    if best_title == 0 {
        return None;
    }

    Some(best_title + year_points)
}

fn compare_title_pair(target: &NormalizedTitle, cand: &NormalizedTitle, is_primary: bool) -> u32 {
    if target.exact == cand.exact {
        return if is_primary { 70 } else { 60 };
    }
    if !target.loose.is_empty() && target.loose == cand.loose {
        return if is_primary { 55 } else { 45 };
    }
    // Prefix match only for sufficiently long titles with high overlap (never suffices alone).
    let (short, long) = if target.exact.len() <= cand.exact.len() {
        (&target.exact, &cand.exact)
    } else {
        (&cand.exact, &target.exact)
    };
    let short_chars = short.chars().count();
    let long_chars = long.chars().count();
    if short_chars >= 4 && long.starts_with(short.as_str()) && short_chars * 10 >= long_chars * 6 {
        return 25;
    }
    0
}

/// Selects the unique winning candidate ID if it meets [`MIN_ACCEPT_SCORE`] and leads any
/// runner-up by at least [`AMBIGUITY_MARGIN`].
fn select_best_candidate(scores: &HashMap<String, u32>) -> Option<(String, u32)> {
    let mut ranked: Vec<(&String, u32)> = scores.iter().map(|(k, &v)| (k, v)).collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));

    let &(best_id, best_score) = ranked.first()?;
    if best_score < MIN_ACCEPT_SCORE {
        return None;
    }
    if let Some(&(_, second_score)) = ranked.get(1)
        && best_score.saturating_sub(second_score) < AMBIGUITY_MARGIN
    {
        return None;
    }
    Some((best_id.clone(), best_score))
}

fn normalize_compact(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars().filter(|c| c.is_alphanumeric()) {
        out.extend(c.to_lowercase());
    }
    out
}

/// Loose title normalization: strips leading English articles (`the`, `a`, `an`) and trailing
/// parenthetical year tags before compacting to lowercase alphanumerics.
fn normalize_loose(raw: &str) -> String {
    let trimmed = raw.trim();
    // Strip trailing `(2020)` year suffix if present.
    let without_year = trimmed
        .strip_suffix(')')
        .and_then(|s| s.rsplit_once('('))
        .filter(|(_, y)| y.len() == 4 && y.bytes().all(|b| b.is_ascii_digit()))
        .map_or(trimmed, |(head, _)| head.trim());
    let lower = without_year.to_lowercase();
    let without_article = lower
        .strip_prefix("the ")
        .or_else(|| lower.strip_prefix("an "))
        .or_else(|| lower.strip_prefix("a "))
        .unwrap_or(&lower);
    normalize_compact(without_article)
}

fn parse_year_u32(s: &str) -> Option<u32> {
    s.trim()
        .parse::<u32>()
        .ok()
        .filter(|y| (1880..=2100).contains(y))
}

#[cfg(test)]
mod tests {
    use std::{cell::RefCell, rc::Rc};

    use serde_json::json;

    use super::*;
    use crate::infrastructure::{
        http::{Reply, Request},
        script::{FetchFuture, Fetcher, block_on},
    };

    struct MockFetcher {
        handler: Box<dyn Fn(Request) -> FetchFuture>,
    }

    impl MockFetcher {
        fn new(f: impl Fn(Request) -> FetchFuture + 'static) -> Rc<Self> {
            Rc::new(Self {
                handler: Box::new(f),
            })
        }
    }

    impl Fetcher for MockFetcher {
        fn send(&self, request: Request) -> FetchFuture {
            (self.handler)(request)
        }
    }

    fn ok_json(body: serde_json::Value) -> Reply {
        Reply {
            status: 200,
            headers: Vec::new(),
            body: serde_json::to_vec(&body).unwrap(),
        }
    }

    #[test]
    fn resolves_exact_title_and_year_and_caches_positive_hit() {
        let calls = Rc::new(RefCell::new(0usize));
        let calls_ref = calls.clone();
        let fetcher = MockFetcher::new(move |_| {
            *calls_ref.borrow_mut() += 1;
            Box::pin(async {
                Ok(ok_json(json!({
                    "metas": [
                        { "id": "tt0133093", "type": "movie", "name": "The Matrix", "releaseInfo": "1999" },
                        { "id": "tt0234215", "type": "movie", "name": "The Matrix Reloaded", "releaseInfo": "2003" }
                    ]
                })))
            })
        });

        let client = StremioClient::for_test(fetcher, false);
        let cache = ImdbBridgeCache::new();
        let req = StremioImdbResolveRequest {
            title: "黑客帝国".to_owned(),
            original_title: Some("The Matrix".to_owned()),
            aliases: vec!["骇客任务".to_owned()],
            year: Some("1999".to_owned()),
            kind: MediaKind::Movie,
            tmdb_token: None,
        };
        let cancel = CancelToken::default();

        let first = block_on(resolve_imdb_id_with_cache(
            &client,
            &cache,
            CINEMETA_BASE,
            TMDB_API_BASE,
            &req,
            &cancel,
        ))
        .unwrap();
        let second = block_on(resolve_imdb_id_with_cache(
            &client,
            &cache,
            CINEMETA_BASE,
            TMDB_API_BASE,
            &req,
            &cancel,
        ))
        .unwrap();

        assert_eq!(first.as_deref(), Some("tt0133093"));
        assert_eq!(second.as_deref(), Some("tt0133093"));
        assert_eq!(*calls.borrow(), 1);
    }

    #[test]
    fn matches_original_title_with_adjacent_year_and_rejects_wrong_year() {
        let fetcher = MockFetcher::new(move |_| {
            Box::pin(async {
                Ok(ok_json(json!({
                    "metas": [
                        { "id": "tt0903747", "type": "series", "name": "Breaking Bad", "releaseInfo": "2008-2013" }
                    ]
                })))
            })
        });
        let client = StremioClient::for_test(fetcher, false);
        let cancel = CancelToken::default();

        // Adjacent year (+1) still matches exact originalTitle (score 70 + 10 = 80 >= 75).
        let ok_req = StremioImdbResolveRequest {
            title: "绝命毒师".to_owned(),
            original_title: Some("Breaking Bad".to_owned()),
            aliases: vec![],
            year: Some("2009".to_owned()),
            kind: MediaKind::Tv,
            tmdb_token: None,
        };
        assert_eq!(
            block_on(resolve_imdb_id_with_cache(
                &client,
                &ImdbBridgeCache::new(),
                CINEMETA_BASE,
                TMDB_API_BASE,
                &ok_req,
                &cancel,
            ))
            .unwrap()
            .as_deref(),
            Some("tt0903747")
        );

        // Wrong year (gap >= 2) is strictly rejected to prevent remake collisions.
        let wrong_year_req = StremioImdbResolveRequest {
            year: Some("2015".to_owned()),
            ..ok_req
        };
        assert_eq!(
            block_on(resolve_imdb_id_with_cache(
                &client,
                &ImdbBridgeCache::new(),
                CINEMETA_BASE,
                TMDB_API_BASE,
                &wrong_year_req,
                &cancel,
            ))
            .unwrap(),
            None
        );
    }

    #[test]
    fn rejects_ambiguous_same_title_candidates_without_year() {
        let fetcher = MockFetcher::new(move |_| {
            Box::pin(async {
                Ok(ok_json(json!({
                    "metas": [
                        { "id": "tt0115964", "type": "movie", "name": "Crash", "releaseInfo": "1996" },
                        { "id": "tt0375679", "type": "movie", "name": "Crash", "releaseInfo": "2004" }
                    ]
                })))
            })
        });
        let client = StremioClient::for_test(fetcher, false);
        let req = StremioImdbResolveRequest {
            title: "Crash".to_owned(),
            original_title: None,
            aliases: vec![],
            year: None,
            kind: MediaKind::Movie,
            tmdb_token: None,
        };
        assert_eq!(
            block_on(resolve_imdb_id_with_cache(
                &client,
                &ImdbBridgeCache::new(),
                CINEMETA_BASE,
                TMDB_API_BASE,
                &req,
                &CancelToken::default(),
            ))
            .unwrap(),
            None
        );
    }

    #[test]
    fn falls_back_to_tmdb_external_ids_when_cinemeta_misses_and_token_is_provided() {
        let fetcher = MockFetcher::new(move |req| {
            let reply = if req.url.starts_with(CINEMETA_BASE) {
                ok_json(json!({ "metas": [] }))
            } else if req.url.contains("/search/movie") {
                assert!(
                    req.headers
                        .iter()
                        .any(|(k, v)| k.eq_ignore_ascii_case("authorization")
                            && v == "Bearer tmdb-secret")
                );
                ok_json(json!({
                    "results": [
                        { "id": 129, "title": "千与千寻", "original_title": "千と千尋の神隠し", "release_date": "2001-07-20" }
                    ]
                }))
            } else if req.url.ends_with("/movie/129/external_ids") {
                ok_json(json!({ "imdb_id": "tt0245429" }))
            } else {
                ok_json(json!({}))
            };
            Box::pin(async move { Ok(reply) })
        });

        let client = StremioClient::for_test(fetcher, false);
        let cache = ImdbBridgeCache::new();
        let cancel = CancelToken::default();

        // First call without TMDB token misses (negative cache without TMDB).
        let req_no_token = StremioImdbResolveRequest {
            title: "千与千寻".to_owned(),
            original_title: None,
            aliases: vec![],
            year: Some("2001".to_owned()),
            kind: MediaKind::Movie,
            tmdb_token: None,
        };
        assert_eq!(
            block_on(resolve_imdb_id_with_cache(
                &client,
                &cache,
                CINEMETA_BASE,
                TMDB_API_BASE,
                &req_no_token,
                &cancel,
            ))
            .unwrap(),
            None
        );

        // Second call WITH TMDB token bypasses the no-TMDB negative miss and resolves via TMDB.
        let req_with_token = StremioImdbResolveRequest {
            tmdb_token: Some("tmdb-secret".to_owned()),
            ..req_no_token.clone()
        };
        assert_eq!(
            block_on(resolve_imdb_id_with_cache(
                &client,
                &cache,
                CINEMETA_BASE,
                TMDB_API_BASE,
                &req_with_token,
                &cancel,
            ))
            .unwrap()
            .as_deref(),
            Some("tt0245429")
        );

        // Subsequent call even without token hits the cached positive IMDb result.
        assert_eq!(
            block_on(resolve_imdb_id_with_cache(
                &client,
                &cache,
                CINEMETA_BASE,
                TMDB_API_BASE,
                &req_no_token,
                &cancel,
            ))
            .unwrap()
            .as_deref(),
            Some("tt0245429")
        );
    }

    #[test]
    fn rejects_prefix_only_and_wrong_kind_and_skips_caching_transient_errors() {
        let offline = Rc::new(std::cell::Cell::new(true));
        let offline_ref = offline.clone();
        let fetcher = MockFetcher::new(move |_| {
            if offline_ref.get() {
                Box::pin(async {
                    Err(crate::infrastructure::http::HttpError::Network(
                        "offline".to_owned(),
                    ))
                })
            } else {
                Box::pin(async {
                    Ok(ok_json(json!({
                        "metas": [
                            // Wrong type (movie instead of series) must be ignored.
                            { "id": "tt1111111", "type": "movie", "name": "Dune", "releaseInfo": "2021" },
                            // Prefix-only match ("Dune" vs "Dune Messiah") must be rejected.
                            { "id": "tt2222222", "type": "series", "name": "Dune Messiah", "releaseInfo": "2021" },
                            // Exact alias + exact year succeeds.
                            { "id": "tt3333333", "type": "series", "name": "Shogun", "releaseInfo": "2024" }
                        ]
                    })))
                })
            }
        });

        let client = StremioClient::for_test(fetcher, false);
        let cache = ImdbBridgeCache::new();
        let cancel = CancelToken::default();

        // First call encounters transient network error across all queries -> returns None, NOT cached.
        let req = StremioImdbResolveRequest {
            title: "幕府将军".to_owned(),
            original_title: None,
            aliases: vec!["Shogun".to_owned()],
            year: Some("2024".to_owned()),
            kind: MediaKind::Tv,
            tmdb_token: None,
        };
        assert_eq!(
            block_on(resolve_imdb_id_with_cache(
                &client,
                &cache,
                CINEMETA_BASE,
                TMDB_API_BASE,
                &req,
                &cancel,
            ))
            .unwrap(),
            None
        );

        // Retry after network recovers succeeds cleanly instead of hitting stale negative cache.
        offline.set(false);
        assert_eq!(
            block_on(resolve_imdb_id_with_cache(
                &client,
                &cache,
                CINEMETA_BASE,
                TMDB_API_BASE,
                &req,
                &cancel,
            ))
            .unwrap()
            .as_deref(),
            Some("tt3333333")
        );

        // Prefix-only match ("Dune" vs "Dune Messiah") and wrong kind ("movie" for Tv) return None.
        let dune_req = StremioImdbResolveRequest {
            title: "Dune".to_owned(),
            original_title: None,
            aliases: vec![],
            year: Some("2021".to_owned()),
            kind: MediaKind::Tv,
            tmdb_token: None,
        };
        assert_eq!(
            block_on(resolve_imdb_id_with_cache(
                &client,
                &ImdbBridgeCache::new(),
                CINEMETA_BASE,
                TMDB_API_BASE,
                &dune_req,
                &cancel,
            ))
            .unwrap(),
            None
        );
    }
}
