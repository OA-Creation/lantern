//! What the shelf says under a new book's title while background work is
//! still getting it ready (docs/impls/home-ai-status.md).
//!
//! What counts is the work that makes a book ready to read: the word-difficulty
//! count (local, no model), the two `BookImported` jobs in
//! `commands::auto_analysis` — the identity sentences behind search
//! (`grounding::context`) and the person-alias pass (`grounding::aliases`) —
//! and, when their switches are on, the three reading aids, run here for the
//! whole book rather than a chapter at a time (`pregloss`, `sentence_gloss`
//! for an English book, `weave` for a Chinese one; user decision 2026-12-07).
//! Opening a chapter still runs them for that chapter, so the chapter being
//! read never waits for the queue; whatever either path wrote is cached and
//! never asked for twice. Jobs that run when a book is finished or a
//! discussion started stay out of it.
//!
//! Three pieces:
//!
//! - **A runner.** Import queues the book here and the two AI jobs run for
//!   one book at a time, in import order, once its local index is ready.
//!   Before this the registry called them `BookImported` but nothing ran them
//!   on import: only the index manager, the whole-library batch and a
//!   discussion's backfill did. A book is only queued when a background model
//!   is chosen and at least one of these switches is on, so a reader who
//!   never pressed 「开始」 still spends nothing on their own. Turning a
//!   switch on later, or choosing the background model, queues the shelf's
//!   unfinished books (`queue_shelf`).
//! - **A ledger.** Which books the shelf is following, kept in one local
//!   setting (`settings` is device-local apart from its sync whitelist; see
//!   `events::is_syncable_setting`). Per book: which jobs finished, which
//!   stopped and why, and whether the reader has opened it since. Everything
//!   else is read from where each job already leaves its traces.
//! - **A read and an event.** `list_shelf_auto_status` answers for the whole
//!   shelf in one call; `shelf-auto-status` carries the id of a book whose
//!   state moved, so the shelf refreshes that one card instead of polling.
//!
//! A book leaves the ledger once everything is done and it has been opened.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::ai::grounding::{aliases, context, index};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

/// The one setting the ledger lives in.
const LEDGER_KEY: &str = "shelf_auto_status";

/// Fired with `{ bookId }` whenever a followed book's state may have moved.
pub const EVENT: &str = "shelf-auto-status";

/// The local word count. Not an AI job, but the shelf's 「几项」 counts it:
/// it is what the book page's difficulty and coverage are made of.
pub const DIFFICULTY: &str = "difficulty";

/// The `BookImported` jobs, in the order the runner takes them. Aliases come
/// second, as in the index update (`commands::ai::book_index`).
pub const AI_JOBS: [&str; 2] = [context::JOB_ID, aliases::JOB_ID];

/// The reading aids, run over the whole book after the two above.
pub const READING_JOBS: [&str; 3] = [
    crate::commands::pregloss::JOB_ID,
    crate::commands::sentence_gloss::JOB_ID,
    crate::commands::weave::JOB_ID,
];

/// Every job the shelf counts, in the order the runner takes them.
pub const ALL_JOBS: [&str; 5] = [
    AI_JOBS[0],
    AI_JOBS[1],
    READING_JOBS[0],
    READING_JOBS[1],
    READING_JOBS[2],
];

/// Whether a reading aid is for a book in `language` (the book's own
/// metadata; unknown reads as English, the library's usual case). The run
/// itself checks each section's script and skips the job when none fits.
fn fits_language(job: &str, language: Option<&str>) -> bool {
    let chinese =
        language.is_some_and(|language| language.trim().to_ascii_lowercase().starts_with("zh"));
    if job == crate::commands::weave::JOB_ID {
        chinese
    } else if READING_JOBS.contains(&job) {
        !chinese
    } else {
        true
    }
}

/// How long a book whose text is not ready yet (a conversion still running)
/// may sit at the back of the queue before the runner leaves it for the next
/// launch.
const NOT_READY_RETRY: Duration = Duration::from_secs(3);
const NOT_READY_MAX_TRIES: u32 = 600;

/// The shortest gap between two progress events from one long job.
const PROGRESS_EVENT_GAP: Duration = Duration::from_millis(800);

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Entry {
    /// The reader has opened the book since it was queued.
    #[serde(default)]
    seen: bool,
    /// AI jobs that finished for this book.
    #[serde(default)]
    done: Vec<String>,
    /// AI jobs that stopped, with the error they stopped on.
    #[serde(default)]
    failed: BTreeMap<String, String>,
    /// AI jobs that cannot apply: no text to index, or not the language a
    /// reading aid is for.
    #[serde(default)]
    skipped: Vec<String>,
    /// Sections finished and in all, for a reading aid that has started.
    #[serde(default)]
    progress: BTreeMap<String, [i64; 2]>,
}

type Ledger = BTreeMap<String, Entry>;

fn read_ledger(conn: &Connection) -> Ledger {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![LEDGER_KEY],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .and_then(|value| serde_json::from_str(&value).ok())
    .unwrap_or_default()
}

fn write_ledger(conn: &Connection, ledger: &Ledger) -> AppResult<()> {
    if ledger.is_empty() {
        conn.execute("DELETE FROM settings WHERE key = ?1", params![LEDGER_KEY])?;
        return Ok(());
    }
    let value =
        serde_json::to_string(ledger).map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = ?2",
        params![LEDGER_KEY, value],
    )?;
    Ok(())
}

/// Read, change and write the ledger under the write lock.
fn update_ledger<T>(db: &Db, change: impl FnOnce(&mut Ledger) -> T) -> AppResult<T> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let mut ledger = read_ledger(&conn);
    let before = ledger.clone();
    let result = change(&mut ledger);
    if ledger != before {
        write_ledger(&conn, &ledger)?;
    }
    Ok(result)
}

fn background_chosen(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![crate::ai::router::BACKGROUND_PROFILE_KEY],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .is_some_and(|value| !value.trim().is_empty())
}

/// The AI jobs that would run for a book imported now.
fn switched_on_jobs(conn: &Connection) -> Vec<&'static str> {
    ALL_JOBS
        .into_iter()
        .filter(|job| crate::commands::auto_analysis::is_enabled(conn, job))
        .collect()
}

// ---------------------------------------------------------------------------
// What the shelf reads
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoState {
    /// Waiting its turn.
    Queued,
    Running,
    Done,
    /// Stopped on an error; `error` says which.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoItem {
    pub job: String,
    pub state: AutoState,
    /// Units finished, for a job that counts them (identity sentences: chunks).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfAutoStatus {
    pub book_id: String,
    /// The book as a whole: running if anything is, else stopped if anything
    /// stopped, else done if everything is, else waiting.
    pub state: AutoState,
    pub items: Vec<AutoItem>,
}

/// What the runner is doing, as the status read needs it.
#[derive(Debug, Clone, Default)]
struct RunnerView {
    current: Option<String>,
    /// The reading aid the runner is on, for `current`.
    job: Option<String>,
}

fn item(job: &str, state: AutoState) -> AutoItem {
    AutoItem {
        job: job.to_string(),
        state,
        done: None,
        total: None,
        error: None,
    }
}

fn difficulty_item(conn: &Connection, book_id: &str) -> AppResult<Option<AutoItem>> {
    let row: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT status, error FROM book_difficulty WHERE book_id = ?1",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((status, error)) = row else {
        return Ok(Some(item(DIFFICULTY, AutoState::Queued)));
    };
    Ok(match status.as_str() {
        "too_short" | "unsupported" => None,
        "done" => Some(item(DIFFICULTY, AutoState::Done)),
        "running" => Some(item(DIFFICULTY, AutoState::Running)),
        "failed" => Some(AutoItem {
            error: Some(error.unwrap_or_default()),
            ..item(DIFFICULTY, AutoState::Failed)
        }),
        _ => Some(item(DIFFICULTY, AutoState::Queued)),
    })
}

fn context_item(conn: &Connection, book_id: &str, entry: &Entry) -> AppResult<AutoItem> {
    let job = context::JOB_ID;
    // `''` is "asked, nothing usable" and is never asked again: it counts as
    // done here, as it does in the index manager's own counter.
    let (total, done): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COUNT(context_line) FROM book_chunks WHERE book_id = ?1",
        params![book_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let counted = |state| AutoItem {
        done: (total > 0).then_some(done),
        total: (total > 0).then_some(total),
        ..item(job, state)
    };
    if let Some(error) = entry.failed.get(job) {
        return Ok(AutoItem {
            error: Some(error.clone()),
            ..counted(AutoState::Failed)
        });
    }
    if context::running_book().as_deref() == Some(book_id) {
        return Ok(counted(AutoState::Running));
    }
    if entry.done.iter().any(|done| done == job) || (total > 0 && done == total) {
        return Ok(counted(AutoState::Done));
    }
    Ok(counted(AutoState::Queued))
}

fn reading_item(book_id: &str, job: &str, entry: &Entry, runner: &RunnerView) -> AutoItem {
    let [done, total] = entry.progress.get(job).copied().unwrap_or([0, 0]);
    let counted = |state| AutoItem {
        done: (total > 0).then_some(done),
        total: (total > 0).then_some(total),
        ..item(job, state)
    };
    if let Some(error) = entry.failed.get(job) {
        return AutoItem {
            error: Some(error.clone()),
            ..counted(AutoState::Failed)
        };
    }
    if runner.current.as_deref() == Some(book_id) && runner.job.as_deref() == Some(job) {
        return counted(AutoState::Running);
    }
    if entry.done.iter().any(|done| done == job) {
        return counted(AutoState::Done);
    }
    counted(AutoState::Queued)
}

fn aliases_item(book_id: &str, entry: &Entry) -> AutoItem {
    let job = aliases::JOB_ID;
    if let Some(error) = entry.failed.get(job) {
        return AutoItem {
            error: Some(error.clone()),
            ..item(job, AutoState::Failed)
        };
    }
    if aliases::is_building(book_id) {
        return item(job, AutoState::Running);
    }
    if entry.done.iter().any(|done| done == job) {
        return item(job, AutoState::Done);
    }
    item(job, AutoState::Queued)
}

/// One followed book, or `None` when nothing that applies to it is on.
fn book_status(
    conn: &Connection,
    book_id: &str,
    entry: &Entry,
    jobs: &[&str],
    runner: &RunnerView,
) -> AppResult<Option<ShelfAutoStatus>> {
    let language: Option<String> = conn
        .query_row(
            "SELECT language FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let mut items = Vec::new();
    for job in jobs {
        if entry.skipped.iter().any(|skipped| skipped == job)
            || !fits_language(job, language.as_deref())
        {
            continue;
        }
        if *job == context::JOB_ID {
            items.push(context_item(conn, book_id, entry)?);
        } else if *job == aliases::JOB_ID {
            items.push(aliases_item(book_id, entry));
        } else {
            items.push(reading_item(book_id, job, entry, runner));
        }
    }
    // No AI work for the book, no line: a word count alone is not 「整理」.
    if items.is_empty() {
        return Ok(None);
    }
    if let Some(difficulty) = difficulty_item(conn, book_id)? {
        items.insert(0, difficulty);
    }
    let any = |state| items.iter().any(|item| item.state == state);
    let state = if any(AutoState::Running) || runner.current.as_deref() == Some(book_id) {
        AutoState::Running
    } else if any(AutoState::Failed) {
        AutoState::Failed
    } else if items.iter().all(|item| item.state == AutoState::Done) {
        AutoState::Done
    } else {
        AutoState::Queued
    };
    Ok(Some(ShelfAutoStatus {
        book_id: book_id.to_string(),
        state,
        items,
    }))
}

/// Every followed book the shelf should say something about, or just
/// `book_ids`. Books that are done and opened, or no longer on the shelf,
/// leave the ledger here.
fn load_statuses(
    db: &Db,
    book_ids: Option<&[String]>,
    runner: &RunnerView,
) -> AppResult<Vec<ShelfAutoStatus>> {
    let (ledger, jobs, on_shelf) = {
        let conn = db.reader();
        if !background_chosen(&conn) {
            return Ok(Vec::new());
        }
        let ledger = read_ledger(&conn);
        if ledger.is_empty() {
            return Ok(Vec::new());
        }
        let mut on_shelf = HashSet::new();
        let mut statement = conn.prepare("SELECT id FROM books WHERE id = ?1")?;
        for book_id in ledger.keys() {
            if statement.exists(params![book_id])? {
                on_shelf.insert(book_id.clone());
            }
        }
        (ledger, switched_on_jobs(&conn), on_shelf)
    };
    let mut statuses = Vec::new();
    let mut finished = Vec::new();
    {
        let conn = db.reader();
        for (book_id, entry) in &ledger {
            if !on_shelf.contains(book_id) {
                finished.push(book_id.clone());
                continue;
            }
            if book_ids.is_some_and(|ids| !ids.iter().any(|id| id == book_id)) {
                continue;
            }
            match book_status(&conn, book_id, entry, &jobs, runner)? {
                Some(status) if status.state == AutoState::Done && entry.seen => {
                    finished.push(book_id.clone());
                }
                Some(status) => statuses.push(status),
                None => {}
            }
        }
    }
    if !finished.is_empty() {
        update_ledger(db, |ledger| {
            for book_id in &finished {
                ledger.remove(book_id);
            }
        })?;
    }
    Ok(statuses)
}

#[tauri::command(async)]
pub fn list_shelf_auto_status(
    book_ids: Option<Vec<String>>,
    db: State<'_, Db>,
) -> AppResult<Vec<ShelfAutoStatus>> {
    load_statuses(&db, book_ids.as_deref(), &runner_view())
}

/// The reader opened the book. A finished book leaves the shelf's attention
/// now; an unfinished one leaves as soon as it finishes.
fn mark_seen(db: &Db, book_id: &str) -> AppResult<bool> {
    update_ledger(db, |ledger| match ledger.get_mut(book_id) {
        Some(entry) if !entry.seen => {
            entry.seen = true;
            true
        }
        _ => false,
    })
}

#[tauri::command(async)]
pub fn mark_shelf_auto_status_seen(
    book_id: String,
    app: AppHandle,
    db: State<'_, Db>,
) -> AppResult<()> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    if mark_seen(&db, &book_id)? {
        emit(&app, &book_id);
    }
    Ok(())
}

/// 「重试」: forget what stopped and queue the books again. A stopped word
/// count goes back to its own queue.
#[tauri::command(async)]
pub fn retry_shelf_auto_status(
    book_ids: Vec<String>,
    app: AppHandle,
    db: State<'_, Db>,
) -> AppResult<()> {
    for book_id in &book_ids {
        crate::sync::validation::validate_entity_id(book_id)?;
    }
    let followed = update_ledger(&db, |ledger| {
        let mut followed = Vec::new();
        for book_id in &book_ids {
            if let Some(entry) = ledger.get_mut(book_id) {
                entry.failed.clear();
                followed.push(book_id.clone());
            }
        }
        followed
    })?;
    for book_id in followed {
        let difficulty_failed = db
            .reader()
            .query_row(
                "SELECT 1 FROM book_difficulty WHERE book_id = ?1 AND status = 'failed'",
                params![book_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if difficulty_failed {
            crate::commands::book_difficulty::schedule_book_difficulty(
                app.clone(),
                book_id.clone(),
            );
        }
        push(&app, book_id);
    }
    Ok(())
}

fn emit<R: Runtime>(app: &AppHandle<R>, book_id: &str) {
    let _ = app.emit(EVENT, serde_json::json!({ "bookId": book_id }));
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Runner {
    queue: VecDeque<String>,
    current: Option<String>,
    job: Option<String>,
    active: bool,
}

static RUNNER: Mutex<Option<Runner>> = Mutex::new(None);

fn with_runner<T>(change: impl FnOnce(&mut Runner) -> T) -> T {
    let mut runner = RUNNER.lock().unwrap_or_else(|poison| poison.into_inner());
    change(runner.get_or_insert_with(Runner::default))
}

fn runner_view() -> RunnerView {
    with_runner(|runner| RunnerView {
        current: runner.current.clone(),
        job: runner.job.clone(),
    })
}

/// A book just came onto the shelf. Followed, and queued, only when a
/// background model is chosen and a `BookImported` switch is on.
pub fn on_book_imported<R: Runtime>(app: &AppHandle<R>, book_id: &str) {
    let db = app.state::<Db>().inner().clone();
    let follow = {
        let conn = db.reader();
        background_chosen(&conn) && !switched_on_jobs(&conn).is_empty()
    };
    if !follow {
        return;
    }
    if let Err(error) = update_ledger(&db, |ledger| {
        ledger.insert(book_id.to_string(), Entry::default());
    }) {
        log::warn!("shelf auto status: could not follow {book_id}: {error}");
        return;
    }
    push(app, book_id.to_string());
}

/// An opened book whose weave was answered by an older prompt: bring the
/// whole book up to the current one in the background, the chapter being
/// read having been done first by the page. Nothing else is redone; a book
/// already followed or already in the queue is left as it is.
pub fn queue_weave_upgrade<R: Runtime>(app: &AppHandle<R>, book_id: &str) {
    let db = app.state::<Db>().inner().clone();
    let follow = {
        let conn = db.reader();
        background_chosen(&conn)
            && crate::commands::auto_analysis::is_enabled(&conn, crate::commands::weave::JOB_ID)
    };
    if !follow {
        return;
    }
    let added = update_ledger(&db, |ledger| {
        if ledger.contains_key(book_id) {
            return false;
        }
        ledger.insert(
            book_id.to_string(),
            Entry {
                seen: true,
                done: ALL_JOBS
                    .iter()
                    .filter(|job| **job != crate::commands::weave::JOB_ID)
                    .map(|job| job.to_string())
                    .collect(),
                ..Entry::default()
            },
        );
        true
    });
    match added {
        Ok(true) => push(app, book_id.to_string()),
        Ok(false) => {}
        Err(error) => log::warn!("shelf auto status: could not queue {book_id}: {error}"),
    }
}

/// Queue again whatever the last run left unfinished. At launch.
pub fn resume<R: Runtime>(app: AppHandle<R>) {
    let db = app.state::<Db>().inner().clone();
    let statuses = match load_statuses(&db, None, &RunnerView::default()) {
        Ok(statuses) => statuses,
        Err(error) => {
            log::warn!("shelf auto status: could not read the ledger: {error}");
            return;
        }
    };
    for status in statuses {
        // A stop waits for 「重试」 or for the model to answer again.
        if status.state == AutoState::Queued || status.state == AutoState::Running {
            push(&app, status.book_id);
        }
    }
}

fn push<R: Runtime>(app: &AppHandle<R>, book_id: String) {
    let start = with_runner(|runner| {
        if runner.current.as_deref() != Some(&book_id) && !runner.queue.contains(&book_id) {
            runner.queue.push_back(book_id.clone());
        }
        let start = !runner.active;
        runner.active = true;
        start
    });
    emit(app, &book_id);
    if start {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { work(app).await });
    }
}

async fn work<R: Runtime>(app: AppHandle<R>) {
    let mut not_ready: BTreeMap<String, u32> = BTreeMap::new();
    loop {
        let next = with_runner(|runner| {
            let next = runner.queue.pop_front();
            runner.current = next.clone();
            if next.is_none() {
                runner.active = false;
            }
            next
        });
        let Some(book_id) = next else { return };
        emit(&app, &book_id);
        let outcome = run_book(&app, &book_id).await;
        with_runner(|runner| {
            runner.current = None;
            runner.job = None;
        });
        match outcome {
            Ok(Ran::Finished) => {
                not_ready.remove(&book_id);
            }
            Ok(Ran::NotReady) => {
                let tries = not_ready.entry(book_id.clone()).or_default();
                *tries += 1;
                if *tries < NOT_READY_MAX_TRIES {
                    tokio::time::sleep(NOT_READY_RETRY).await;
                    with_runner(|runner| runner.queue.push_back(book_id.clone()));
                }
            }
            Err(error) => log::warn!("shelf auto status: {book_id} could not run: {error}"),
        }
        emit(&app, &book_id);
    }
}

enum Ran {
    Finished,
    /// The book's text is not indexed yet (a conversion still running), or
    /// another run holds the job's slot: try again shortly.
    NotReady,
}

async fn run_book<R: Runtime>(app: &AppHandle<R>, book_id: &str) -> AppResult<Ran> {
    let db = app.state::<Db>().inner().clone();
    let secrets = app.state::<Secrets>().inner().clone();
    let Some(entry) = db
        .reader()
        .query_row(
            "SELECT 1 FROM books WHERE id = ?1",
            params![book_id],
            |_| Ok(()),
        )
        .optional()?
        .map(|()| {
            read_ledger(&db.reader())
                .remove(book_id)
                .unwrap_or_default()
        })
    else {
        return Ok(Ran::Finished);
    };

    let index_db = db.clone();
    let index_book = book_id.to_string();
    let status =
        tauri::async_runtime::spawn_blocking(move || index::ensure_index(&index_db, &index_book))
            .await
            .map_err(|error| AppError::Other(error.to_string()))??;
    match status {
        index::IndexStatus::Ready => {}
        index::IndexStatus::Building | index::IndexStatus::Missing => return Ok(Ran::NotReady),
        index::IndexStatus::Unsupported | index::IndexStatus::Failed => {
            update_ledger(&db, |ledger| {
                if let Some(entry) = ledger.get_mut(book_id) {
                    entry.skipped = ALL_JOBS.iter().map(|job| job.to_string()).collect();
                }
            })?;
            return Ok(Ran::Finished);
        }
    }

    for job in AI_JOBS {
        if entry.done.iter().any(|done| done == job) || entry.skipped.iter().any(|s| s == job) {
            continue;
        }
        if !crate::commands::auto_analysis::is_enabled(&db.reader(), job) {
            continue;
        }
        // Another run (the index manager, the whole-library batch, a
        // discussion's backfill) holds the passage locators' one slot or this
        // book's alias pass: theirs would return at once having done nothing
        // here, so wait a turn instead of recording that as done.
        let busy = if job == context::JOB_ID {
            context::running_book().is_some()
        } else {
            aliases::is_building(book_id)
        };
        if busy {
            return Ok(Ran::NotReady);
        }
        let outcome = if job == context::JOB_ID {
            let last = Mutex::new(Instant::now() - PROGRESS_EVENT_GAP);
            let report = |_: usize, _: usize| {
                let mut last = last.lock().unwrap_or_else(|poison| poison.into_inner());
                if last.elapsed() >= PROGRESS_EVENT_GAP {
                    *last = Instant::now();
                    emit(app, book_id);
                }
            };
            context::ensure_context_lines(app, &db, &secrets, book_id, Some(&report)).await
        } else {
            emit(app, book_id);
            aliases::ensure_person_aliases(app, &db, &secrets, book_id).await
        };
        let stopped = outcome.as_ref().err().map(ToString::to_string);
        update_ledger(&db, |ledger| {
            let Some(entry) = ledger.get_mut(book_id) else {
                return;
            };
            match &stopped {
                None => {
                    entry.failed.remove(job);
                    if !entry.done.iter().any(|done| done == job) {
                        entry.done.push(job.to_string());
                    }
                }
                Some(error) => {
                    entry.failed.insert(job.to_string(), error.clone());
                }
            }
        })?;
        emit(app, book_id);
    }
    run_reading_aids(app, &db, &secrets, book_id, &entry).await?;
    Ok(Ran::Finished)
}

/// The reading aids, section by section through the whole book.
async fn run_reading_aids<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    entry: &Entry,
) -> AppResult<()> {
    use crate::ai::grounding::source::{extract_source_text, resolve_readable_source, BookSource};
    use crate::commands::{pregloss, sentence_gloss, weave};

    let language: Option<String> = db
        .reader()
        .query_row(
            "SELECT language FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let jobs: Vec<&str> = {
        let conn = db.reader();
        READING_JOBS
            .into_iter()
            .filter(|job| {
                crate::commands::auto_analysis::is_enabled(&conn, job)
                    && fits_language(job, language.as_deref())
                    && !entry.done.iter().any(|done| done == job)
                    && !entry.skipped.iter().any(|skipped| skipped == job)
            })
            .collect()
    };
    if jobs.is_empty() {
        return Ok(());
    }
    let sections = match resolve_readable_source(db, book_id)? {
        BookSource::Ready(source) => extract_source_text(db, book_id, &source)?,
        _ => {
            update_ledger(db, |ledger| {
                if let Some(entry) = ledger.get_mut(book_id) {
                    entry.skipped.extend(jobs.iter().map(|job| job.to_string()));
                }
            })?;
            return Ok(());
        }
    };
    let total = sections.len() as i64;
    for job in jobs {
        with_runner(|runner| runner.job = Some(job.to_string()));
        let hint = if job == weave::JOB_ID {
            weave::vocab_hint(&db.reader())?
        } else {
            Vec::new()
        };
        let mut applied = false;
        let mut stopped = None;
        let mut last = Instant::now() - PROGRESS_EVENT_GAP;
        for (position, section) in sections.iter().enumerate() {
            // A switch turned off mid-book stops at the next section.
            if !crate::commands::auto_analysis::is_enabled(&db.reader(), job) {
                return Ok(());
            }
            let outcome = if job == weave::JOB_ID {
                let chunks = pregloss::chunk_section(&section.blocks, weave::CHUNK_TOKEN_BUDGET);
                weave::fill_chunks(
                    app,
                    db,
                    secrets,
                    book_id,
                    section.section_index,
                    &chunks,
                    &hint,
                )
                .await
            } else {
                let chunks = pregloss::chunk_section(&section.blocks, pregloss::CHUNK_TOKEN_BUDGET);
                if job == pregloss::JOB_ID {
                    pregloss::fill_chunks(app, db, secrets, book_id, section.section_index, &chunks)
                        .await
                } else {
                    sentence_gloss::fill_chunks(
                        app,
                        db,
                        secrets,
                        book_id,
                        section.section_index,
                        &chunks,
                    )
                    .await
                }
            };
            match outcome {
                Ok(fits) => applied |= fits,
                Err(error) => {
                    stopped = Some(error.to_string());
                    break;
                }
            }
            let done = position as i64 + 1;
            update_ledger(db, |ledger| {
                if let Some(entry) = ledger.get_mut(book_id) {
                    entry.progress.insert(job.to_string(), [done, total]);
                }
            })?;
            if last.elapsed() >= PROGRESS_EVENT_GAP {
                last = Instant::now();
                emit(app, book_id);
            }
        }
        update_ledger(db, |ledger| {
            let Some(entry) = ledger.get_mut(book_id) else {
                return;
            };
            match &stopped {
                Some(error) => {
                    entry.failed.insert(job.to_string(), error.clone());
                }
                None if !applied => {
                    entry.progress.remove(job);
                    entry.skipped.push(job.to_string());
                }
                None => {
                    entry.failed.remove(job);
                    entry.done.push(job.to_string());
                }
            }
        })?;
        emit(app, book_id);
    }
    Ok(())
}

/// A switch came on, or the background model was chosen: queue the books on
/// the shelf that are not marked finished, most recently touched first. A
/// book already opened counts as seen, so once it is done its card goes back
/// to its reading progress straight away.
pub fn queue_shelf<R: Runtime>(app: &AppHandle<R>) {
    let db = app.state::<Db>().inner().clone();
    let books: Vec<(String, bool)> = {
        let conn = db.reader();
        if !background_chosen(&conn) || switched_on_jobs(&conn).is_empty() {
            return;
        }
        let rows = conn
            .prepare(
                "SELECT id, progress > 0 OR status = 'reading' FROM books
                 WHERE status != 'finished' ORDER BY updated_at DESC",
            )
            .and_then(|mut statement| {
                statement
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()
            });
        match rows {
            Ok(rows) => rows,
            Err(error) => {
                log::warn!("shelf auto status: could not list the shelf: {error}");
                return;
            }
        }
    };
    let followed = update_ledger(&db, |ledger| {
        for (book_id, opened) in &books {
            let entry = ledger.entry(book_id.clone()).or_default();
            entry.seen |= *opened;
            entry.failed.clear();
        }
    });
    if let Err(error) = followed {
        log::warn!("shelf auto status: could not follow the shelf: {error}");
        return;
    }
    for (book_id, _) in books {
        push(app, book_id);
    }
}

#[cfg(test)]
mod tests;
