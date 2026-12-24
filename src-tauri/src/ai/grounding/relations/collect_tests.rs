use super::*;
use crate::ai::grounding::relations::store::{relations, ReadUpTo, Relation};

const SISTERS: &str = r#"{"type":"sibling","a":"Jane","b":"Elizabeth","word":"sister","by":"narrator","quote":"Jane was the sister of Elizabeth."}"#;

/// A book of six sections, a passage each; every one says Jane has a sister,
/// and section 1 names Mr. Darcy too. The reader is in section 2.
fn library() -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    db.conn
        .lock()
        .unwrap()
        .execute_batch(
            "INSERT INTO books (id, title, author, file_path, status, progress, current_cfi, created_at, updated_at)
                 VALUES ('b', 'T', 'A', 'books/b.epub', 'reading', 0, 'epubcfi(/6/6!/4/2:0)', 1, 1);
             INSERT INTO ai_profiles (id, label, provider, auth_mode, base_url, model, temperature,
                     enabled, priority, created_at, updated_at)
                 VALUES ('bg', 'bg', 'custom', 'api_key', 'http://127.0.0.1:9', 'model-a', 0.2, 1, 0, 0, 0);
             INSERT INTO settings (key, value) VALUES ('ai_background_profile_id', 'bg');",
        )
        .unwrap();
    index(&db, "first");
    (dir, db)
}

/// Index the book, or index it again: the same text under new chunk ids.
fn index(db: &Db, cut: &str) {
    let conn = db.conn.lock().unwrap();
    conn.execute("DELETE FROM book_index_state", []).unwrap();
    conn.execute("DELETE FROM book_chunks", []).unwrap();
    conn.execute(
        "INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
         VALUES ('b', 'sha', 1, 6, 'ready', 1)",
        [],
    )
    .unwrap();
    for section in 0..6_i64 {
        let darcy = if section == 1 {
            " Mr. Darcy called."
        } else {
            ""
        };
        conn.execute(
            "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, text, snippet, token_estimate, created_at)
             VALUES (?1 || ?2, 'b', ?2, ?2, 'Part ' || ?2 || '. Jane was the sister of Elizabeth.' || ?3, '', 1000, 1)",
            params![cut, section, darcy],
        )
        .unwrap();
    }
}

fn collected(db: &Db) -> Vec<Relation> {
    relations(&db.reader(), "b", ReadUpTo::WholeBook).unwrap()
}

/// Which sections were asked about, in order.
#[derive(Default)]
struct Asked(Mutex<Vec<usize>>);

impl Asked {
    fn note(&self, messages: &[ChatMessage]) -> usize {
        let section = messages[1].content["Part ".len()..][..1].parse().unwrap();
        self.0.lock().unwrap().push(section);
        section
    }

    fn take(&self) -> Vec<usize> {
        std::mem::take(&mut self.0.lock().unwrap())
    }
}

/// Ask about each passage in turn. How many came to nothing.
async fn run(
    db: &Db,
    run: Run<'_>,
    asked: &Asked,
    answer: impl Fn(usize) -> AppResult<String>,
) -> usize {
    let started = crate::time::now_ms();
    let calls = CallFailures::default();
    let ask = |messages: Vec<ChatMessage>| {
        let answer = answer(asked.note(&messages));
        async { answer }
    };
    let cuts = still_to_ask(&db.reader(), "b", run).unwrap();
    let mut unusable = 0;
    for cut in cuts {
        let done = ask_one(db, "b", run, started, &cut, "m", &calls, &ask).await;
        unusable += usize::from(!done.unwrap());
    }
    unusable
}

/// A request no service answered, for this reason.
fn refuse(kind: &str) -> AppResult<String> {
    let failure = serde_json::json!({"kind": kind, "services": []});
    Err(AppError::Ai(format!("AI_ROUTE_FAILED {failure}")))
}

#[test]
fn passages_are_whole_chunks_of_one_section_up_to_the_limit() {
    let (_dir, db) = library();
    let conn = db.conn.lock().unwrap();
    // Four chunks of 1,000 tokens in the first section, two in the second.
    conn.execute("UPDATE book_chunks SET section_index = chunk_index / 4", [])
        .unwrap();
    let cuts = cut_book(&conn, "b").unwrap();
    let shape: Vec<_> = cuts
        .iter()
        .map(|cut| (cut.section_index, cut.first_chunk_index, cut.chunks.len()))
        .collect();
    assert_eq!(shape, [(0, 0, 3), (0, 3, 1), (1, 4, 2)]);
    conn.execute("UPDATE book_index_state SET status = 'building'", [])
        .unwrap();
    assert!(cut_book(&conn, "b").is_err());
}

#[tokio::test]
async fn an_unusable_answer_is_left_alone_until_the_whole_book_is_asked_for() {
    let (_dir, db) = library();
    let asked = Asked::default();
    let follow = Run::Follow { names: &[] };
    let answer = |section| match section {
        1 => Ok("I cannot help with that.".to_string()),
        2 => refuse("policy"),
        3 => Err(AppError::Ai(
            r#"AI_ROUTE_FAILED {"kind":"protocol","cut_off":true,"services":[]}"#.into(),
        )),
        _ => Ok(SISTERS.to_string()),
    };
    assert_eq!(run(&db, follow, &asked, answer).await, 3);
    assert_eq!(asked.take().len(), 6);
    assert_eq!(collected(&db).len(), 3);

    run(&db, follow, &asked, answer).await;
    assert_eq!(asked.take(), [0; 0]);
    a_moment_later(&db);
    let answer = |_| Ok(SISTERS.into());
    assert_eq!(run(&db, Run::WholeBook, &asked, answer).await, 0);
    assert_eq!(asked.take(), [1, 2, 3]);
    assert_eq!(collected(&db).len(), 6);
}

/// Wherever in a run another one's unusable answer lands, it is not bought
/// again; whether the passage had failed on an earlier day makes no difference.
#[tokio::test]
async fn an_unusable_answer_during_a_run_is_that_runs_answer_too() {
    const UNUSABLE: &str = "I cannot help with that.";
    for failed_before in [false, true] {
        for lands in ["before the list", "after the list", "while waiting"] {
            let (_dir, db) = library();
            let other = Asked::default();
            if failed_before {
                run(&db, Run::WholeBook, &other, |_| Ok(UNUSABLE.into())).await;
                other.take();
                a_moment_later(&db);
            }
            let fail = || run(&db, Run::WholeBook, &other, |_| Ok(UNUSABLE.into()));

            let started = crate::time::now_ms();
            if lands == "before the list" {
                fail().await;
            }
            let cuts = still_to_ask(&db.reader(), "b", Run::WholeBook).unwrap();
            assert_eq!(cuts.len(), 6);
            if lands == "after the list" {
                fail().await;
            }
            let (asked, calls) = (Asked::default(), CallFailures::default());
            let ask = |messages: Vec<ChatMessage>| {
                asked.note(&messages);
                async { Ok("NONE".to_string()) }
            };
            let one = |cut| ask_one(&db, "b", Run::WholeBook, started, cut, "m", &calls, &ask);
            if lands == "while waiting" {
                let held = turn(&db, "b", &cuts[0].key);
                let guard = held.lock().await;
                let waits = one(&cuts[0]);
                let fails = async {
                    tokio::task::yield_now().await; // the other one is in line now
                    let key = paid::Key {
                        kind: paid::Kind::Relations,
                        input_sha256: cuts[0].key.clone(),
                        model: "m".to_string(),
                    };
                    paid::store(&db.conn.lock().unwrap(), "b", &key, UNUSABLE).unwrap();
                    drop(guard);
                };
                assert!(!tokio::join!(waits, fails).0.unwrap());
            } else {
                for cut in &cuts {
                    assert!(!one(cut).await.unwrap(), "{lands}");
                }
                assert_eq!(other.take().len(), 6);
            }
            assert_eq!(
                asked.take(),
                [0; 0],
                "{lands}, failed before: {failed_before}"
            );
        }
    }
}

/// What is on file was answered a while ago.
fn a_moment_later(db: &Db) {
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "UPDATE ai_result_cache SET created_at = created_at - 1000",
        [],
    )
    .unwrap();
}

#[tokio::test]
async fn no_service_or_a_wrong_address_leaves_the_passage_unasked() {
    let (_dir, db) = library();
    let cuts = still_to_ask(&db.reader(), "b", Run::WholeBook).unwrap();
    for kind in ["network", "credential_invalid", "protocol"] {
        let calls = CallFailures::default();
        let ask = |_| async { refuse(kind) };
        let one = ask_one(&db, "b", Run::WholeBook, 0, &cuts[0], "m", &calls, &ask).await;
        assert!(one.is_err());
        let conn = db.reader();
        assert_eq!(
            store::passage_state(&conn, "b", &cuts[0].key).unwrap(),
            None
        );
        let on_file = paid::asked(&conn, "b", paid::Kind::Relations, &cuts[0].key).unwrap();
        assert!(on_file.is_none(), "{kind}");
    }
}
