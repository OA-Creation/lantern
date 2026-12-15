//! Local 90-question recall regression gate harness (`scripts/recall-eval/`).
//!
//! Exercises the **real** product grounding pipeline end-to-end without
//! duplicating chunking, FTS, embedding, or fusion logic:
//! `index::ensure_index` -> optional cached `context_line` injection +
//! `index::ensure_fts_current` -> `vector::ensure_embeddings` ->
//! `retrieve::lexical_ranks_with_limit` + `vector::query_embedding` +
//! `vector::vector_ranks` + `vector::rrf_merge`.
//!
//! Never calls any cloud LLM and never reads API keys. Invoked by
//! `node scripts/recall-eval/run-recall-gate.mjs` via:
//!
//! ```sh
//! cd src-tauri && \
//!   RECALL_GATE_QUESTIONS=../scripts/recall-eval/questions.json \
//!   RECALL_GATE_BOOKS="$HOME/.cache/lantern-recall-eval/books" \
//!   RECALL_GATE_OUT=/tmp/recall-gate/candidates.json \
//!   RECALL_GATE_EMBED_URL=http://127.0.0.1:8093/v1/embeddings \
//!   RECALL_GATE_EMBED_MODEL=qwen3-embedding-0.6b \
//!   cargo test --lib grounding::recall_gate::run_recall_gate -- --ignored --nocapture
//! ```

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;

use rusqlite::params;
use serde::{Deserialize, Serialize};

use super::context::CONTEXT_LINE_MAX_CHARS;
use super::index::{ensure_fts_current, ensure_index, IndexStatus};
use super::query_rewrite::{self, AntiLeakageContext, QueryRewrite};
use super::retrieve::lexical_ranks_with_limit;
use super::vector::{
    ensure_embeddings, query_embedding, rrf_merge, vector_ranks_scored, EmbeddingSource,
};
use crate::ai::{compat_endpoint, http_client, FIRST_BYTE_TIMEOUT, TOTAL_REQUEST_TIMEOUT};
use crate::db::Db;
use crate::epub;

const DEFAULT_POOL: usize = 50;
const GOLD_PREFIX_WORDS: usize = 8;

#[derive(Debug, Deserialize)]
struct EvalQuestion {
    id: String,
    book: String,
    question: String,
    lang: String,
    gold: String,
    #[serde(rename = "type")]
    question_type: String,
}

#[derive(Debug, Serialize)]
struct GateTimingsMs {
    index: u64,
    context_inject: u64,
    embed: u64,
    embed_query: u64,
    retrieve: u64,
    query: u64,
    total: u64,
}

#[derive(Debug, Serialize)]
struct CandidatesOutput {
    schema_version: u32,
    eval_mode: String,
    mode: String,
    embed_model: String,
    embed_dimensions: Option<usize>,
    pool: usize,
    context_cache_model: Option<String>,
    context_lines_injected: usize,
    rewrite_cache_model: Option<String>,
    adaptive_rewrite: bool,
    rewrites_applied: usize,
    chunk_counts: BTreeMap<String, usize>,
    timings_ms: GateTimingsMs,
    questions: Vec<QuestionCandidates>,
}

#[derive(Debug, Serialize)]
struct QuestionCandidates {
    id: String,
    book: String,
    question: String,
    lang: String,
    #[serde(rename = "type")]
    question_type: String,
    gold: String,
    gold_found: bool,
    gold_chunk_ids: Vec<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    adaptive_triggered: bool,
    candidates: Vec<CandidateEntry>,
}

#[derive(Debug, Serialize)]
struct CandidateEntry {
    chunk_id: String,
    text: String,
    fts_rank: Option<usize>,
    vector_rank: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    vector_score: Option<f64>,
    fused_rank: usize,
    fused_score: f64,
}

struct BookChunkRecord {
    id: String,
    text: String,
    normalized: String,
    punctuation_normalized: String,
}

struct ParsedContextCache {
    model: String,
    by_chunk: HashMap<(String, i64), String>,
}

struct ParsedRewriteCache {
    model: String,
    by_question: HashMap<String, QueryRewrite>,
}

struct BookMeta {
    title: String,
    author: String,
    language: Option<String>,
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn resolve_input_path(raw: &str) -> PathBuf {
    let direct = PathBuf::from(raw);
    if direct.is_absolute() || direct.exists() {
        return direct;
    }
    let from_repo = repo_root().join(&direct);
    if from_repo.exists() {
        return from_repo;
    }
    direct
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn normalize_embedding_endpoint(endpoint: &str) -> String {
    let trimmed = endpoint.trim();
    let Ok(url) = reqwest::Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    if url.query().is_some() || url.fragment().is_some() {
        return trimmed.to_string();
    }
    match url.path().trim_end_matches('/') {
        "" | "/v1" => compat_endpoint(trimmed, "embeddings"),
        _ => trimmed.to_string(),
    }
}

fn normalize_for_gold_match(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Secondary fallback normalization for EPUB vs Gutenberg `.txt` typographic
/// differences (curly quotes, `_italic_` markers, em-dashes vs `--`), only
/// consulted when exact whitespace-collapsed matching finds no chunk.
fn normalize_punctuation_fallback(text: &str) -> String {
    let mut cleaned = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\u{2018}' | '\u{2019}' | '\u{2032}' => cleaned.push('\''),
            '\u{201C}' | '\u{201D}' | '\u{2033}' => cleaned.push('"'),
            '\u{2013}' | '\u{2014}' => cleaned.push('-'),
            '_' => {}
            _ => cleaned.push(ch),
        }
    }
    let collapsed = cleaned.replace("--", "-");
    normalize_for_gold_match(&collapsed)
}

fn first_n_words(normalized: &str, count: usize) -> String {
    normalized
        .split_whitespace()
        .take(count)
        .collect::<Vec<_>>()
        .join(" ")
}

fn find_gold_chunk_ids(chunks: &[BookChunkRecord], gold: &str) -> Vec<String> {
    let gold_norm = normalize_for_gold_match(gold);
    if gold_norm.is_empty() {
        return Vec::new();
    }

    let exact: Vec<String> = chunks
        .iter()
        .filter(|chunk| chunk.normalized.contains(&gold_norm))
        .map(|chunk| chunk.id.clone())
        .collect();
    if !exact.is_empty() {
        return exact;
    }

    let prefix = first_n_words(&gold_norm, GOLD_PREFIX_WORDS);
    if !prefix.is_empty() && prefix != gold_norm {
        let prefix_hits: Vec<String> = chunks
            .iter()
            .filter(|chunk| chunk.normalized.contains(&prefix))
            .map(|chunk| chunk.id.clone())
            .collect();
        if !prefix_hits.is_empty() {
            return prefix_hits;
        }
    }

    let gold_punct = normalize_punctuation_fallback(gold);
    if gold_punct.is_empty() {
        return Vec::new();
    }
    let punct_exact: Vec<String> = chunks
        .iter()
        .filter(|chunk| chunk.punctuation_normalized.contains(&gold_punct))
        .map(|chunk| chunk.id.clone())
        .collect();
    if !punct_exact.is_empty() {
        return punct_exact;
    }

    let punct_prefix = first_n_words(&gold_punct, GOLD_PREFIX_WORDS);
    if !punct_prefix.is_empty() && punct_prefix != gold_punct {
        return chunks
            .iter()
            .filter(|chunk| chunk.punctuation_normalized.contains(&punct_prefix))
            .map(|chunk| chunk.id.clone())
            .collect();
    }

    Vec::new()
}

/// Mirror `context::clean_context_line`'s quote/lead-in stripping and length
/// cap so raw cached model outputs land in `book_chunks.context_line` in the
/// same shape production writes.
fn clean_cached_context_line(raw: &str) -> String {
    let mut value = raw.trim();
    const QUOTE_PAIRS: &[(&str, &str)] = &[
        ("\"", "\""),
        ("'", "'"),
        ("\u{201c}", "\u{201d}"),
        ("\u{300c}", "\u{300d}"),
        ("\u{300e}", "\u{300f}"),
    ];
    for (open, close) in QUOTE_PAIRS {
        let is_lone = open == close && value.len() == open.len();
        if value.starts_with(open)
            && value.ends_with(close)
            && value.len() >= open.len() + close.len()
            && !is_lone
        {
            value = value[open.len()..value.len() - close.len()].trim();
            break;
        }
    }
    let lowered = value.to_ascii_lowercase();
    for prefix in [
        "this passage describes ",
        "the passage describes ",
        "this passage falls ",
        "the passage falls ",
        "this passage is ",
        "the passage is ",
        "this section describes ",
        "this section is ",
    ] {
        if lowered.starts_with(prefix) {
            value = value[prefix.len()..].trim();
            break;
        }
    }
    for prefix in ["这段讲的是：", "这段讲的是:", "本段描述：", "本段描述:"] {
        if let Some(rest) = value.strip_prefix(prefix) {
            value = rest.trim();
            break;
        }
    }
    let single_line = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if single_line.chars().count() <= CONTEXT_LINE_MAX_CHARS {
        return single_line;
    }
    let cut: String = single_line.chars().take(CONTEXT_LINE_MAX_CHARS).collect();
    let kept = match cut.rfind(|ch: char| ch.is_whitespace() || matches!(ch, '，' | '。' | '、'))
    {
        Some(index) if index >= cut.len() / 2 => &cut[..index],
        _ => cut.as_str(),
    };
    kept.trim_end()
        .trim_end_matches([',', ';', '，', '、', '：', ':'])
        .to_string()
}

fn parse_chunk_key(key: &str) -> Option<(String, i64)> {
    let (book, idx_str) = key.rsplit_once(':')?;
    let idx = idx_str.parse::<i64>().ok()?;
    (!book.is_empty()).then(|| (book.to_string(), idx))
}

fn parse_context_cache(json_text: &str) -> Result<ParsedContextCache, String> {
    let root: serde_json::Value =
        serde_json::from_str(json_text).map_err(|error| format!("invalid JSON: {error}"))?;
    let model = root
        .get("model")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("cached-context")
        .to_string();

    let entries_obj = root
        .get("entries")
        .and_then(|v| v.as_object())
        .or_else(|| root.as_object())
        .ok_or_else(|| "context cache must be a JSON object".to_string())?;

    let mut by_chunk = HashMap::new();
    for (key, value) in entries_obj {
        match value {
            serde_json::Value::String(raw) => {
                if let Some((book, chunk_index)) = parse_chunk_key(key) {
                    let cleaned = clean_cached_context_line(raw);
                    if !cleaned.is_empty() {
                        by_chunk.insert((book, chunk_index), cleaned);
                    }
                }
            }
            serde_json::Value::Object(map) => {
                let raw = map
                    .get("context_line")
                    .or_else(|| map.get("raw"))
                    .and_then(|v| v.as_str());
                let Some(raw) = raw else {
                    continue;
                };
                let parsed_key = map
                    .get("book")
                    .and_then(|v| v.as_str())
                    .zip(map.get("chunk_index").and_then(|v| v.as_i64()))
                    .map(|(book, idx)| (book.to_string(), idx))
                    .or_else(|| parse_chunk_key(key));
                if let Some((book, chunk_index)) = parsed_key {
                    let cleaned = clean_cached_context_line(raw);
                    if !cleaned.is_empty() {
                        by_chunk.insert((book, chunk_index), cleaned);
                    }
                }
            }
            _ => {}
        }
    }

    Ok(ParsedContextCache { model, by_chunk })
}

fn json_value_to_text(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(s) => s.trim().to_string(),
        serde_json::Value::Array(items) => items
            .iter()
            .filter_map(|item| item.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" "),
        _ => String::new(),
    }
}

fn parse_rewrite_cache(json_text: &str) -> Result<ParsedRewriteCache, String> {
    let root: serde_json::Value =
        serde_json::from_str(json_text).map_err(|error| format!("invalid JSON: {error}"))?;
    let model = root
        .get("model")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("cached-rewrite")
        .to_string();

    let entries_obj = root
        .get("entries")
        .and_then(|v| v.as_object())
        .or_else(|| root.as_object())
        .ok_or_else(|| "rewrite cache must be a JSON object".to_string())?;

    let mut by_question = HashMap::new();
    for (key, value) in entries_obj {
        let Some(map) = value.as_object() else {
            continue;
        };
        let qid = map
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(key.as_str());
        // Mirror production `parse_turn_prep`: local scopes (`passage`/`section`)
        // clear the rewrite so the recall gate reflects real routing accuracy.
        let scope = map
            .get("scope")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase());
        if matches!(scope.as_deref(), Some("passage" | "section")) {
            continue;
        }
        let translated_query = map
            .get("translated_query")
            .or_else(|| map.get("t"))
            .map(json_value_to_text)
            .unwrap_or_default();
        let keywords = map
            .get("keywords")
            .or_else(|| map.get("k"))
            .map(json_value_to_text)
            .unwrap_or_default();
        let hyde_passage = map
            .get("hyde_passage")
            .or_else(|| map.get("h"))
            .map(json_value_to_text)
            .unwrap_or_default();
        let rewrite = QueryRewrite {
            translated_query,
            keywords,
            hyde_passage,
        };
        if !rewrite.is_empty() {
            by_question.insert(qid.to_string(), rewrite);
        }
    }

    Ok(ParsedRewriteCache { model, by_question })
}

fn positive_rrf_score(negated_score: f64) -> f64 {
    let score = -negated_score;
    if score == 0.0 {
        0.0
    } else {
        score
    }
}

async fn probe_embedding_dimensions(endpoint: &str, model: &str) -> Result<usize, String> {
    #[derive(Deserialize)]
    struct ProbeItem {
        index: usize,
        embedding: Vec<f32>,
    }
    #[derive(Deserialize)]
    struct ProbeResponse {
        data: Vec<ProbeItem>,
    }

    let request = http_client().post(endpoint).json(&serde_json::json!({
        "model": model,
        "input": ["Lantern recall gate dimension probe"],
    }));

    let body = tokio::time::timeout(TOTAL_REQUEST_TIMEOUT, async {
        let response = tokio::time::timeout(FIRST_BYTE_TIMEOUT, request.send())
            .await
            .map_err(|_| "embedding dimension probe first-byte timeout".to_string())?
            .map_err(|error| format!("embedding dimension probe request failed: {error}"))?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| format!("embedding dimension probe read failed: {error}"))?;
        if !status.is_success() {
            let preview = String::from_utf8_lossy(&bytes);
            return Err(format!(
                "embedding dimension probe returned HTTP {status}: {preview}"
            ));
        }
        Ok::<_, String>(bytes)
    })
    .await
    .map_err(|_| "embedding dimension probe total timeout".to_string())??;

    let mut parsed: ProbeResponse = serde_json::from_slice(&body)
        .map_err(|error| format!("invalid embedding probe response JSON: {error}"))?;
    parsed.data.sort_by_key(|item| item.index);
    let first = parsed
        .data
        .first()
        .ok_or_else(|| "embedding probe returned empty data array".to_string())?;
    let dim = first.embedding.len();
    if dim == 0 || dim > 65_536 || first.embedding.iter().any(|value| !value.is_finite()) {
        return Err(format!("invalid probed embedding dimensions: {dim}"));
    }
    Ok(dim)
}

fn import_epub_book(db: &Db, library_dir: &Path, books_dir: &Path, book_id: &str) -> BookMeta {
    let epub_path = books_dir.join(format!("{book_id}.epub"));
    assert!(
        epub_path.is_file(),
        "book epub not found at {} (set RECALL_GATE_BOOKS or run fetch-books.mjs)",
        epub_path.display()
    );
    let staged = format!("books/{book_id}.epub");
    let staged_dir = library_dir.join("books");
    std::fs::create_dir_all(&staged_dir)
        .unwrap_or_else(|error| panic!("create {}: {error}", staged_dir.display()));
    std::fs::copy(&epub_path, library_dir.join(&staged))
        .unwrap_or_else(|error| panic!("copy {}: {error}", epub_path.display()));

    let (title, author, language) = match epub::extract_metadata(&epub_path) {
        Ok(meta) => {
            let title = if meta.title.trim().is_empty() {
                book_id.to_string()
            } else {
                meta.title
            };
            (title, meta.author, meta.language)
        }
        Err(error) => {
            eprintln!(
                "[recall_gate] warning: extract_metadata failed for {book_id} ({error}); falling back to id"
            );
            (book_id.to_string(), String::new(), None)
        }
    };

    let conn = db.conn.lock().expect("lock db write connection");
    conn.execute(
        "INSERT INTO books (
             id, title, author, language, file_path, format, source_format, render_format,
             source_file_path, source_sha256, status, progress, current_cfi,
             created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'epub', 'epub', 'epub', ?5, ?6, 'finished', 100, NULL, 0, 0)",
        params![
            book_id,
            title,
            author,
            language,
            staged,
            format!("{book_id}-recall-gate")
        ],
    )
    .unwrap_or_else(|error| panic!("insert book {book_id}: {error}"));
    BookMeta {
        title,
        author,
        language,
    }
}

fn inject_cached_context_lines(
    db: &Db,
    unique_books: &[String],
    cache: &ParsedContextCache,
) -> usize {
    let mut conn = db.conn.lock().expect("lock db write connection");
    let now = crate::time::now_ms();
    let mut injected = 0usize;
    {
        let tx = conn.transaction().expect("start context inject tx");
        let mut update = tx
            .prepare(
                "UPDATE book_chunks
                 SET context_line = ?1, context_model = ?2, context_at = ?3
                 WHERE book_id = ?4 AND chunk_index = ?5",
            )
            .expect("prepare context update");
        for book_id in unique_books {
            let chunk_indices: Vec<i64> = tx
                .prepare(
                    "SELECT chunk_index FROM book_chunks WHERE book_id = ?1 ORDER BY chunk_index",
                )
                .expect("prepare chunk index query")
                .query_map(params![book_id], |row| row.get(0))
                .expect("query chunk indices")
                .collect::<Result<Vec<_>, _>>()
                .expect("collect chunk indices");
            let mut book_hits = 0usize;
            for chunk_index in chunk_indices {
                if let Some(line) = cache.by_chunk.get(&(book_id.clone(), chunk_index)) {
                    let changed = update
                        .execute(params![line, &cache.model, now, book_id, chunk_index])
                        .expect("update context_line");
                    if changed > 0 {
                        injected += 1;
                        book_hits += 1;
                    }
                }
            }
            eprintln!("[recall_gate] injected context_line for {book_id}: {book_hits} chunks");
        }
        drop(update);
        // Reset rebuild marker so the real product `ensure_fts_current`
        // repopulates `book_chunks_fts` (seg_text, seg_context, and any
        // newer columns such as seg_title) identically to production.
        tx.execute("DELETE FROM fts_rebuild_state", [])
            .expect("clear fts_rebuild_state");
        tx.commit().expect("commit context inject tx");
    }
    ensure_fts_current(&mut conn).expect("ensure_fts_current after context injection");
    injected
}

fn load_book_chunks(db: &Db, book_id: &str) -> Vec<BookChunkRecord> {
    let conn = db.reader();
    let mut statement = conn
        .prepare("SELECT id, text FROM book_chunks WHERE book_id = ?1 ORDER BY chunk_index")
        .unwrap_or_else(|error| panic!("prepare book_chunks query for {book_id}: {error}"));
    statement
        .query_map(params![book_id], |row| {
            let id: String = row.get(0)?;
            let text: String = row.get(1)?;
            let normalized = normalize_for_gold_match(&text);
            let punctuation_normalized = normalize_punctuation_fallback(&text);
            Ok(BookChunkRecord {
                id,
                text,
                normalized,
                punctuation_normalized,
            })
        })
        .unwrap_or_else(|error| panic!("query book_chunks for {book_id}: {error}"))
        .collect::<Result<Vec<_>, _>>()
        .unwrap_or_else(|error| panic!("collect book_chunks for {book_id}: {error}"))
}

#[allow(clippy::too_many_arguments)]
async fn run_pipeline(
    questions: Vec<EvalQuestion>,
    books_dir: PathBuf,
    pool: usize,
    embed_url: Option<String>,
    embed_model: Option<String>,
    embed_dim: Option<usize>,
    context_cache: Option<ParsedContextCache>,
    rewrite_cache: Option<ParsedRewriteCache>,
    adaptive_rewrite: bool,
) -> CandidatesOutput {
    let total_started = Instant::now();

    let embedding_source = match (embed_url, embed_model) {
        (Some(raw_url), Some(model)) => {
            let endpoint = normalize_embedding_endpoint(&raw_url);
            let dimensions = match embed_dim {
                Some(dim) => {
                    assert!(
                        (1..=65_536).contains(&dim),
                        "RECALL_GATE_EMBED_DIM must be in 1..=65536, got {dim}"
                    );
                    dim
                }
                None => {
                    eprintln!("[recall_gate] probing embedding dimensions at {endpoint} ({model})");
                    let probed = probe_embedding_dimensions(&endpoint, &model)
                        .await
                        .unwrap_or_else(|error| panic!("dimension probe failed: {error}"));
                    eprintln!("[recall_gate] probed dimensions = {probed}");
                    probed
                }
            };
            Some(EmbeddingSource {
                profile_id: "recall-gate".to_string(),
                endpoint,
                model,
                api_key: None,
                dimensions,
            })
        }
        (Some(_), None) | (None, Some(_)) => {
            eprintln!(
                "[recall_gate] warning: both RECALL_GATE_EMBED_URL and RECALL_GATE_EMBED_MODEL are required for hybrid mode; falling back to fts-only"
            );
            None
        }
        (None, None) => None,
    };

    let (mode, embed_model_out, embed_dimensions) = match &embedding_source {
        Some(source) => (
            "hybrid".to_string(),
            source.model.clone(),
            Some(source.dimensions),
        ),
        None => ("fts-only".to_string(), String::new(), None),
    };
    let eval_mode = if context_cache.is_some() {
        "full".to_string()
    } else {
        "local".to_string()
    };

    let mut unique_books = Vec::new();
    let mut seen_books = HashSet::new();
    for question in &questions {
        if seen_books.insert(question.book.clone()) {
            unique_books.push(question.book.clone());
        }
    }

    let library_dir = tempfile::TempDir::new().expect("create temp library dir");
    let db = Db::init(library_dir.path()).expect("initialize temp library db");

    let index_started = Instant::now();
    let mut book_chunks: HashMap<String, Vec<BookChunkRecord>> = HashMap::new();
    let mut book_meta: HashMap<String, BookMeta> = HashMap::new();
    let mut chunk_texts: HashMap<String, String> = HashMap::new();
    let mut chunk_counts: BTreeMap<String, usize> = BTreeMap::new();

    for book_id in &unique_books {
        eprintln!("[recall_gate] importing and indexing {book_id}...");
        let mut meta = import_epub_book(&db, library_dir.path(), &books_dir, book_id);
        let status = ensure_index(&db, book_id)
            .unwrap_or_else(|error| panic!("ensure_index failed for {book_id}: {error}"));
        assert_eq!(
            status,
            IndexStatus::Ready,
            "ensure_index returned {status:?} for {book_id}"
        );
        if meta.language.is_none() {
            let conn = db.reader();
            meta.language = conn
                .query_row(
                    "SELECT language FROM books WHERE id = ?1",
                    params![book_id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .ok()
                .flatten();
        }
        book_meta.insert(book_id.clone(), meta);
        let chunks = load_book_chunks(&db, book_id);
        eprintln!("[recall_gate] {book_id}: {} chunks indexed", chunks.len());
        chunk_counts.insert(book_id.clone(), chunks.len());
        for chunk in &chunks {
            chunk_texts.insert(chunk.id.clone(), chunk.text.clone());
        }
        book_chunks.insert(book_id.clone(), chunks);
    }
    let index_ms = index_started.elapsed().as_millis() as u64;

    let inject_started = Instant::now();
    let (context_cache_model, context_lines_injected) = match &context_cache {
        Some(cache) => {
            let injected = inject_cached_context_lines(&db, &unique_books, cache);
            (Some(cache.model.clone()), injected)
        }
        None => (None, 0),
    };
    let context_inject_ms = inject_started.elapsed().as_millis() as u64;

    let embed_started = Instant::now();
    if let Some(source) = &embedding_source {
        for book_id in &unique_books {
            let book_label = book_id.clone();
            let report = move |done: usize, total: usize| {
                if done == 0 || done == total || done.is_multiple_of(128) {
                    eprintln!("[recall_gate] embed {book_label}: {done}/{total}");
                }
            };
            ensure_embeddings(&db, book_id, source, Some(&report))
                .await
                .unwrap_or_else(|error| panic!("ensure_embeddings failed for {book_id}: {error}"));
        }
    }
    let embed_ms = embed_started.elapsed().as_millis() as u64;

    let query_started = Instant::now();
    let mut embed_query_ns = 0u128;
    let mut retrieve_ns = 0u128;
    let mut results = Vec::with_capacity(questions.len());
    let mut gold_found_count = 0usize;
    let mut rewrites_applied = 0usize;
    let rewrite_cache_model = rewrite_cache.as_ref().map(|cache| cache.model.clone());

    for (index, question) in questions.iter().enumerate() {
        let meta = book_meta.get(&question.book);
        let active_rewrite = rewrite_cache
            .as_ref()
            .and_then(|cache| cache.by_question.get(&question.id))
            .map(|raw| {
                let anti_leakage = AntiLeakageContext {
                    book_title: meta.map(|m| m.title.as_str()),
                    book_author: meta
                        .map(|m| m.author.as_str())
                        .filter(|a| !a.trim().is_empty()),
                    forbidden_terms: &[],
                };
                query_rewrite::sanitize_rewrite(
                    raw.clone(),
                    &question.question,
                    meta.and_then(|m| m.language.as_deref()),
                    &anti_leakage,
                )
            })
            .filter(|rw| !rw.is_empty());

        let (lexical_ids, semantic_lists, vector_score_by_id, fused, adaptive_triggered) =
            if !adaptive_rewrite {
                if let Some(rewrite) = active_rewrite {
                    rewrites_applied += 1;
                    let effective_lexical = rewrite.fts_query_text(&question.question);
                    let vector_inputs = rewrite.vector_inputs(&question.question);
                    let embed_t0 = Instant::now();
                    let weighted_vectors = match &embedding_source {
                        Some(source) => {
                            query_rewrite::query_embeddings_batch(source, &vector_inputs)
                                .await
                                .unwrap_or_else(|error| {
                                    panic!(
                                        "query_embeddings_batch failed for {}: {error}",
                                        question.id
                                    )
                                })
                        }
                        None => Vec::new(),
                    };
                    embed_query_ns += embed_t0.elapsed().as_nanos();

                    let ret_t0 = Instant::now();
                    let ranking = {
                        let conn = db.reader();
                        query_rewrite::rank_hybrid_multi(
                            &conn,
                            &question.book,
                            &effective_lexical,
                            rewrite.lexical_weight(),
                            &weighted_vectors,
                            pool,
                            None,
                        )
                        .unwrap_or_else(|error| {
                            panic!("rank_hybrid_multi failed for {}: {error}", question.id)
                        })
                    };
                    retrieve_ns += ret_t0.elapsed().as_nanos();
                    (
                        ranking.lexical_ids,
                        ranking.semantic_lists,
                        HashMap::new(),
                        ranking.ranked,
                        false,
                    )
                } else {
                    let embed_t0 = Instant::now();
                    let query_vector = match &embedding_source {
                        Some(source) => Some(
                            query_embedding(source, question.question.clone())
                                .await
                                .unwrap_or_else(|error| {
                                    panic!("query_embedding failed for {}: {error}", question.id)
                                }),
                        ),
                        None => None,
                    };
                    embed_query_ns += embed_t0.elapsed().as_nanos();

                    let ret_t0 = Instant::now();
                    let (lexical, semantic_scored) = {
                        let conn = db.reader();
                        let lexical = lexical_ranks_with_limit(
                            &conn,
                            &question.book,
                            &question.question,
                            pool,
                            None,
                        )
                        .unwrap_or_else(|error| {
                            panic!(
                                "lexical_ranks_with_limit failed for {}: {error}",
                                question.id
                            )
                        });
                        let semantic_scored = match query_vector.as_deref() {
                            Some(vector) => {
                                vector_ranks_scored(&conn, &question.book, vector, pool, None)
                                    .unwrap_or_else(|error| {
                                        panic!(
                                            "vector_ranks_scored failed for {}: {error}",
                                            question.id
                                        )
                                    })
                            }
                            None => Vec::new(),
                        };
                        (lexical, semantic_scored)
                    };
                    let lexical_ids: Vec<String> =
                        lexical.iter().map(|(id, _)| id.clone()).collect();
                    let semantic: Vec<String> =
                        semantic_scored.iter().map(|(id, _)| id.clone()).collect();
                    let vector_score_by_id: HashMap<String, f64> =
                        semantic_scored.into_iter().collect();
                    let fused = rrf_merge(&lexical_ids, &semantic);
                    retrieve_ns += ret_t0.elapsed().as_nanos();
                    (
                        lexical_ids,
                        vec![semantic],
                        vector_score_by_id,
                        fused,
                        false,
                    )
                }
            } else {
                // Adaptive mode: run Round-1 on the original question first, evaluate
                // `first_pass_signal` + `is_first_pass_retrieval_weak`, and only apply
                // the cached book-blind rewrite when Round-1 is weak.
                let embed_t0 = Instant::now();
                let query_vector = match &embedding_source {
                    Some(source) => Some(
                        query_embedding(source, question.question.clone())
                            .await
                            .unwrap_or_else(|error| {
                                panic!("query_embedding failed for {}: {error}", question.id)
                            }),
                    ),
                    None => None,
                };
                embed_query_ns += embed_t0.elapsed().as_nanos();

                let ret_t0 = Instant::now();
                let (lexical, semantic_scored) = {
                    let conn = db.reader();
                    let lexical = lexical_ranks_with_limit(
                        &conn,
                        &question.book,
                        &question.question,
                        pool,
                        None,
                    )
                    .unwrap_or_else(|error| {
                        panic!(
                            "lexical_ranks_with_limit failed for {}: {error}",
                            question.id
                        )
                    });
                    let semantic_scored = match query_vector.as_deref() {
                        Some(vector) => {
                            vector_ranks_scored(&conn, &question.book, vector, pool, None)
                                .unwrap_or_else(|error| {
                                    panic!(
                                        "vector_ranks_scored failed for {}: {error}",
                                        question.id
                                    )
                                })
                        }
                        None => Vec::new(),
                    };
                    (lexical, semantic_scored)
                };
                let lexical_ids: Vec<String> = lexical.iter().map(|(id, _)| id.clone()).collect();
                let semantic: Vec<String> =
                    semantic_scored.iter().map(|(id, _)| id.clone()).collect();
                let fused = if semantic.is_empty() {
                    lexical
                } else {
                    rrf_merge(&lexical_ids, &semantic)
                };
                let signal = query_rewrite::first_pass_signal(&fused, &semantic_scored);
                let weak = query_rewrite::is_first_pass_retrieval_weak(signal);
                retrieve_ns += ret_t0.elapsed().as_nanos();

                if weak {
                    if let Some(rewrite) = active_rewrite {
                        rewrites_applied += 1;
                        let effective_lexical = rewrite.fts_query_text(&question.question);
                        let extra_inputs = rewrite.extra_vector_inputs();
                        let embed_t1 = Instant::now();
                        let weighted_vectors = match (&embedding_source, query_vector) {
                            (Some(source), Some(orig_vec)) => {
                                let extra_vecs = if extra_inputs.is_empty() {
                                    Vec::new()
                                } else {
                                    query_rewrite::query_embeddings_batch(source, &extra_inputs)
                                        .await
                                        .unwrap_or_else(|error| {
                                            panic!(
                                                "query_embeddings_batch failed for {}: {error}",
                                                question.id
                                            )
                                        })
                                };
                                let mut combined = Vec::with_capacity(1 + extra_vecs.len());
                                combined.push(query_rewrite::WeightedQueryVector {
                                    vector: orig_vec,
                                    weight: if extra_vecs.is_empty() {
                                        1.0
                                    } else {
                                        rewrite.original_vector_weight()
                                    },
                                });
                                combined.extend(extra_vecs);
                                combined
                            }
                            _ => Vec::new(),
                        };
                        embed_query_ns += embed_t1.elapsed().as_nanos();

                        let ret_t1 = Instant::now();
                        let ranking = {
                            let conn = db.reader();
                            query_rewrite::rank_hybrid_multi(
                                &conn,
                                &question.book,
                                &effective_lexical,
                                rewrite.lexical_weight(),
                                &weighted_vectors,
                                pool,
                                None,
                            )
                            .unwrap_or_else(|error| {
                                panic!("rank_hybrid_multi failed for {}: {error}", question.id)
                            })
                        };
                        retrieve_ns += ret_t1.elapsed().as_nanos();
                        (
                            ranking.lexical_ids,
                            ranking.semantic_lists,
                            HashMap::new(),
                            ranking.ranked,
                            true,
                        )
                    } else {
                        let vector_score_by_id: HashMap<String, f64> =
                            semantic_scored.into_iter().collect();
                        (lexical_ids, vec![semantic], vector_score_by_id, fused, true)
                    }
                } else {
                    let vector_score_by_id: HashMap<String, f64> =
                        semantic_scored.into_iter().collect();
                    (
                        lexical_ids,
                        vec![semantic],
                        vector_score_by_id,
                        fused,
                        false,
                    )
                }
            };

        let fts_rank_by_id: HashMap<&str, usize> = lexical_ids
            .iter()
            .enumerate()
            .map(|(rank, id)| (id.as_str(), rank + 1))
            .collect();
        let mut vector_rank_by_id: HashMap<&str, usize> = HashMap::new();
        for semantic in &semantic_lists {
            for (rank, id) in semantic.iter().enumerate() {
                let one_based = rank + 1;
                vector_rank_by_id
                    .entry(id.as_str())
                    .and_modify(|best| {
                        if one_based < *best {
                            *best = one_based;
                        }
                    })
                    .or_insert(one_based);
            }
        }

        let candidates: Vec<CandidateEntry> = fused
            .into_iter()
            .take(pool)
            .enumerate()
            .map(|(rank, (chunk_id, neg_score))| {
                let text = chunk_texts
                    .get(&chunk_id)
                    .cloned()
                    .unwrap_or_else(|| panic!("missing chunk text for {chunk_id}"));
                let fts_rank = fts_rank_by_id.get(chunk_id.as_str()).copied();
                let vector_rank = vector_rank_by_id.get(chunk_id.as_str()).copied();
                let vector_score = vector_score_by_id.get(chunk_id.as_str()).copied();
                CandidateEntry {
                    chunk_id,
                    text,
                    fts_rank,
                    vector_rank,
                    vector_score,
                    fused_rank: rank + 1,
                    fused_score: positive_rrf_score(neg_score),
                }
            })
            .collect();

        let chunks_for_book = book_chunks
            .get(&question.book)
            .unwrap_or_else(|| panic!("missing loaded chunks for book {}", question.book));
        let gold_chunk_ids = find_gold_chunk_ids(chunks_for_book, &question.gold);
        let gold_found = !gold_chunk_ids.is_empty();
        if gold_found {
            gold_found_count += 1;
        }

        if (index + 1).is_multiple_of(30) || index + 1 == questions.len() {
            eprintln!(
                "[recall_gate] processed {}/{} questions (gold_found so far: {})",
                index + 1,
                questions.len(),
                gold_found_count
            );
        }

        results.push(QuestionCandidates {
            id: question.id.clone(),
            book: question.book.clone(),
            question: question.question.clone(),
            lang: question.lang.clone(),
            question_type: question.question_type.clone(),
            gold: question.gold.clone(),
            gold_found,
            gold_chunk_ids,
            adaptive_triggered,
            candidates,
        });
    }
    let query_ms = query_started.elapsed().as_millis() as u64;
    let embed_query_ms = (embed_query_ns / 1_000_000) as u64;
    let retrieve_ms = (retrieve_ns / 1_000_000) as u64;
    let total_ms = total_started.elapsed().as_millis() as u64;

    CandidatesOutput {
        schema_version: 1,
        eval_mode,
        mode,
        embed_model: embed_model_out,
        embed_dimensions,
        pool,
        context_cache_model,
        context_lines_injected,
        rewrite_cache_model,
        adaptive_rewrite,
        rewrites_applied,
        chunk_counts,
        timings_ms: GateTimingsMs {
            index: index_ms,
            context_inject: context_inject_ms,
            embed: embed_ms,
            embed_query: embed_query_ms,
            retrieve: retrieve_ms,
            query: query_ms,
            total: total_ms,
        },
        questions: results,
    }
}

#[test]
#[ignore = "local 90-question recall regression gate; run via `node scripts/recall-eval/run-recall-gate.mjs`"]
fn run_recall_gate() {
    crate::tls::install_crypto_provider();

    let questions_raw = non_empty_env("RECALL_GATE_QUESTIONS")
        .unwrap_or_else(|| "scripts/recall-eval/questions.json".to_string());
    let books_raw = non_empty_env("RECALL_GATE_BOOKS").expect("RECALL_GATE_BOOKS is not set");
    let out_raw = non_empty_env("RECALL_GATE_OUT").expect("RECALL_GATE_OUT is not set");

    let questions_path = resolve_input_path(&questions_raw);
    let books_dir = resolve_input_path(&books_raw);
    let out_path = PathBuf::from(&out_raw);

    let pool = non_empty_env("RECALL_GATE_POOL")
        .map(|value| {
            value
                .parse::<usize>()
                .unwrap_or_else(|error| panic!("invalid RECALL_GATE_POOL={value:?}: {error}"))
        })
        .unwrap_or(DEFAULT_POOL);
    assert!(pool >= 1, "RECALL_GATE_POOL must be >= 1, got {pool}");

    let embed_url = non_empty_env("RECALL_GATE_EMBED_URL");
    let embed_model = non_empty_env("RECALL_GATE_EMBED_MODEL");
    let embed_dim = non_empty_env("RECALL_GATE_EMBED_DIM").map(|value| {
        value
            .parse::<usize>()
            .unwrap_or_else(|error| panic!("invalid RECALL_GATE_EMBED_DIM={value:?}: {error}"))
    });
    let context_cache = non_empty_env("RECALL_GATE_CONTEXT_CACHE").map(|raw_path| {
        let path = resolve_input_path(&raw_path);
        let text = std::fs::read_to_string(&path).unwrap_or_else(|error| {
            panic!(
                "read RECALL_GATE_CONTEXT_CACHE ({}): {error}",
                path.display()
            )
        });
        parse_context_cache(&text).unwrap_or_else(|error| {
            panic!(
                "parse RECALL_GATE_CONTEXT_CACHE ({}): {error}",
                path.display()
            )
        })
    });
    let rewrite_cache = non_empty_env("RECALL_GATE_REWRITE_CACHE").map(|raw_path| {
        let path = resolve_input_path(&raw_path);
        let text = std::fs::read_to_string(&path).unwrap_or_else(|error| {
            panic!(
                "read RECALL_GATE_REWRITE_CACHE ({}): {error}",
                path.display()
            )
        });
        parse_rewrite_cache(&text).unwrap_or_else(|error| {
            panic!(
                "parse RECALL_GATE_REWRITE_CACHE ({}): {error}",
                path.display()
            )
        })
    });

    let adaptive_rewrite = non_empty_env("RECALL_GATE_ADAPTIVE_REWRITE")
        .is_some_and(|value| matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes"));

    let questions_json = std::fs::read_to_string(&questions_path).unwrap_or_else(|error| {
        panic!(
            "read RECALL_GATE_QUESTIONS ({}): {error}",
            questions_path.display()
        )
    });
    let questions: Vec<EvalQuestion> = serde_json::from_str(&questions_json)
        .unwrap_or_else(|error| panic!("parse {}: {error}", questions_path.display()));

    let output = tauri::async_runtime::block_on(run_pipeline(
        questions,
        books_dir,
        pool,
        embed_url,
        embed_model,
        embed_dim,
        context_cache,
        rewrite_cache,
        adaptive_rewrite,
    ));

    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .unwrap_or_else(|error| panic!("create {}: {error}", parent.display()));
        }
    }
    let serialized =
        serde_json::to_string_pretty(&output).expect("serialize recall gate candidates.json");
    std::fs::write(&out_path, serialized)
        .unwrap_or_else(|error| panic!("write {}: {error}", out_path.display()));

    let gold_hits = output.questions.iter().filter(|q| q.gold_found).count();
    eprintln!(
        "[recall_gate] done: eval_mode={} mode={} embed_model={:?} pool={} context_injected={} adaptive={} rewrites_applied={} questions={} gold_found={}/{} embed_query_ms={} retrieve_ms={} total_ms={} out={}",
        output.eval_mode,
        output.mode,
        output.embed_model,
        output.pool,
        output.context_lines_injected,
        output.adaptive_rewrite,
        output.rewrites_applied,
        output.questions.len(),
        gold_hits,
        output.questions.len(),
        output.timings_ms.embed_query,
        output.timings_ms.retrieve,
        output.timings_ms.total,
        out_path.display()
    );
}

#[test]
fn gold_matching_handles_exact_prefix_and_typographic_quotes() {
    let make_chunk = |id: &str, text: &str| BookChunkRecord {
        id: id.to_string(),
        text: text.to_string(),
        normalized: normalize_for_gold_match(text),
        punctuation_normalized: normalize_punctuation_fallback(text),
    };
    let chunks = vec![
        make_chunk(
            "c1",
            "He is a gentleman; I am a gentleman's daughter; so far we are equal.",
        ),
        make_chunk(
            "c2",
            "She stared, coloured, doubted, and was silent. This he considered sufficient encouragement.",
        ),
    ];

    assert_eq!(
        find_gold_chunk_ids(&chunks, "She stared,   coloured, doubted, and was silent."),
        vec!["c2"]
    );
    // Curly apostrophe in gold vs ASCII apostrophe in chunk falls back cleanly.
    assert_eq!(
        find_gold_chunk_ids(
            &chunks,
            "He is a gentleman; I am a gentleman\u{2019}s daughter; so far we are equal."
        ),
        vec!["c1"]
    );
    // Long excerpt spanning past a chunk boundary falls back to its 8-word prefix.
    assert_eq!(
        find_gold_chunk_ids(
            &chunks,
            "She stared, coloured, doubted, and was silent. This he considered extra trailing text"
        ),
        vec!["c2"]
    );
}

#[test]
fn context_cache_parses_structured_and_flat_formats() {
    let structured = r#"{
        "model": "claude-haiku-5-5",
        "entries": {
            "pg1342:0": { "book": "pg1342", "chunk_index": 0, "raw": "\"This passage describes Darcy's proposal.\"" },
            "pg84:12": { "book": "pg84", "chunk_index": 12, "context_line": "Victor creates the creature in Ingolstadt" }
        }
    }"#;
    let parsed = parse_context_cache(structured).expect("parse structured cache");
    assert_eq!(parsed.model, "claude-haiku-5-5");
    assert_eq!(
        parsed
            .by_chunk
            .get(&("pg1342".to_string(), 0))
            .map(String::as_str),
        Some("Darcy's proposal.")
    );
    assert_eq!(
        parsed
            .by_chunk
            .get(&("pg84".to_string(), 12))
            .map(String::as_str),
        Some("Victor creates the creature in Ingolstadt")
    );

    let flat = r#"{ "pg1661:5": "Holmes examines the Red-Headed League advertisement" }"#;
    let parsed_flat = parse_context_cache(flat).expect("parse flat cache");
    assert_eq!(
        parsed_flat
            .by_chunk
            .get(&("pg1661".to_string(), 5))
            .map(String::as_str),
        Some("Holmes examines the Red-Headed League advertisement")
    );
}

#[test]
fn clean_cached_context_strips_quotes_leadins_and_caps_length() {
    assert_eq!(
        clean_cached_context_line("这段讲的是：达西向伊丽莎白求婚。"),
        "达西向伊丽莎白求婚。"
    );
    let long = format!(
        "{} destined for her daughter",
        "word ".repeat(CONTEXT_LINE_MAX_CHARS / 5 - 1)
    );
    let cleaned = clean_cached_context_line(&long);
    assert!(cleaned.chars().count() <= CONTEXT_LINE_MAX_CHARS);
    assert!(cleaned.ends_with("word"), "cut mid-word: {cleaned:?}");
}

#[test]
fn clean_cached_context_preserves_lines_up_to_shared_320_char_cap() {
    assert_eq!(CONTEXT_LINE_MAX_CHARS, 320);
    let line_280 = format!("{}tail", "word ".repeat(55));
    assert_eq!(line_280.chars().count(), 279);
    assert_eq!(clean_cached_context_line(&line_280), line_280);
}

#[test]
fn normalize_embedding_endpoint_handles_bare_and_v1_urls() {
    assert_eq!(
        normalize_embedding_endpoint("http://127.0.0.1:8093"),
        "http://127.0.0.1:8093/v1/embeddings"
    );
    assert_eq!(
        normalize_embedding_endpoint("http://127.0.0.1:8093/v1"),
        "http://127.0.0.1:8093/v1/embeddings"
    );
    assert_eq!(
        normalize_embedding_endpoint("http://127.0.0.1:8093/v1/embeddings"),
        "http://127.0.0.1:8093/v1/embeddings"
    );
}

#[test]
fn rewrite_cache_parses_structured_flat_short_keys_and_drops_local_scopes() {
    let structured = r#"{
        "model": "mlx-community/Qwen4-35B-A3B-4bit",
        "entries": {
            "pp-01": {
                "scope": "generic",
                "translated_query": "Why did he refuse to dance?",
                "keywords": "refuse dance ball pride",
                "hyde_passage": "The proud gentleman stood apart at the assembly."
            },
            "pp-02": {
                "scope": "passage",
                "translated_query": "should be skipped",
                "keywords": "skipped",
                "hyde_passage": "skipped"
            },
            "pp-03": {
                "t": "",
                "k": ["vanity", "judgment"],
                "h": "She realized her first impression had been mistaken."
            }
        }
    }"#;
    let parsed = parse_rewrite_cache(structured).expect("parse structured rewrite cache");
    assert_eq!(parsed.model, "mlx-community/Qwen4-35B-A3B-4bit");
    assert_eq!(parsed.by_question.len(), 2);
    assert_eq!(
        parsed.by_question["pp-01"].translated_query,
        "Why did he refuse to dance?"
    );
    assert!(!parsed.by_question.contains_key("pp-02"));
    assert_eq!(parsed.by_question["pp-03"].keywords, "vanity judgment");

    let flat = r#"{ "sh-01": { "t": "fire alarm", "k": "alarm smoke", "h": "Smoke rose in the parlor." } }"#;
    let parsed_flat = parse_rewrite_cache(flat).expect("parse flat rewrite cache");
    assert_eq!(
        parsed_flat.by_question["sh-01"].translated_query,
        "fire alarm"
    );
}
