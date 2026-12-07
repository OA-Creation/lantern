use rusqlite::params;
use tempfile::TempDir;

use super::*;

fn test_db() -> (TempDir, Db) {
    let directory = TempDir::new().unwrap();
    let db = Db::init(directory.path()).unwrap();
    (directory, db)
}

fn insert_book(db: &Db, id: &str) {
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO books (
                 id, title, author, file_path, source_format, render_format,
                 status, progress, created_at, updated_at
             ) VALUES (?1, 'Title', 'Author', 'books/b.epub', 'epub', 'epub', 'unread', 0, 1, 1)",
            params![id],
        )
        .unwrap();
}

fn set(db: &Db, key: &str, value: &str) {
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = ?2",
            params![key, value],
        )
        .unwrap();
}

fn choose_background(db: &Db) {
    set(db, crate::ai::router::BACKGROUND_PROFILE_KEY, "profile-1");
}

fn follow(db: &Db, book_id: &str, entry: Entry) {
    update_ledger(db, |ledger| {
        ledger.insert(book_id.to_string(), entry);
    })
    .unwrap();
}

fn chunks(db: &Db, book_id: &str, lines: &[Option<&str>]) {
    let conn = db.conn.lock().unwrap();
    for (index, line) in lines.iter().enumerate() {
        conn.execute(
            "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, section_title,
                 text, snippet, token_estimate, created_at, context_line)
             VALUES (?1, ?2, ?3, 0, 'One', 'text', 'text', 10, 1, ?4)",
            params![format!("{book_id}-{index}"), book_id, index as i64, line],
        )
        .unwrap();
    }
}

fn difficulty(db: &Db, book_id: &str, status: &str) {
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO book_difficulty (book_id, status) VALUES (?1, ?2)",
            params![book_id, status],
        )
        .unwrap();
}

fn statuses(db: &Db) -> Vec<ShelfAutoStatus> {
    load_statuses(db, None, &RunnerView::default()).unwrap()
}

fn states(status: &ShelfAutoStatus) -> Vec<(String, AutoState)> {
    status
        .items
        .iter()
        .map(|item| (item.job.clone(), item.state))
        .collect()
}

#[test]
fn nothing_is_said_without_a_background_model() {
    let (_dir, db) = test_db();
    insert_book(&db, "book");
    follow(&db, "book", Entry::default());
    assert!(statuses(&db).is_empty());
}

#[test]
fn a_new_book_waits_with_every_import_job_counted() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    follow(&db, "book", Entry::default());
    let list = statuses(&db);
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].state, AutoState::Queued);
    assert_eq!(
        states(&list[0]),
        vec![
            (DIFFICULTY.to_string(), AutoState::Queued),
            (context::JOB_ID.to_string(), AutoState::Queued),
            (aliases::JOB_ID.to_string(), AutoState::Queued),
            ("pregloss".to_string(), AutoState::Queued),
            ("sentence_gloss".to_string(), AutoState::Queued),
        ]
    );
}

#[test]
fn a_chinese_book_counts_weave_instead_of_the_english_aids() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    db.conn
        .lock()
        .unwrap()
        .execute("UPDATE books SET language = 'zh-CN' WHERE id = 'book'", [])
        .unwrap();
    follow(&db, "book", Entry::default());
    let jobs: Vec<String> = statuses(&db)[0]
        .items
        .iter()
        .map(|item| item.job.clone())
        .collect();
    assert_eq!(
        jobs,
        vec![DIFFICULTY, context::JOB_ID, aliases::JOB_ID, "weave"]
    );
}

#[test]
fn a_reading_aid_under_way_shows_its_sections() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    let mut entry = Entry::default();
    entry.progress.insert("pregloss".to_string(), [12, 30]);
    follow(&db, "book", entry);
    let runner = RunnerView {
        current: Some("book".to_string()),
        job: Some("pregloss".to_string()),
    };
    let list = load_statuses(&db, None, &runner).unwrap();
    let pregloss = list[0]
        .items
        .iter()
        .find(|item| item.job == "pregloss")
        .unwrap();
    assert_eq!(pregloss.state, AutoState::Running);
    assert_eq!((pregloss.done, pregloss.total), (Some(12), Some(30)));
}

#[test]
fn the_book_the_runner_is_on_reads_as_running_with_its_chunk_count() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    difficulty(&db, "book", "done");
    chunks(&db, "book", &[Some("a"), Some(""), None, None]);
    follow(&db, "book", Entry::default());
    let runner = RunnerView {
        current: Some("book".to_string()),
        job: None,
    };
    let list = load_statuses(&db, None, &runner).unwrap();
    assert_eq!(list[0].state, AutoState::Running);
    let context = &list[0].items[1];
    // The `''` sentinel was asked and is never asked again: done.
    assert_eq!((context.done, context.total), (Some(2), Some(4)));
}

#[test]
fn a_switched_off_job_is_left_out_and_all_off_says_nothing() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    follow(&db, "book", Entry::default());
    crate::commands::auto_analysis::set_enabled_inner(&db, aliases::JOB_ID, false).unwrap();
    let list = statuses(&db);
    assert_eq!(list[0].items.len(), 4);
    for job in ALL_JOBS {
        crate::commands::auto_analysis::set_enabled_inner(&db, job, false).unwrap();
    }
    assert!(statuses(&db).is_empty());
}

#[test]
fn a_stop_names_its_error_and_outranks_waiting() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    difficulty(&db, "book", "done");
    let mut entry = Entry::default();
    entry
        .failed
        .insert(context::JOB_ID.to_string(), "AI error: quota".to_string());
    follow(&db, "book", entry);
    let list = statuses(&db);
    assert_eq!(list[0].state, AutoState::Failed);
    assert_eq!(list[0].items[1].error.as_deref(), Some("AI error: quota"));
}

#[test]
fn a_too_short_count_and_an_unindexable_book_drop_out_of_the_total() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "short");
    difficulty(&db, "short", "too_short");
    follow(&db, "short", Entry::default());
    insert_book(&db, "scan");
    follow(
        &db,
        "scan",
        Entry {
            skipped: ALL_JOBS.iter().map(|job| job.to_string()).collect(),
            ..Entry::default()
        },
    );
    let list = statuses(&db);
    assert_eq!(
        list.len(),
        1,
        "a book with nothing that applies says nothing"
    );
    assert_eq!(list[0].book_id, "short");
    assert_eq!(
        list[0].items.len(),
        4,
        "difficulty is left out, the four AI jobs stay"
    );
}

#[test]
fn done_shows_until_opened_then_the_book_leaves_the_ledger() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    difficulty(&db, "book", "done");
    chunks(&db, "book", &[Some("a")]);
    follow(
        &db,
        "book",
        Entry {
            done: ALL_JOBS.iter().map(|job| job.to_string()).collect(),
            ..Entry::default()
        },
    );
    assert_eq!(statuses(&db)[0].state, AutoState::Done);
    assert!(mark_seen(&db, "book").unwrap());
    assert!(statuses(&db).is_empty());
    assert!(read_ledger(&db.reader()).is_empty());
}

#[test]
fn a_book_opened_while_running_leaves_as_soon_as_it_finishes() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    difficulty(&db, "book", "done");
    follow(&db, "book", Entry::default());
    mark_seen(&db, "book").unwrap();
    assert_eq!(statuses(&db)[0].state, AutoState::Queued);
    update_ledger(&db, |ledger| {
        ledger.get_mut("book").unwrap().done = ALL_JOBS.iter().map(|job| job.to_string()).collect();
    })
    .unwrap();
    assert!(statuses(&db).is_empty());
}

#[test]
fn a_deleted_book_is_forgotten() {
    let (_dir, db) = test_db();
    choose_background(&db);
    follow(&db, "gone", Entry::default());
    assert!(statuses(&db).is_empty());
    assert!(read_ledger(&db.reader()).is_empty());
}

#[test]
fn asking_for_some_books_answers_only_for_those() {
    let (_dir, db) = test_db();
    choose_background(&db);
    for id in ["a", "b"] {
        insert_book(&db, id);
        follow(&db, id, Entry::default());
    }
    let list = load_statuses(&db, Some(&["b".to_string()]), &RunnerView::default()).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].book_id, "b");
}

#[test]
fn the_ledger_stays_off_the_sync_whitelist() {
    assert!(!crate::sync::events::is_syncable_setting(false, LEDGER_KEY));
}
