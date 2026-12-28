//! 「整理这本书」 for some chapters: `shelf_auto_status::chapters`.

use super::*;
use crate::commands::shelf_auto_status::chapters::{self, Chapters, CHAPTERS, OVERVIEW};

const BOOK: &str = "flow-book";

struct Shelf {
    _directory: TempDir,
    db: Db,
    app: TestApp,
    fake: Arc<Fake>,
}

/// `flow-book` with four chapters, indexed, and a model that answers. The
/// relationships are off: their requests are not the ones counted here.
async fn shelf() -> Shelf {
    let fake = Arc::new(Fake::default());
    fake.mode.store(ANSWER, Ordering::SeqCst);
    let (directory, db, app) = flow_book(Arc::clone(&fake)).await;
    write_book(directory.path(), 4);
    // Another test's book can hold the one indexing slot.
    while index::ensure_index(&db, BOOK).unwrap() != index::IndexStatus::Ready {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    crate::commands::auto_analysis::set_enabled_inner(&db, RELATIONS_JOB, false).unwrap();
    Shelf { _directory: directory, db, app, fake }
}

impl Shelf {
    fn ask(&self, sections: &[i64]) -> bool {
        chapters::ask(&self.db, BOOK, sections).unwrap()
    }

    fn whole_book(&self) {
        queue_whole_book_inner(&self.db, &[BOOK.to_string()]).unwrap();
    }

    fn noted(&self) -> Chapters {
        chapters::read(&self.db.reader(), BOOK).unwrap().unwrap()
    }

    fn asked(&self) -> Vec<i64> {
        self.noted().asked.into_iter().collect()
    }

    fn change(&self, change: impl FnOnce(&mut Chapters)) {
        chapters::update(&self.db, BOOK, change).unwrap();
    }

    /// Runs the book to its end; how many requests that took.
    async fn run(&self) -> usize {
        self.fake.calls.store(0, Ordering::SeqCst);
        run_until_finished(self.app.handle(), BOOK).await;
        self.fake.calls.load(Ordering::SeqCst)
    }

    fn sql(&self, sql: &str) {
        self.db.conn.lock().unwrap().execute_batch(sql).unwrap();
    }

    fn count(&self, sql: &str) -> i64 {
        self.db.reader().query_row(sql, [], |row| row.get(0)).unwrap()
    }
}

#[tokio::test]
async fn an_order_takes_what_is_not_ready_and_one_not_at_its_end_is_added_to() {
    let shelf = shelf().await;
    assert!(shelf.ask(&[0, 1]) && shelf.ask(&[1, 2, 9]));
    assert_eq!(shelf.asked(), [0, 1, 2], "9 is not in the book");
    // Its chapters are done: the next order starts anew.
    shelf.change(|chapters| {
        chapters.ready.extend([0, 1]);
        chapters.order.finish(CHAPTERS);
    });
    assert!(!shelf.ask(&[0, 1]));
    assert!(shelf.ask(&[1, 2, 3]));
    assert_eq!(shelf.asked(), [2, 3]);
    assert!(!shelf.noted().order.has_done(CHAPTERS));
}

#[tokio::test]
async fn an_order_is_gone_on_with_at_launch_unless_it_is_done_or_stopped() {
    let shelf = shelf().await;
    let open = || !chapters::unfinished(&shelf.db).unwrap().is_empty();
    assert!(!open());
    shelf.ask(&[0]);
    assert!(open());
    let now = crate::time::now_ms();
    assert!(next_try(&shelf.db, BOOK, now).is_none());
    shelf.change(|chapters| settle(&mut chapters.order, CHAPTERS, &pass(false, "protocol"), now));
    assert!(open() && next_try(&shelf.db, BOOK, now).is_some());

    chapters::cannot_be_read(&shelf.db, BOOK).unwrap();
    assert!(!open() && next_try(&shelf.db, BOOK, now).is_none());
    assert!(chapters::try_again(&shelf.db, BOOK).unwrap() && open());

    shelf.change(|chapters| {
        chapters.order.finish(CHAPTERS);
        chapters.order.finish(OVERVIEW);
    });
    assert!(!open() && !chapters::try_again(&shelf.db, BOOK).unwrap());
    // Given up on some of it: 「重试」 takes that up again.
    shelf.change(|chapters| {
        chapters.order.partial.insert(CHAPTERS.to_string(), "x".to_string());
    });
    assert!(!open() && chapters::try_again(&shelf.db, BOOK).unwrap() && open());
}

#[tokio::test]
async fn an_order_stands_for_nothing_in_the_ledger_and_the_whole_book_takes_it_over() {
    let _turn = context::lock_context_run_for_test().await;
    let shelf = shelf().await;
    shelf.ask(&[0]);
    shelf.change(|chapters| {
        chapters.ready.insert(0);
    });
    assert!(read_ledger(&shelf.db.reader()).is_empty());
    assert!(shelf.ask(&[1]));
    shelf.whole_book();
    assert!(shelf.asked().is_empty());
    assert!(shelf.noted().ready.contains(&0));
    assert!(!shelf.ask(&[2]), "part of the whole book");
    assert!(shelf.run().await > 0);
    let ledger = read_ledger(&shelf.db.reader());
    for job in [SUMMARY_JOB, aliases::JOB_ID, context::JOB_ID, "pregloss", "sentence_gloss"] {
        assert!(ledger[BOOK].has_done(job), "{job}");
    }
}

#[tokio::test]
async fn nothing_is_noted_for_a_deleted_book_or_without_a_model() {
    let shelf = shelf().await;
    shelf.sql("UPDATE settings SET key = 'off' WHERE key = 'ai_background_profile_id'");
    assert!(!shelf.ask(&[0]));
    assert_eq!(shelf.count("SELECT COUNT(*) FROM settings WHERE key LIKE 'shelf_chapters_%'"), 0);
    shelf.sql("UPDATE settings SET key = 'ai_background_profile_id' WHERE key = 'off'");
    // Of another text nothing holds.
    shelf.ask(&[0]);
    shelf.change(|chapters| {
        chapters.text = "older".to_string();
        chapters.ready.insert(1);
    });
    assert!(shelf.ask(&[1]));
    assert_eq!((shelf.asked(), shelf.noted().ready.len()), (vec![1], 0));
    {
        let mut conn = shelf.db.conn.lock().unwrap();
        let tx = conn.transaction().unwrap();
        crate::sync::merge::cascade_delete(&tx, "book", BOOK, 1).unwrap();
        tx.commit().unwrap();
    }
    assert!(chapters::read(&shelf.db.reader(), BOOK).unwrap().is_none());
    assert!(chapters::update(&shelf.db, BOOK, |_| ()).unwrap().is_none());
    assert_eq!(shelf.run().await, 0);
    assert!(chapters::ask(&shelf.db, BOOK, &[0]).is_err());
}

/// The two parts of a chapter that until now were only made for a whole book.
#[tokio::test]
async fn a_chapter_gets_its_locators_and_summary_alone_and_the_book_only_the_rest() {
    let _turn = context::lock_context_run_for_test().await;
    let shelf = shelf().await;
    let secrets = shelf.app.state::<Secrets>().inner().clone();
    let (app, db) = (shelf.app.handle(), &shelf.db);
    let calls = || shelf.fake.calls.swap(0, Ordering::SeqCst) as i64;
    let lines = "SELECT COUNT(*) FROM book_chunks WHERE context_line IS NOT NULL";
    let left = context::ensure_section_context_lines(app, db, &secrets, BOOK, 1).await;
    assert!(left.unwrap().is_none());
    let one = calls();
    assert!(one > 0);
    assert_eq!(shelf.count(&format!("{lines} AND section_index = 1")), one);
    assert_eq!(shelf.count(lines), one);
    context::ensure_context_lines(app, db, &secrets, BOOK, None).await.unwrap();
    assert_eq!(calls() + one, shelf.count("SELECT COUNT(*) FROM book_chunks"));
    // Indexed anew, one chapter comes first: what was paid for the others is
    // still there for the whole book.
    shelf.sql("DELETE FROM book_index_state");
    while index::ensure_index(db, BOOK).unwrap() != index::IndexStatus::Ready {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    shelf.sql("UPDATE book_chunks SET context_line = NULL, context_input_sha256 = NULL");
    context::ensure_section_context_lines(app, db, &secrets, BOOK, 1).await.unwrap();
    assert_eq!(shelf.count(lines), one);
    context::ensure_context_lines(app, db, &secrets, BOOK, None).await.unwrap();
    assert_eq!(shelf.count(lines), shelf.count("SELECT COUNT(*) FROM book_chunks"));
    assert_eq!(calls(), 0);

    let summary = async |run: summarize::Run| {
        let left = summarize::generate_book_summaries(app, db, &secrets, BOOK, "run", run).await;
        assert!(left.unwrap().is_none());
        calls()
    };
    use summarize::Run::{Chapter, Fill, Overview};
    let overview = || summarize::load_book_overview(db, BOOK).unwrap();
    assert_eq!(summary(Overview).await, 0, "no chapter to make it from");
    assert_eq!(summary(Chapter(1)).await, 1);
    assert!(overview().is_none());
    assert_eq!(summary(Overview).await, 1);
    assert_eq!(overview().unwrap().sections.len(), 1);
    assert_eq!((summary(Chapter(1)).await, summary(Overview).await), (0, 0));
    // One more chapter: the overview is behind, until it is written again.
    assert_eq!(summary(Chapter(2)).await, 1);
    assert!(summarize::unfinished(&db.reader(), BOOK).unwrap());
    assert_eq!((summary(Overview).await, summary(Overview).await), (1, 0));
    assert_eq!(summary(Fill).await, 3, "two chapters and the overview");
    assert_eq!(summary(Fill).await, 0);

    // The reader's own rewrite, broken off with only chapters left that they
    // had edited, before it or since: it can still be gone on with.
    let rewrite = async || {
        let run = summarize::Run::Rewrite { overwrite_edited: true };
        let done = summarize::generate_book_summaries(app, db, &secrets, BOOK, "run", run).await;
        (done.is_ok(), calls())
    };
    let edit = "UPDATE book_summaries SET user_edited = 1, content = 'mine' WHERE section_index > 0";
    let later = "UPDATE book_summaries SET updated_at = updated_at + 86400000 WHERE section_index > 0";
    for edits in [[edit, ""], [edit, later]] {
        shelf.sql(edits[0]);
        shelf.fake.mode.store(KEY_GONE_AT_CHAPTER_TWO, Ordering::SeqCst);
        assert!(!rewrite().await.0);
        shelf.sql(edits[1]);
        shelf.sql(
            "UPDATE ai_credentials SET state = 'active', cooldown_until = NULL;
             UPDATE ai_profiles SET state = 'active', cooldown_until = NULL;",
        );
        shelf.fake.mode.store(ANSWER, Ordering::SeqCst);
        summary(Overview).await;
        assert_eq!(shelf.count("SELECT COUNT(*) FROM book_summaries WHERE content = 'mine'"), 3);
        assert!(summarize::unfinished(&db.reader(), BOOK).unwrap());
        assert_eq!(rewrite().await, (true, 4), "not the first chapter again");
    }
}

#[test]
fn chapters_stay_on_this_device_and_older_forms_of_them_load() {
    assert!(!crate::sync::events::is_syncable_setting(false, &chapters::key("book")));
    let read: Chapters = serde_json::from_str(r#"{"text":"t","ready":[1]}"#).unwrap();
    assert!(read.ready.contains(&1) && !read.unfinished());
}
