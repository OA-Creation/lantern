use super::*;
use crate::ai::grounding::index;
use crate::db::Db;

const TABLES: [&str; 4] = [
    "book_relations",
    "book_relation_changes",
    "book_name_links",
    "book_relation_passages",
];

/// Two books of two sections, two chunks each. `txt` gives the chunks the
/// book-wide offsets only a TXT has, 100 a chunk.
fn library(txt: bool) -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    {
        let conn = db.conn.lock().unwrap();
        for book in ["b1", "b2"] {
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES (?1, 'T', 'A', 'books/' || ?1 || '.epub', 'reading', 0, 1, 1)",
                params![book],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                 VALUES (?1, 'sha', 1, 4, 'ready', 1)",
                params![book],
            )
            .unwrap();
            for index in 0..4_i64 {
                conn.execute(
                    "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, char_start,
                         char_end, text, snippet, token_estimate, created_at)
                     VALUES (?1 || '-c' || ?2, ?1, ?2, ?2 / 2, ?3, ?3 + 100, 'text', '', 8, 1)",
                    params![book, index, txt.then_some(index * 100)],
                )
                .unwrap();
            }
        }
    }
    (dir, db)
}

/// A relationship quoted at 100..119 in chunk 1, a change to it and a name
/// link quoted at 200..220 in chunk 2, and both sections asked about.
fn seed(db: &Db, book: &str, txt: bool) {
    let conn = db.conn.lock().unwrap();
    let at = |offset: i64| txt.then_some(offset);
    conn.execute(
        "INSERT INTO book_relations VALUES ('r-' || ?1, ?1, 'relative', 'Ann', 'Bob', 'aunt', NULL,
             NULL, NULL, 'stated', 'Ann is his aunt', ?1 || '-c1', 0, 1, ?2, ?3, 'm', 1, 1)",
        params![book, at(100), at(119)],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO book_relation_changes
         VALUES ('x-' || ?1, 'r-' || ?1, ?1, 'false', 'q', NULL, 1, 2, ?2, ?3)",
        params![book, at(200), at(220)],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO book_name_links VALUES (?1, 'Ann', 'Mrs. Hale', 'same', 'q', 1, 2, ?2)",
        params![book, at(220)],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO book_relation_passages
         VALUES (?1, 'p0', 0, 0, 1, 'done'), (?1, 'p1', 1, 2, 3, 'failed')",
        params![book],
    )
    .unwrap();
}

/// How many rows of (relations, changes, name links, passages) a reader sees.
fn seen(db: &Db, upto: ReadUpTo) -> [usize; 4] {
    let conn = db.reader();
    [
        relations(&conn, "b1", upto).unwrap().len(),
        changes(&conn, "b1", upto).unwrap().len(),
        name_links(&conn, "b1", upto).unwrap().len(),
        passages(&conn, "b1", upto).unwrap().len(),
    ]
}

fn counts(conn: &Connection, book: &str) -> [i64; 4] {
    TABLES.map(|table| {
        conn.query_row(
            &format!("SELECT COUNT(*) FROM {table} WHERE book_id = ?1"),
            params![book],
            |row| row.get(0),
        )
        .unwrap()
    })
}

fn prefix(section: i64, chunk_index: i64) -> ReadUpTo {
    ReadUpTo::Position(SpoilerCutoff::SectionPrefix {
        section,
        chunk_index,
    })
}

#[test]
fn an_epub_reader_sees_only_what_lies_before_the_cutoff() {
    let (_dir, db) = library(false);
    seed(&db, "b1", false);
    assert_eq!(seen(&db, prefix(0, -1)), [0, 0, 0, 0]);
    assert_eq!(seen(&db, prefix(0, 0)), [0, 0, 0, 1]);
    assert_eq!(seen(&db, prefix(0, 1)), [1, 0, 0, 1]);
    // The later chapter's change and name link leave the older row unmarked
    // and the two names two people.
    assert_eq!(seen(&db, prefix(1, 1)), [1, 0, 0, 1]);
    assert_eq!(seen(&db, prefix(1, 2)), [1, 1, 1, 2]);

    let section = |section| ReadUpTo::Position(SpoilerCutoff::Section(section));
    assert_eq!(seen(&db, section(-1)), [0, 0, 0, 0]);
    assert_eq!(seen(&db, section(0)), [1, 0, 0, 1]);
    assert_eq!(seen(&db, section(1)), [1, 1, 1, 2]);
    assert_eq!(seen(&db, ReadUpTo::WholeBook), [1, 1, 1, 2]);
    // An EPUB has no character offsets, so such a cutoff proves nothing.
    let character = ReadUpTo::Position(SpoilerCutoff::Character(9_999));
    assert_eq!(seen(&db, character), [0, 0, 0, 0]);
}

#[test]
fn a_txt_reader_sees_a_row_once_its_quote_has_ended() {
    let (_dir, db) = library(true);
    seed(&db, "b1", true);
    let at = |offset| ReadUpTo::Position(SpoilerCutoff::Character(offset));
    assert_eq!(seen(&db, at(118)), [0, 0, 0, 1]);
    assert_eq!(seen(&db, at(119)), [1, 0, 0, 1]);
    assert_eq!(seen(&db, at(219)), [1, 0, 0, 1]);
    assert_eq!(seen(&db, at(220)), [1, 1, 1, 1]);
    assert_eq!(seen(&db, at(300)), [1, 1, 1, 2]);
}

#[test]
fn deleting_a_book_removes_its_rows_from_all_four_tables() {
    let (_dir, db) = library(false);
    seed(&db, "b1", false);
    seed(&db, "b2", false);
    let mut conn = db.conn.lock().unwrap();
    // The registry on its own, without the triggers behind it.
    conn.execute_batch("DROP TRIGGER book_relations_index_dropped")
        .unwrap();
    let tx = conn.transaction().unwrap();
    crate::sync::merge::cascade_delete(&tx, crate::sync::merge::entity::BOOK, "b1", 2).unwrap();
    tx.commit().unwrap();
    assert_eq!(counts(&conn, "b1"), [0; 4]);
    assert_eq!(counts(&conn, "b2"), [1, 1, 1, 2]);
}

#[test]
fn giving_up_an_index_removes_its_rows_from_all_four_tables() {
    for statement in [
        // `index::ensure_index`, `index::force_reindex`, a replaced file.
        "UPDATE book_index_state SET status = 'building' WHERE book_id = 'b1'",
        "DELETE FROM book_index_state WHERE book_id = 'b1'",
        "UPDATE books SET source_sha256 = 'other' WHERE id = 'b1'",
    ] {
        let (_dir, db) = library(false);
        seed(&db, "b1", false);
        seed(&db, "b2", false);
        {
            let conn = db.conn.lock().unwrap();
            index::guard_source_changes(&conn).unwrap();
            conn.execute(statement, []).unwrap();
            assert_eq!(counts(&conn, "b1"), [0; 4], "{statement}");
            assert_eq!(counts(&conn, "b2"), [1, 1, 1, 2], "{statement}");
        }
    }
}

#[test]
fn rows_never_reach_a_snapshot() {
    let (_dir, db) = library(false);
    let dump = || {
        serde_json::to_string(&crate::sync::snapshot::dump_state(&db.reader()).unwrap()).unwrap()
    };
    let before = dump();
    seed(&db, "b1", false);
    assert_eq!(dump(), before);
}
