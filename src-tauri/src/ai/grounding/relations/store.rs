//! The four relationship tables (migration 105).
//!
//! Every read takes how far the reader has got, with the whole book as a
//! choice somebody wrote down, so no caller can forget to say.

use rusqlite::{params, Connection, Row};

use crate::ai::grounding::retrieve::SpoilerCutoff;
use crate::error::AppResult;

/// How far a read may see. A cutoff is as fine as `SpoilerCutoff` is: an EPUB
/// prefix admits the whole chunk it names, so a caller whose reader is still
/// inside that chunk passes the one before it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReadUpTo {
    WholeBook,
    Position(SpoilerCutoff),
}

impl ReadUpTo {
    fn admits(self, section_index: i64, chunk_index: i64, char_end: Option<i64>) -> bool {
        match self {
            Self::WholeBook => true,
            Self::Position(cutoff) => {
                cutoff.allows_complete_chunk_at(section_index, chunk_index, char_end)
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Relation {
    pub(crate) id: String,
    pub(crate) kind: String,
    pub(crate) a_printed: String,
    pub(crate) b_printed: String,
    pub(crate) tie_word: String,
    pub(crate) note: Option<String>,
    pub(crate) note_language: Option<String>,
    pub(crate) said_by: Option<String>,
    pub(crate) basis: String,
    pub(crate) quote: String,
    pub(crate) chunk_id: String,
    pub(crate) section_index: i64,
    pub(crate) chunk_index: i64,
    pub(crate) char_start: Option<i64>,
    pub(crate) char_end: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RelationChange {
    pub(crate) relation_id: String,
    pub(crate) status: String,
    pub(crate) quote: String,
    pub(crate) said_by: Option<String>,
    pub(crate) section_index: i64,
    pub(crate) chunk_index: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NameLink {
    pub(crate) name_a: String,
    pub(crate) name_b: String,
    pub(crate) verdict: String,
    pub(crate) quote: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PassageState {
    pub(crate) key: String,
    pub(crate) done: bool,
}

/// Rows of one table in reading order, without those past `upto`. The query
/// must select `section_index`, `chunk_index` and `char_end`.
fn read<T>(
    conn: &Connection,
    sql: &str,
    book_id: &str,
    upto: ReadUpTo,
    row_to: impl Fn(&Row<'_>) -> rusqlite::Result<T>,
) -> AppResult<Vec<T>> {
    let mut statement = conn.prepare_cached(sql)?;
    let mut rows = statement.query(params![book_id])?;
    let mut found = Vec::new();
    while let Some(row) = rows.next()? {
        if upto.admits(
            row.get("section_index")?,
            row.get("chunk_index")?,
            row.get("char_end")?,
        ) {
            found.push(row_to(row)?);
        }
    }
    Ok(found)
}

pub(crate) fn relations(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
) -> AppResult<Vec<Relation>> {
    let sql = "SELECT * FROM book_relations WHERE book_id = ?1
               ORDER BY chunk_index, char_start, rowid";
    read(conn, sql, book_id, upto, |row| {
        Ok(Relation {
            id: row.get("id")?,
            kind: row.get("type")?,
            a_printed: row.get("a_printed")?,
            b_printed: row.get("b_printed")?,
            tie_word: row.get("tie_word")?,
            note: row.get("note")?,
            note_language: row.get("note_language")?,
            said_by: row.get("said_by")?,
            basis: row.get("basis")?,
            quote: row.get("quote")?,
            chunk_id: row.get("chunk_id")?,
            section_index: row.get("section_index")?,
            chunk_index: row.get("chunk_index")?,
            char_start: row.get("char_start")?,
            char_end: row.get("char_end")?,
        })
    })
}

pub(crate) fn changes(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
) -> AppResult<Vec<RelationChange>> {
    let sql = "SELECT * FROM book_relation_changes WHERE book_id = ?1
               ORDER BY chunk_index, char_start, rowid";
    read(conn, sql, book_id, upto, |row| {
        Ok(RelationChange {
            relation_id: row.get("relation_id")?,
            status: row.get("status")?,
            quote: row.get("quote")?,
            said_by: row.get("said_by")?,
            section_index: row.get("section_index")?,
            chunk_index: row.get("chunk_index")?,
        })
    })
}

pub(crate) fn name_links(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
) -> AppResult<Vec<NameLink>> {
    let sql = "SELECT * FROM book_name_links WHERE book_id = ?1 ORDER BY chunk_index, rowid";
    read(conn, sql, book_id, upto, |row| {
        Ok(NameLink {
            name_a: row.get("name_a")?,
            name_b: row.get("name_b")?,
            verdict: row.get("verdict")?,
            quote: row.get("quote")?,
        })
    })
}

/// Passages the reader has got into: placed by their first chunk, because a
/// passage half read already matters to what the reader may be shown.
pub(crate) fn passages(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
) -> AppResult<Vec<PassageState>> {
    let sql = "SELECT p.passage_key, p.state, c.section_index, c.chunk_index, c.char_end
               FROM book_relation_passages p
               JOIN book_chunks c ON c.book_id = p.book_id AND c.chunk_index = p.first_chunk_index
               WHERE p.book_id = ?1 ORDER BY c.chunk_index";
    read(conn, sql, book_id, upto, |row| {
        Ok(PassageState {
            key: row.get("passage_key")?,
            done: row.get::<_, String>("state")? == "done",
        })
    })
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
