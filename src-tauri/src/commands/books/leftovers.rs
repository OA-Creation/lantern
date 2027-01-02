//! Removes what a killed app left in its own local folders.
//!
//! Runs once per start, off the main thread. It touches only names this app
//! writes, in the app's local data folder, and only entries older than this
//! start, so nothing a job of this run is writing. A question the database
//! cannot answer keeps the file.

use super::*;
use std::time::{Duration, SystemTime};

/// File clocks run a little behind the system clock.
const CLOCK_MARGIN: Duration = Duration::from_secs(60);

pub fn spawn_leftover_sweep(db: Db) {
    let before = SystemTime::now() - CLOCK_MARGIN;
    std::thread::Builder::new()
        .name("leftover-sweep".into())
        .spawn(move || {
            if let Err(error) = sweep(&db, before) {
                log::warn!("leftover sweep stopped: {error}");
            }
        })
        .ok();
}

fn sweep(db: &Db, before: SystemTime) -> AppResult<()> {
    let local = db.local_data_dir()?;
    // A replacement waits for its answer only in memory, so after a restart
    // nothing can name these copies any more.
    for (token, path) in old_entries(&local.join("pending_imports"), before, true) {
        if is_uuid(&token) {
            remove_dir(&path);
        }
    }
    for (job_id, path) in old_entries(&local.join("ocr-staging"), before, true) {
        if is_uuid(&job_id) && !ocr_job_is_active(db, &job_id)? && remove_ocr_copy(db, &path)? {
            remove_dir(&path);
        }
    }
    for (name, path) in old_entries(&local.join("prepared"), before, false) {
        let Some(book_id) = prepared_file_book(&name) else {
            continue;
        };
        if book_is_deleted(db, book_id)? {
            let _ = fs::remove_file(path);
        }
    }
    Ok(())
}

/// Real folders or real files (never links) in `dir` last written `before`.
fn old_entries(dir: &Path, before: SystemTime, folders: bool) -> Vec<(String, PathBuf)> {
    if !fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir()) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| {
            // `DirEntry::metadata` does not follow links.
            entry.metadata().is_ok_and(|meta| {
                (if folders {
                    meta.is_dir()
                } else {
                    meta.is_file()
                }) && meta.modified().is_ok_and(|modified| modified < before)
            })
        })
        .filter_map(|entry| Some((entry.file_name().into_string().ok()?, entry.path())))
        .collect()
}

fn is_uuid(name: &str) -> bool {
    uuid::Uuid::parse_str(name).is_ok_and(|id| id.to_string() == name)
}

fn remove_dir(path: &Path) {
    if let Err(error) = fs::remove_dir_all(path) {
        log::warn!("leftover sweep: {} stays: {error}", path.display());
    }
}

fn ocr_job_is_active(db: &Db, job_id: &str) -> AppResult<bool> {
    Ok(db.reader().query_row(
        "SELECT EXISTS(SELECT 1 FROM ocr_jobs
         WHERE id = ?1 AND state NOT IN ('ready', 'failed', 'cancelled'))",
        params![job_id],
        |row| row.get(0),
    )?)
}

/// Removes the half-written copy in the library's `books/` that the job noted
/// in its staging folder. Other files there may be another device's, so only a
/// noted name is touched. False keeps the folder, and the note, for next time.
fn remove_ocr_copy(db: &Db, staging: &Path) -> AppResult<bool> {
    for entry in fs::read_dir(staging)? {
        let name = entry?.file_name();
        let Some(asset_id) = name
            .to_str()
            .and_then(|name| name.strip_prefix(crate::commands::ocr::PUBLISHING_NOTE_PREFIX))
            .filter(|id| is_uuid(id))
        else {
            continue;
        };
        let copy = db
            .data_dir()?
            .join("books")
            .join(crate::commands::ocr::publishing_sidecar_name(asset_id));
        match fs::remove_file(copy) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Ok(false),
        }
    }
    Ok(true)
}

/// The book a file in `prepared/` was made for: `<id>.json`, `<id>.v<n>.json`
/// or `<id>.converted.v<n>.epub`, or the hidden sidecar of one of them.
fn prepared_file_book(name: &str) -> Option<&str> {
    let (name, hidden) = match name.strip_prefix('.') {
        Some(rest) => (rest, true),
        None => (name, false),
    };
    let versioned = |part: &str| {
        part.strip_prefix('v')
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    };
    let final_name = if hidden {
        name.strip_suffix(".tmp.epub")
            .or_else(|| name.strip_suffix(".tmp"))
            .or_else(|| name.strip_suffix(".backup"))?
    } else {
        name
    };
    // Ids hold no dot, so the first one ends the id.
    let (id, rest) = final_name.split_once('.')?;
    let ours = rest == "json"
        || rest.strip_suffix(".json").is_some_and(versioned)
        || rest
            .strip_prefix("converted.")
            .and_then(|rest| rest.strip_suffix(".epub"))
            .is_some_and(versioned);
    (ours && crate::sync::validation::validate_entity_id(id).is_ok()).then_some(id)
}

/// Deleted here or on another device. A missing row alone proves nothing: sync
/// may not have brought the book yet, or the library was just restored.
fn book_is_deleted(db: &Db, book_id: &str) -> AppResult<bool> {
    Ok(db.reader().query_row(
        "SELECT EXISTS(SELECT 1 FROM _tombstones WHERE entity = ?2 AND id = ?1)
            AND NOT EXISTS(SELECT 1 FROM books WHERE id = ?1)",
        params![book_id, entity::BOOK],
        |row| row.get(0),
    )?)
}

#[cfg(test)]
mod tests {
    use super::text_prepare::prepared_document_path;
    use super::*;

    const ID: &str = "0b0e8a52-57a5-4c1c-9a1f-0d6f3c1f2a10";
    const JOB: &str = "1b0e8a52-57a5-4c1c-9a1f-0d6f3c1f2a11";

    fn setup() -> (tempfile::TempDir, Db) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    fn later() -> SystemTime {
        SystemTime::now() + Duration::from_secs(3600)
    }

    fn put(path: PathBuf) -> PathBuf {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"x").unwrap();
        path
    }

    fn sql(db: &Db, sql: &str) {
        db.conn.lock().unwrap().execute_batch(sql).unwrap();
    }

    fn add_book(db: &Db, id: &str) {
        sql(
            db,
            &format!(
                "INSERT INTO books (id, title, author, file_path, format, source_format,
                     source_sha256, status, progress, created_at, updated_at)
                 VALUES ('{id}', 'T', 'A', 'books/a.pdf', 'pdf', 'pdf', 's', 'unread', 0, 1, 1)"
            ),
        );
    }

    fn add_job(db: &Db, state: &str) {
        sql(
            db,
            &format!(
                "INSERT INTO ocr_jobs (id, book_id, source_sha256, state, pages_done, backend,
                     language_profile, quality_profile, jobs, conversion_version,
                     created_at, updated_at)
                 VALUES ('{JOB}', 'live', 's', '{state}', 0, 'ocrmypdf',
                     'chi_sim+eng', 'fast', 1, 1, 1, 1)"
            ),
        );
    }

    #[test]
    fn a_replacement_left_waiting_is_removed() {
        let (dir, db) = setup();
        let pending = dir.path().join("pending_imports");
        let left = put(pending.join(ID).join("My book.epub"));
        let other = put(pending.join("not-ours").join("a.epub"));
        sweep(&db, SystemTime::now() - Duration::from_secs(3600)).unwrap();
        assert!(left.exists(), "written after this start");
        sweep(&db, later()).unwrap();
        assert!(!left.parent().unwrap().exists());
        assert!(other.exists());
    }

    #[test]
    fn interrupted_recognition_leaves_nothing_but_the_library_files() {
        let (dir, db) = setup();
        add_book(&db, "live");
        add_job(&db, "recognizing");
        let staging = dir.path().join("ocr-staging").join(JOB);
        let output = put(staging.join("result.partial.pdf"));
        let books = dir.path().join("books");
        crate::commands::ocr::note_publishing(&output, ID);
        let copy = put(books.join(crate::commands::ocr::publishing_sidecar_name(ID)));
        let other_device = put(books.join(crate::commands::ocr::publishing_sidecar_name(JOB)));
        let result = put(books.join(format!("live.ocr.{ID}.pdf")));

        sweep(&db, later()).unwrap();
        assert!(output.exists() && copy.exists(), "the job is active");

        sql(&db, "UPDATE ocr_jobs SET state = 'failed'");
        sweep(&db, later()).unwrap();
        assert!(!staging.exists() && !copy.exists());
        assert!(other_device.exists() && result.exists());
    }

    #[test]
    fn local_copies_of_a_book_deleted_elsewhere_are_removed() {
        let (dir, db) = setup();
        let prepared = dir.path().join("prepared");
        add_book(&db, "live");
        sql(
            &db,
            "INSERT INTO _tombstones (entity, id, ts)
             VALUES ('book', 'gone', 1), ('book', 'live', 1), ('note', 'unseen', 1)",
        );
        let files = |id: &str| {
            let text = prepared_document_path(dir.path(), id);
            let converted = converted_document_path(dir.path(), id);
            [
                put(text_prepare::legacy_prepared_document_path(dir.path(), id)),
                put(text_prepare::prepared_document_backup_path(&text).unwrap()),
                put(text_prepare::prepared_document_temporary_path(&text).unwrap()),
                put(text),
                put(convert_prepare::converted_temporary_path(&converted).unwrap()),
                put(converted),
            ]
        };
        let (gone, live, unseen) = (files("gone"), files("live"), files("unseen"));
        let odd = [
            "gone.txt",
            "gone.vx.json",
            ".gone.json",
            "gone.converted.epub",
        ]
        .map(|name| put(prepared.join(name)));

        sweep(&db, later()).unwrap();
        assert!(gone.iter().all(|path| !path.exists()));
        assert!(live
            .iter()
            .chain(&unseen)
            .chain(&odd)
            .all(|path| path.exists()));
    }

    #[test]
    fn an_unreadable_library_deletes_nothing() {
        let (dir, db) = setup();
        sql(
            &db,
            "INSERT INTO _tombstones (entity, id, ts) VALUES ('book', 'gone', 1);
             ALTER TABLE books RENAME TO books_away;
             ALTER TABLE ocr_jobs RENAME TO jobs_away;",
        );
        let text = put(prepared_document_path(dir.path(), "gone"));
        let staging = put(dir.path().join("ocr-staging").join(JOB).join("a.pdf"));
        assert!(sweep(&db, later()).is_err());
        assert!(text.exists() && staging.exists());
        fs::remove_dir_all(dir.path().join("ocr-staging")).unwrap();
        assert!(sweep(&db, later()).is_err());
        assert!(text.exists());
    }

    #[test]
    fn links_are_not_followed() {
        let (dir, db) = setup();
        let outside = tempfile::tempdir().unwrap();
        let kept = put(outside.path().join(ID).join("book.epub"));
        let pending = dir.path().join("pending_imports");
        fs::create_dir_all(&pending).unwrap();
        let link = crate::platform::link_dir_for_tests;
        if link(kept.parent().unwrap(), &pending.join(ID)).is_err() {
            return; // Windows without the right to make links.
        }
        link(outside.path(), &dir.path().join("ocr-staging")).unwrap();
        sweep(&db, later()).unwrap();
        assert!(kept.exists());
    }
}
