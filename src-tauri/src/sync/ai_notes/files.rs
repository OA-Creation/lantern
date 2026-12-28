//! Reading in the `ai-notes/` files that the reader's devices write.
//! Which rows came that way, and which files were read, is in migration 109.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use rusqlite::params;
use serde::Deserialize;
use serde_json::value::RawValue;
use uuid::Uuid;

use super::{parse_path, unpack, DIR, MAX_AI_NOTES_BYTES, MAX_REV};
use crate::commands::pregloss::{self, parse_level, PreglossItem};
use crate::commands::sentence_gloss::{self, SentenceItem};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::icloud::{self, FileAvailability};

/// The layout below. A file of a later one is neither read nor written over.
const FORMAT: i64 = 1;

#[derive(Deserialize)]
struct NotesFile {
    rev: i64,
    #[serde(default)]
    words: Rows,
    #[serde(default)]
    sentences: Rows,
}

/// One cache's rows. Rows of another prompt version answer another question,
/// so they are left out.
#[derive(Default, Deserialize)]
struct Rows {
    prompt: i64,
    rows: Vec<Row>,
}

#[derive(Deserialize)]
struct Row {
    section: i64,
    hash: String,
    start: Option<i64>,
    at: i64,
    /// Kept as text until it is checked, so that no odd shape swells in memory.
    items: Box<RawValue>,
}

#[derive(Clone, Copy)]
enum Kind {
    Words,
    Sentences,
}

impl Kind {
    const ALL: [Kind; 2] = [Kind::Words, Kind::Sentences];

    fn table(self) -> &'static str {
        match self {
            Kind::Words => "pregloss_cache",
            Kind::Sentences => "sentence_gloss_cache",
        }
    }

    fn prompt(self) -> i64 {
        match self {
            Kind::Words => pregloss::PROMPT_VERSION,
            Kind::Sentences => sentence_gloss::PROMPT_VERSION,
        }
    }

    /// The items as the cache stores them. `None` unless each could have come
    /// from this app: a file is somebody else's bytes until it is checked.
    fn items_json(self, items: &RawValue) -> Option<String> {
        let within = |text: &str, most: usize| !text.trim().is_empty() && text.chars().count() <= most;
        let level = |level: &str| parse_level(level).as_deref() == Some(level);
        match self {
            Kind::Words => {
                let items = serde_json::from_str::<Vec<PreglossItem>>(items.get()).ok()?;
                let good = items.iter().all(|item| {
                    within(&item.quote, pregloss::MAX_QUOTE_CHARS)
                        && within(&item.gloss, pregloss::MAX_ENGLISH_GLOSS_CHARS)
                        && within(&item.lemma, 200)
                        && level(&item.level)
                });
                good.then(|| serde_json::to_string(&items).ok()).flatten()
            }
            Kind::Sentences => {
                let items = serde_json::from_str::<Vec<SentenceItem>>(items.get()).ok()?;
                let good = items.iter().all(|item| {
                    within(&item.sentence, 20_000)
                        && within(&item.translation, sentence_gloss::MAX_TRANSLATION_CHARS)
                        && level(&item.level)
                });
                good.then(|| serde_json::to_string(&items).ok()).flatten()
            }
        }
    }
}

/// A cache key: the text's hash, after the variant it was asked in, if any.
fn is_chunk_hash(key: &str) -> bool {
    let (variant, hash) = key.split_once(':').unwrap_or(("zh", key));
    (1..=16).contains(&variant.len())
        && variant.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && hash.len() == 64
        && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

impl NotesFile {
    fn rows(&mut self, kind: Kind) -> &mut Rows {
        match kind {
            Kind::Words => &mut self.words,
            Kind::Sentences => &mut self.sentences,
        }
    }

    /// The rows this version of the app can use, each with its items as text.
    fn take_usable(&mut self, kind: Kind) -> Vec<(Row, String)> {
        let rows = std::mem::take(self.rows(kind));
        if rows.prompt != kind.prompt() {
            return Vec::new();
        }
        let good = |row: Row| {
            let places = row.section >= 0 && row.start.unwrap_or(0) >= 0 && is_chunk_hash(&row.hash);
            let items = places.then(|| kind.items_json(&row.items)).flatten()?;
            Some((row, items))
        };
        rows.rows.into_iter().filter_map(good).collect()
    }
}

enum Content {
    Notes(NotesFile),
    /// Written by a later version of the app.
    Later,
    Broken,
}

fn parse(bytes: &[u8]) -> Content {
    #[derive(Deserialize)]
    struct Version {
        v: i64,
    }
    let Some(json) = unpack(bytes) else {
        return Content::Broken;
    };
    match serde_json::from_slice::<Version>(&json) {
        Ok(Version { v }) if v > FORMAT => return Content::Later,
        Ok(_) => {}
        Err(_) => return Content::Broken,
    }
    match serde_json::from_slice::<NotesFile>(&json) {
        Ok(notes) if (0..=MAX_REV).contains(&notes.rev) => Content::Notes(notes),
        _ => Content::Broken,
    }
}

/// Tells one state of a file from the next without reading it, and changes
/// with what this app can read, so that an update reads the files again.
fn stamp(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    let time = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    let [words, sentences] = Kind::ALL.map(Kind::prompt);
    Some(format!("{}:{time}:{FORMAT}.{words}.{sentences}", meta.len()))
}

/// Whether the file can be read now. One that iCloud holds is asked for, and
/// is there on a later turn.
fn on_this_device(path: &Path) -> bool {
    match icloud::file_readability(path) {
        FileAvailability::Available => true,
        FileAvailability::ICloudPlaceholder => {
            icloud::trigger_download_file(path);
            false
        }
        _ => false,
    }
}

fn read_capped(path: &Path) -> Option<Vec<u8>> {
    if fs::metadata(path).ok()?.len() > MAX_AI_NOTES_BYTES {
        return Some(Vec::new()); // Broken, like any other file we cannot use.
    }
    fs::read(path).ok()
}

/// Takes in what other devices wrote since the last call, for the books in
/// this library, and returns the books that gained rows. A row that is here
/// already stays as it is. `own` is this device: rows from its own file (the
/// library is a restored backup, say) are its own again.
pub fn read_in(shared_dir: &Path, db: &Db, own: Uuid) -> AppResult<Vec<String>> {
    let Ok(entries) = fs::read_dir(shared_dir.join(DIR)) else {
        return Ok(Vec::new());
    };
    let (books, seen) = {
        let conn = db.reader();
        let mut statement = conn.prepare("SELECT id FROM books")?;
        let books: HashSet<String> = statement.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
        let mut statement = conn.prepare("SELECT path, stamp FROM ai_notes_read")?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        (books, rows.collect::<Result<HashMap<String, String>, _>>()?)
    };
    let mut names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    // Our own first: a row that a peer has too is still ours.
    names.sort_by_key(|name| !name.contains(&own.to_string()));
    let mut gained = Vec::new();
    for name in names {
        // An evicted file is listed as `.<name>.icloud`.
        let name = name.strip_prefix('.').and_then(|n| n.strip_suffix(".icloud")).unwrap_or(&name);
        let rel = format!("{DIR}/{name}");
        let Some((book, device)) = parse_path(&rel) else {
            continue;
        };
        // Not marked as read: the book itself may still be on its way.
        if !books.contains(book) {
            continue;
        }
        let path = shared_dir.join(&rel);
        let now = stamp(&path);
        if (now.is_some() && now.as_ref() == seen.get(&rel)) || !on_this_device(&path) {
            continue;
        }
        let (Some(stamp), Some(bytes)) = (now, read_capped(&path)) else {
            continue;
        };
        let mut rows = Vec::new();
        if let Content::Notes(mut notes) = parse(&bytes) {
            for kind in Kind::ALL {
                rows.extend(notes.take_usable(kind).into_iter().map(|row| (kind, row)));
            }
        }
        let mut conn = db.conn.lock().map_err(|error| AppError::Other(error.to_string()))?;
        let tx = conn.transaction()?;
        let mut added = 0;
        for (kind, (row, items)) in &rows {
            added += tx
                .prepare_cached(&format!(
                    "INSERT OR IGNORE INTO {} (book_id, section_index, chunk_hash, prompt_version,
                                               chunk_char_start, items_json, created_at, from_sync)
                     SELECT id, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM books WHERE id = ?1",
                    kind.table()
                ))?
                .execute(params![
                    book,
                    row.section,
                    row.hash,
                    kind.prompt(),
                    row.start,
                    items,
                    row.at,
                    device != own
                ])?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO ai_notes_read (path, book_id, stamp) SELECT ?1, id, ?3 FROM books WHERE id = ?2",
            params![rel, book, stamp],
        )?;
        tx.commit()?;
        if added > 0 && !gained.iter().any(|id| id == book) {
            gained.push(book.to_string());
        }
    }
    Ok(gained)
}

#[cfg(test)]
mod tests;
