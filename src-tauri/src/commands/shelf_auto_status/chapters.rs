//! 「整理这本书」 for some chapters of a book rather than all of it.
//!
//! Chapter by chapter: the reading aids, the passage locators and the
//! summary; the overview once, after the last. The people and their
//! relationships need the whole book and are left out.
//!
//! Which chapters were asked for and which are ready is one local setting per
//! book, not part of the ledger. A job in the ledger's `done` stands for the
//! whole book, so chapters noted there would keep 「整理整本书」 from doing the
//! rest; and an older version, which knows nothing of chapters, would read a
//! ledger entry as a book to be prepared as a whole.
//!
//! What was paid for is not asked for again: each part looks at its own cache.
//!
//! So far an order is only taken down; nothing carries it out yet.

use std::collections::BTreeSet;

use super::*;

const PREFIX: &str = "shelf_chapters_";

/// The two jobs an order is made of, as its `Entry` has them.
pub(super) const CHAPTERS: &str = "chapters";
pub(super) const OVERVIEW: &str = "overview";

/// The setting that holds a book's chapters. Deleted with the book.
pub(crate) fn key(book_id: &str) -> String {
    format!("{PREFIX}{book_id}")
}

/// Chapters are section indexes (`extract::SectionText`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Chapters {
    /// The text the indexes belong to. Of another text nothing here holds.
    pub(super) text: String,
    /// Chapters with nothing missing.
    #[serde(default)]
    pub(super) ready: BTreeSet<i64>,
    /// The chapters of the last order, those that are ready by now included.
    #[serde(default)]
    pub(super) asked: BTreeSet<i64>,
    /// How that order stands: tries, waits and stops go by the ledger's rules.
    #[serde(default)]
    pub(super) order: Entry,
}

impl Chapters {
    /// Still to be gone on with by itself.
    pub(super) fn unfinished(&self) -> bool {
        !self.asked.is_empty()
            && self.order.failed.is_empty()
            && [CHAPTERS, OVERVIEW].iter().any(|job| !self.order.has_done(job))
    }
}

pub(super) fn read(conn: &Connection, book_id: &str) -> AppResult<Option<Chapters>> {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key(book_id)],
            |row| row.get(0),
        )
        .optional()?;
    Ok(value.and_then(|value| serde_json::from_str(&value).ok()))
}

fn write(conn: &Connection, book_id: &str, chapters: &Chapters) -> AppResult<()> {
    let value =
        serde_json::to_string(chapters).map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = ?2",
        params![key(book_id), value],
    )?;
    Ok(())
}

/// Read, change and write a book's chapters under the write lock. `None` when
/// it has none: a book deleted meanwhile does not get them back.
pub(super) fn update<T>(
    db: &Db,
    book_id: &str,
    change: impl FnOnce(&mut Chapters) -> T,
) -> AppResult<Option<T>> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let Some(mut chapters) = read(&conn, book_id)? else {
        return Ok(None);
    };
    let before = chapters.clone();
    let result = change(&mut chapters);
    if chapters != before {
        write(&conn, book_id, &chapters)?;
    }
    Ok(Some(result))
}

/// The text the book's index was made from, once that is ready.
fn indexed_text(conn: &Connection, book_id: &str) -> AppResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT source_sha256 FROM book_index_state WHERE book_id = ?1 AND status = 'ready'",
            params![book_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .filter(|text| !text.is_empty()))
}

/// Ask for `sections`; whether there is anything to do. Chapters that are
/// ready are passed over, and an order that is not at its end is added to.
pub(super) fn ask(db: &Db, book_id: &str, sections: &[i64]) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    // The whole book was asked for: these chapters are part of it.
    let whole_book = read_ledger(&conn)
        .get(book_id)
        .is_some_and(|entry| entry.whole_book);
    if whole_book || !background_chosen(&conn) {
        return Ok(false);
    }
    let text = indexed_text(&conn, book_id)?
        .ok_or_else(|| AppError::Other("AI_INDEX_NOT_READY".to_string()))?;
    let mut chapters = read(&conn, book_id)?
        .filter(|chapters| chapters.text == text)
        .unwrap_or_else(|| Chapters {
            text,
            ..Chapters::default()
        });
    let in_book = conn
        .prepare("SELECT DISTINCT section_index FROM book_chunks WHERE book_id = ?1")?
        .query_map(params![book_id], |row| row.get(0))?
        .collect::<Result<BTreeSet<i64>, _>>()?;
    let wanted: Vec<i64> = sections
        .iter()
        .copied()
        .filter(|section| in_book.contains(section) && !chapters.ready.contains(section))
        .collect();
    if wanted.is_empty() {
        return Ok(false);
    }
    if chapters.order.has_done(CHAPTERS) {
        chapters.asked.clear();
    }
    chapters.asked.extend(wanted);
    chapters.order = Entry::default();
    write(&conn, book_id, &chapters)?;
    Ok(true)
}

/// Prepare some chapters of a book, by section index. Whether anything was
/// left to do for them.
#[tauri::command(async)]
pub fn prepare_book_chapters(
    book_id: String,
    sections: Vec<i64>,
    app: AppHandle,
    db: State<'_, Db>,
) -> AppResult<bool> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    let asked = ask(&db, &book_id, &sections)?;
    if asked {
        push(&app, book_id);
    }
    Ok(asked)
}

/// The whole book was asked for, and does what is left of the order. The
/// chapters that are ready stay noted.
pub(super) fn take_over(db: &Db, book_id: &str) -> AppResult<()> {
    update(db, book_id, |chapters| {
        chapters.asked.clear();
        chapters.order = Entry::default();
    })?;
    Ok(())
}

/// 「重试」: whether the order has anything to take up again.
pub(super) fn try_again(db: &Db, book_id: &str) -> AppResult<bool> {
    let again = update(db, book_id, |chapters| {
        let order = &chapters.order;
        let whole = order.partial.is_empty() && order.has_done(CHAPTERS) && order.has_done(OVERVIEW);
        if chapters.asked.is_empty() || whole {
            return false;
        }
        chapters.order = Entry::default();
        true
    })?;
    Ok(again.unwrap_or(false))
}

/// The books whose order is to be gone on with at launch.
pub(super) fn unfinished(db: &Db) -> AppResult<Vec<String>> {
    let conn = db.reader();
    if !background_chosen(&conn) {
        return Ok(Vec::new());
    }
    let mut statement =
        conn.prepare("SELECT id FROM books WHERE ?1 || id IN (SELECT key FROM settings)")?;
    let books = statement
        .query_map(params![PREFIX], |row| row.get(0))?
        .collect::<Result<Vec<String>, _>>()?;
    let mut unfinished = Vec::new();
    for book_id in books {
        if read(&conn, &book_id)?.is_some_and(|chapters| chapters.unfinished()) {
            unfinished.push(book_id);
        }
    }
    Ok(unfinished)
}

pub(super) fn next_try(conn: &Connection, book_id: &str) -> Option<i64> {
    let chapters = read(conn, book_id).ok().flatten()?;
    chapters.order.retry.values().map(|retry| retry.at).min()
}

/// The book's text could not be indexed: the order stops until 「重试」.
pub(super) fn cannot_be_read(db: &Db, book_id: &str) -> AppResult<()> {
    update(db, book_id, |chapters| {
        if chapters.unfinished() {
            let error = "AI_INDEX_NOT_READY".to_string();
            chapters.order.retry.clear();
            chapters.order.failed.insert(CHAPTERS.to_string(), error);
        }
    })?;
    Ok(())
}

/// Whether the book has chapters noted, so that a run of it is for them.
pub(super) fn noted(db: &Db, book_id: &str) -> AppResult<bool> {
    Ok(read(&db.reader(), book_id)?.is_some())
}
