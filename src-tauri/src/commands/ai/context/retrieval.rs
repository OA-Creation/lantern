//! Retrieval for a question about the book, shared by chat and X-Ray: resolve
//! the names in it (taught and automatic aliases, under the reading cutoff),
//! then search the index — hybrid when the book has vectors, BM25 otherwise —
//! or, when the caller decided the whole book fits, take all of it.

use super::super::chat::retrieval_queries;
use super::chat::ChatEnv;
use crate::ai::grounding::{
    self, aliases::AliasResolution, query_rewrite::QueryRewrite, retrieve::SpoilerCutoff,
    RetrievedChunk,
};
use crate::db::Db;
use crate::error::{AppError, AppResult};

/// How one question is searched.
#[derive(Debug, Clone)]
pub(in crate::commands::ai) struct RetrievalPlan {
    /// Token budget for the excerpts.
    pub budget: usize,
    /// Reading-protection cutoff; `None` searches the whole book.
    pub cutoff: Option<SpoilerCutoff>,
    /// The reader turned vector retrieval on (`ai_vector_retrieval`).
    pub vector_enabled: bool,
    /// Inject the whole book (up to the cutoff) instead of searching.
    pub full_text: bool,
    /// Optional book-blind `T+K+H` query rewrite for multi-query RRF retrieval.
    /// `None` or empty keeps the single-query path unchanged.
    pub rewrite: Option<QueryRewrite>,
}

/// Find the excerpts that answer `question`, and who its names were taken to
/// mean. `on_aliases` hears the resolution as soon as it is known and again if
/// description matching (which needs the query vector) adds to it, so a
/// caller can tell the reader before the search finishes.
pub(in crate::commands::ai) async fn retrieve_for_question<E: ChatEnv>(
    db: &Db,
    env: &E,
    book_id: &str,
    question: &str,
    plan: RetrievalPlan,
    on_aliases: &mut (dyn FnMut(&AliasResolution) + Send),
) -> AppResult<(Vec<RetrievedChunk>, AliasResolution)> {
    let RetrievalPlan {
        budget,
        cutoff,
        vector_enabled,
        full_text,
        rewrite,
    } = plan;
    let active_rewrite = rewrite.filter(|rw| !rw.is_empty());
    // Zero-model-call, so it runs whatever strategy this turn uses: the reader
    // gets the same "who did you mean" disclosure either way (only the lexical
    // arm below ever consults it).
    let mut alias_resolution = {
        let conn = db.reader();
        grounding::aliases::resolve_with_cutoff(&conn, book_id, question, cutoff)?
    };
    on_aliases(&alias_resolution);
    let (vector_query, mut lexical_query) = retrieval_queries(question, &alias_resolution);
    let (query_vector, weighted_vectors) = if vector_enabled && !full_text {
        let batch_inputs = active_rewrite
            .as_ref()
            .map(|rw| rw.vector_inputs(&vector_query))
            .filter(|inputs| inputs.len() > 1);
        if let Some(inputs) = batch_inputs {
            (None, env.query_embeddings_batch(book_id, inputs).await)
        } else {
            (
                env.query_embedding(book_id, vector_query.clone()).await,
                None,
            )
        }
    } else {
        if !full_text {
            env.maybe_upgrade_context_lines(book_id);
        }
        (None, None)
    };
    // Pass two. `kind = 'description'` rows ("那个爱占小便宜的牧师") cannot be
    // found by the substring scan above, so they are matched by cosine
    // similarity — only possible once the query vector exists. When there is
    // no vector (full text, vector retrieval off, an unembedded book, a failed
    // embedding call) description matching does not happen this turn; it is
    // never worth a second network call.
    let primary_vector = query_vector.as_deref().or_else(|| {
        weighted_vectors
            .as_ref()
            .and_then(|vectors| vectors.first())
            .map(|first| first.vector.as_slice())
    });
    let matched_descriptions = match primary_vector {
        Some(vector) => {
            let conn = db.reader();
            grounding::aliases::resolve_descriptions_with_cutoff(
                &conn,
                book_id,
                vector,
                &mut alias_resolution,
                cutoff,
            )
            .unwrap_or_else(|error| {
                log::warn!("description alias resolution failed: {error}");
                false
            })
        }
        None => false,
    };
    if matched_descriptions {
        // Pass two only adds canonicals, so the lexical query is recomputed by
        // the same rule. `vector_query` is not: the embedding is already made,
        // and by `retrieval_queries`' contract it was never the expansion.
        lexical_query = retrieval_queries(question, &alias_resolution).1;
        on_aliases(&alias_resolution);
    }
    let (effective_lexical_query, lexical_weight) = match active_rewrite.as_ref() {
        Some(rw) => (rw.fts_query_text(&lexical_query), rw.lexical_weight()),
        None => (lexical_query, grounding::query_rewrite::WEIGHT_LEXICAL),
    };
    let db = db.clone();
    let book_id = book_id.to_string();
    let excerpts = tauri::async_runtime::spawn_blocking(move || {
        if !full_text {
            grounding::index::ensure_book_fts_current(&db, &book_id)?;
        }
        let conn = db.reader();
        if full_text {
            return grounding::retrieve::retrieve_all(&conn, &book_id, cutoff);
        }
        if let Some(weighted_vectors) = weighted_vectors {
            match grounding::query_rewrite::hybrid_retrieve_multi_with_lexical_weight(
                &conn,
                &book_id,
                &effective_lexical_query,
                lexical_weight,
                &weighted_vectors,
                budget,
                cutoff,
            ) {
                Ok(excerpts) => return Ok(excerpts),
                Err(error) => {
                    log::warn!("grounding multi-query retrieval failed, using BM25: {error}");
                }
            }
        } else if let Some(query_vector) = query_vector {
            match grounding::vector::hybrid_retrieve(
                &conn,
                &book_id,
                &effective_lexical_query,
                &query_vector,
                budget,
                cutoff,
            ) {
                Ok(excerpts) => return Ok(excerpts),
                Err(error) => {
                    log::warn!("grounding hybrid retrieval failed, using BM25: {error}");
                }
            }
        }
        grounding::retrieve::retrieve_with_policy(
            &conn,
            &book_id,
            &effective_lexical_query,
            grounding::CHAT_RETRIEVAL_MAX_HITS,
            budget,
            cutoff,
            grounding::CHAT_NEIGHBOR_EXPAND_TOP_N,
        )
    })
    .await
    .map_err(|error| AppError::Other(error.to_string()))??;
    Ok((excerpts, alias_resolution))
}

#[cfg(test)]
mod tests {
    use std::future::Future;

    use rusqlite::params;

    use super::*;
    use crate::ai::grounding::query_rewrite::AntiLeakageContext;
    use crate::ai::grounding::segment::{segment_for_fts, SegmentMode};
    use crate::commands::ai::chat::AliasDisclosurePayload;
    use crate::commands::ai::intent::TurnPreparation;

    struct Offline;

    impl ChatEnv for Offline {
        fn prepare_turn(
            &self,
            _: &str,
            _: Option<&str>,
            _: &AntiLeakageContext<'_>,
        ) -> impl Future<Output = TurnPreparation> + Send {
            std::future::ready(TurnPreparation::default())
        }
        fn query_embedding(
            &self,
            _: &str,
            _: String,
        ) -> impl Future<Output = Option<Vec<f32>>> + Send {
            std::future::ready(None)
        }
        fn alias_disclosed(&self, _: &AliasDisclosurePayload) {}
        fn grounding_status(&self, _: &str) {}
        fn schedule_index(&self, _: &str) {}
    }

    fn library() -> (tempfile::TempDir, Db) {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, format, render_format,
                                    progress, created_at, updated_at)
                 VALUES ('b1', 'Pride and Prejudice', 'Jane Austen', '/tmp/b1', 'epub', 'epub',
                         0, 0, 0)",
                [],
            )
            .unwrap();
            // Leave a chunk gap between c0 and the unrelated chunk so
            // `retrieve_ranked`'s ±1 same-section neighbor merge keeps c0
            // separate while `full_text` still sees both section-0 chunks.
            for (index, section, text) in [
                (0, 0, "Mr. Darcy walked into the room and said nothing."),
                (2, 0, "The weather at Netherfield was fine."),
                (3, 3, "Mr. Darcy wrote a long letter."),
            ] {
                let id = format!("c{index}");
                conn.execute(
                    "INSERT INTO book_chunks_fts (seg_text, seg_context, chunk_id, book_id)
                     VALUES (?1, '', ?2, 'b1')",
                    params![segment_for_fts(text, SegmentMode::Index), id],
                )
                .unwrap();
                let fts_rowid = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO book_chunks
                         (id, book_id, chunk_index, section_index, section_title, text, snippet,
                          token_estimate, created_at, fts_rowid)
                     VALUES (?1, 'b1', ?2, ?3, 'Chapter', ?4, ?4, 20, 0, ?5)",
                    params![id, index, section, text, fts_rowid],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO book_person_aliases
                     (id, book_id, canonical, alias, source, mentions, created_at)
                 VALUES ('a1', 'b1', 'Mr. Darcy', '达西', 'user', 2, 0)",
                [],
            )
            .unwrap();
        }
        (dir, db)
    }

    fn plan(cutoff: Option<SpoilerCutoff>) -> RetrievalPlan {
        RetrievalPlan {
            budget: grounding::RETRIEVAL_BUDGET_TOKENS,
            cutoff,
            vector_enabled: true,
            full_text: false,
            rewrite: None,
        }
    }

    #[test]
    fn a_name_from_the_alias_table_finds_the_person_under_the_cutoff() {
        let (_dir, db) = library();
        let mut heard = 0;
        let (excerpts, resolution) = tauri::async_runtime::block_on(retrieve_for_question(
            &db,
            &Offline,
            "b1",
            "达西",
            plan(Some(SpoilerCutoff::Section(0))),
            &mut |_| heard += 1,
        ))
        .unwrap();
        assert_eq!(heard, 1);
        assert!(resolution.expanded_query.contains("Mr. Darcy"));
        let texts: Vec<&str> = excerpts.iter().map(|chunk| chunk.text.as_str()).collect();
        assert!(texts.contains(&"Mr. Darcy walked into the room and said nothing."));
        assert!(
            !texts.contains(&"Mr. Darcy wrote a long letter."),
            "{texts:?}"
        );
    }

    #[test]
    fn full_text_takes_the_whole_book_up_to_the_cutoff() {
        let (_dir, db) = library();
        let (excerpts, _) = tauri::async_runtime::block_on(retrieve_for_question(
            &db,
            &Offline,
            "b1",
            "anything",
            RetrievalPlan {
                full_text: true,
                ..plan(Some(SpoilerCutoff::Section(0)))
            },
            &mut |_| {},
        ))
        .unwrap();
        assert_eq!(excerpts.len(), 2);
    }

    #[test]
    fn post_migration_question_rebuilds_only_queried_book_before_background_fts_finishes() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            for (id, title) in [("b1", "Pride and Prejudice"), ("b2", "Frankenstein")] {
                conn.execute(
                    "INSERT INTO books (id, title, author, file_path, format, render_format,
                                        progress, created_at, updated_at)
                     VALUES (?1, ?2, 'Author', '/tmp/book', 'epub', 'epub', 0, 0, 0)",
                    params![id, title],
                )
                .unwrap();
            }
            // Simulate an upgraded DB right after migration 095: `book_chunks_fts`
            // is empty, `fts_rowid` is NULL, `fts_rebuild_state` is empty, and
            // `book_chunks` retains its paid `context_line` values.
            conn.execute(
                "INSERT INTO book_chunks
                     (id, book_id, chunk_index, section_index, section_title, text, snippet,
                      token_estimate, created_at, context_line, fts_rowid)
                 VALUES
                 ('c1', 'b1', 0, 0, 'Chapter 1',
                  'He was walking through the gardens of Pemberley.', 'He was walking', 20, 0,
                  'Mr. Darcy reflecting on Elizabeth''s refusal', NULL),
                 ('c2', 'b2', 0, 0, 'Chapter 1',
                  'The monster vanished across the frozen glacier.', 'The monster', 20, 0,
                  'Victor Frankenstein chasing his creation', NULL)",
                [],
            )
            .unwrap();
            conn.execute("DELETE FROM book_chunks_fts", []).unwrap();
            conn.execute("DELETE FROM fts_rebuild_state", []).unwrap();
        }

        // Question arrives before the background whole-library rebuild finishes:
        // must not return 0 hits, and must rebuild only `b1` (leaving `b2` for
        // the background job).
        let (excerpts, _) = tauri::async_runtime::block_on(retrieve_for_question(
            &db,
            &Offline,
            "b1",
            "Darcy’s Pemberley",
            plan(None),
            &mut |_| {},
        ))
        .unwrap();
        assert_eq!(excerpts.len(), 1);
        assert_eq!(excerpts[0].chunk_id, "c1");

        let conn = db.reader();
        let b1_fts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunks_fts WHERE book_id = 'b1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let b2_fts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunks_fts WHERE book_id = 'b2'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let preserved_ctx: Option<String> = conn
            .query_row(
                "SELECT context_line FROM book_chunks WHERE id = 'c1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(b1_fts, 1);
        assert_eq!(
            b2_fts, 0,
            "foreground retrieval must rebuild only the queried book, not block on the whole library"
        );
        assert_eq!(
            preserved_ctx.as_deref(),
            Some("Mr. Darcy reflecting on Elizabeth's refusal")
        );
    }
}
