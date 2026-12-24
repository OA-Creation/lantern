//! Collecting a book's relationships, one passage a request.
//!
//! A passage is whole chunks of one section, about `PASSAGE_TOKENS` together:
//! small passages leave fewer people out than one big request, and a failure
//! costs one of them. What comes back is checked (`checks`) and saved with its
//! place (`store`). Every answer is on file (`paid`), usable or not, and that file
//! is what says whether a passage has been asked about.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use rusqlite::{params, Connection};

use super::checks::{read_answer, PassageChunk, MAX_OUTPUT_TOKENS, PROMPT, PROMPT_VERSION};
use super::store::{self, find_word, Passage, PassageResult};
use crate::ai::grounding::{paid, spoiler, summarize::SECTIONS_AHEAD};
use crate::ai::router;
use crate::commands::ai::ChatMessage;
use crate::commands::pregloss::CallFailures;
use crate::db::Db;
use crate::error::{AppError, AppResult};

const PASSAGE_TOKENS: usize = 3_000;
/// A title page or a dedication relates nobody.
const SHORT_PASSAGE_TOKENS: usize = 50;

/// One passage as it is asked about.
struct Cut {
    key: String,
    section_index: i64,
    first_chunk_index: i64,
    tokens: usize,
    chunks: Vec<PassageChunk>,
}

impl Cut {
    fn messages(&self) -> Vec<ChatMessage> {
        let text: Vec<_> = self
            .chunks
            .iter()
            .map(|chunk| chunk.text.as_str())
            .collect();
        let message = |role: &str, content: String| ChatMessage {
            role: role.to_string(),
            content,
        };
        vec![
            message("system", PROMPT.to_string()),
            message("user", text.join("\n\n")),
        ]
    }

    fn names_one_of(&self, names: &[String]) -> bool {
        self.chunks.iter().any(|chunk| {
            names
                .iter()
                .any(|name| find_word(&chunk.text, name, usize::MAX))
        })
    }
}

fn not_ready() -> AppError {
    AppError::Other("AI_INDEX_NOT_READY".to_string())
}

fn cut_book(conn: &Connection, book_id: &str) -> AppResult<Vec<Cut>> {
    let mut statement = conn.prepare(
        "SELECT c.id, c.section_index, c.chunk_index, c.token_estimate, c.text
         FROM book_chunks c JOIN book_index_state s ON s.book_id = c.book_id
         WHERE c.book_id = ?1 AND s.status = 'ready' ORDER BY c.chunk_index",
    )?;
    let mut rows = statement.query(params![book_id])?;
    let mut cuts: Vec<Cut> = Vec::new();
    while let Some(row) = rows.next()? {
        let section_index = row.get(1)?;
        let tokens = row.get::<_, i64>(3)? as usize;
        let chunk = PassageChunk {
            id: row.get(0)?,
            text: row.get(4)?,
        };
        match cuts.last_mut() {
            Some(cut)
                if cut.section_index == section_index && cut.tokens + tokens <= PASSAGE_TOKENS =>
            {
                cut.tokens += tokens;
                cut.chunks.push(chunk);
            }
            _ => cuts.push(Cut {
                key: String::new(),
                section_index,
                first_chunk_index: row.get(2)?,
                tokens,
                chunks: vec![chunk],
            }),
        }
    }
    if cuts.is_empty() {
        return Err(not_ready());
    }
    for cut in &mut cuts {
        cut.key = paid::input_sha256(&cut.messages(), Some(MAX_OUTPUT_TOKENS));
    }
    Ok(cuts)
}

/// What a run is for.
#[derive(Clone, Copy)]
pub(crate) enum Run<'a> {
    /// The reader opened the card of a person with these names: what they have
    /// read, the nearest passages with that person first, then a few chapters
    /// ahead. A passage that came to nothing before is left alone.
    Follow { names: &'a [String] },
    /// 「整理整本书」.
    WholeBook,
}

/// The passages `run` still has to ask about, in the order it asks.
fn still_to_ask(conn: &Connection, book_id: &str, run: Run<'_>) -> AppResult<Vec<Cut>> {
    let mut cuts = Vec::new();
    for cut in cut_book(conn, book_id)? {
        let open = match store::passage_state(conn, book_id, &cut.key)? {
            Some(true) => false,
            Some(false) => matches!(run, Run::WholeBook),
            None => true,
        };
        if open {
            cuts.push(cut);
        }
    }
    if let Run::Follow { names } = run {
        let at = spoiler::reading_section(conn, book_id)?;
        cuts.retain(|cut| cut.section_index <= at + SECTIONS_AHEAD);
        cuts.sort_by_cached_key(|cut| {
            let place = cut.first_chunk_index;
            if cut.section_index > at {
                (2, place)
            } else if cut.names_one_of(names) {
                (0, -place)
            } else {
                (1, -place)
            }
        });
    }
    Ok(cuts)
}

/// The same thing asked for twice at once is one request: the second waits,
/// and finds what the first came to.
pub(super) fn turn(db: &Db, book_id: &str, key: &str) -> Arc<tokio::sync::Mutex<()>> {
    type Turns = HashMap<(usize, String, String), Weak<tokio::sync::Mutex<()>>>;
    static TURNS: OnceLock<Mutex<Turns>> = OnceLock::new();
    let mut turns = TURNS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    turns.retain(|_, turn| turn.strong_count() > 0);
    let library = Arc::as_ptr(&db.conn) as usize;
    let slot = turns
        .entry((library, book_id.to_string(), key.to_string()))
        .or_default();
    slot.upgrade().unwrap_or_else(|| {
        let turn = Arc::default();
        *slot = Arc::downgrade(&turn);
        turn
    })
}

/// Ask about one passage and save what holds up. `false` when the answer
/// could not be used.
#[allow(clippy::too_many_arguments)]
async fn ask_one<F, Fut>(
    db: &Db,
    book_id: &str,
    run: Run<'_>,
    started: i64,
    cut: &Cut,
    model: &str,
    calls: &CallFailures,
    ask: &F,
) -> AppResult<bool>
where
    F: Fn(Vec<ChatMessage>) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    let turn = turn(db, book_id, &cut.key);
    let _turn = turn.lock().await;
    let (first, last) = (&cut.chunks[0].id, &cut.chunks[cut.chunks.len() - 1].id);
    let read = |answer: &str| {
        read_answer(answer, &cut.chunks, |name| {
            store::printed_before(&db.reader(), book_id, name, cut.first_chunk_index)
                .unwrap_or(false)
        })
    };
    let on_file = {
        let conn = db.reader();
        if store::passage_state(&conn, book_id, &cut.key)? == Some(true) {
            return Ok(true);
        }
        if !store::is_current(&conn, book_id, first)? {
            return Err(not_ready());
        }
        paid::asked(&conn, book_id, paid::Kind::Relations, &cut.key)?
    };
    // An answer that could not be used is an answer too, except to a
    // 「整理整本书」 that began after it.
    let on_file = on_file.filter(|asked| {
        matches!(run, Run::Follow { .. })
            || (started..=crate::time::now_ms()).contains(&asked.at)
            || read(&asked.output).is_some()
    });
    let (answer, model, is_new) = match on_file {
        Some(asked) => (asked.output, asked.model, false),
        None if cut.tokens < SHORT_PASSAGE_TOKENS => ("NONE".to_string(), String::new(), false),
        None => {
            calls.check()?;
            match calls.keep(ask(cut.messages()).await) {
                Ok(answer) => (answer, model.to_string(), true),
                // Refused, or broken off at the limit: asked again, this passage
                // would most likely come to the same, and be paid for.
                Err(error) if router::is_about_this_answer(&error) => {
                    (String::new(), model.to_string(), true)
                }
                Err(error) => return Err(error),
            }
        }
    };
    let relations = read(&answer);
    let result = match &relations {
        Some(relations) => PassageResult::Done {
            relations,
            model: &model,
            prompt_version: PROMPT_VERSION,
        },
        None => PassageResult::Failed,
    };
    let passage = Passage {
        key: &cut.key,
        first_chunk_id: first,
        last_chunk_id: last,
    };
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    // Kept for the book's next index if this one is gone, not for a book that is.
    if is_new
        && conn
            .prepare_cached("SELECT 1 FROM books WHERE id = ?1")?
            .exists(params![book_id])?
    {
        let key = paid::Key {
            kind: paid::Kind::Relations,
            input_sha256: cut.key.clone(),
            model: model.clone(),
        };
        paid::store(&conn, book_id, &key, &answer)?;
    }
    if !store::save_passage(&mut conn, book_id, &passage, &result)? {
        return Err(not_ready());
    }
    Ok(relations.is_some())
}

#[cfg(test)]
#[path = "collect_tests.rs"]
mod tests;
