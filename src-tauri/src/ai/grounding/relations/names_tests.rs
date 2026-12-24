use std::sync::Mutex;

use super::*;
use crate::ai::grounding::relations::store::{
    name_links, relations, save_passage, NewRelation, Passage, PassageResult,
};
use crate::ai::grounding::retrieve::SpoilerCutoff;

const BOOK: [&str; 4] = [
    "Mr. Bennet had five daughters. Elizabeth had more quickness than her sisters.",
    "“Lizzy is not better than the others,” he said, and Elizabeth smiled. Mr. Wickham came.",
    "Old Wickham had been steward to Darcy, and Wickham was his son. “My dear Lizzy!”",
    "Elizabeth Bennet, whom her father called Lizzy, met Jane Bennet and the man named Provis.",
];

fn new_row(kind: &str, a: &str, b: &str, tie: &str, chunk: usize, quote: &str) -> NewRelation {
    let at = BOOK[chunk].find(quote).unwrap();
    NewRelation {
        kind: kind.to_string(),
        a_printed: a.to_string(),
        b_printed: b.to_string(),
        tie_word: tie.to_string(),
        note: None,
        note_language: None,
        said_by: None,
        basis: "stated".to_string(),
        quote: Evidence {
            chunk_id: format!("c{chunk}"),
            bytes: at..at + quote.len(),
        },
    }
}

/// A book of one chunk a chapter, with these rows: (type, a, b, chunk, quote).
fn library(rows: &[(&str, &str, &str, usize, &str)]) -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    {
        let mut conn = db.conn.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES ('b', 'T', 'A', 'books/b.epub', 'reading', 0, 1, 1);
             INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                 VALUES ('b', 'sha', 1, 4, 'ready', 1);
             INSERT INTO ai_profiles (id, label, provider, auth_mode, base_url, model, temperature,
                     enabled, priority, created_at, updated_at)
                 VALUES ('bg', 'bg', 'custom', 'api_key', 'http://127.0.0.1:9', 'model-a', 0.2, 1, 0, 0, 0);
             INSERT INTO settings (key, value) VALUES ('ai_background_profile_id', 'bg');",
        )
        .unwrap();
        for (index, text) in BOOK.iter().enumerate() {
            conn.execute(
                "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, text, snippet, token_estimate, created_at)
                 VALUES ('c' || ?1, 'b', ?1, ?1, ?2, '', 20, 1)",
                params![index as i64, text],
            )
            .unwrap();
        }
        for index in 0..BOOK.len() {
            let id = format!("c{index}");
            let found: Vec<NewRelation> = rows
                .iter()
                .filter(|row| row.3 == index)
                .map(|(kind, a, b, _, quote)| new_row(kind, a, b, "x", index, quote))
                .collect();
            let passage = Passage {
                key: &id,
                first_chunk_id: &id,
                last_chunk_id: &id,
            };
            let result = PassageResult::Done {
                relations: &found,
                model: "m",
                prompt_version: 1,
            };
            assert!(save_passage(&mut conn, "b", &passage, &result).unwrap());
        }
    }
    (dir, db)
}

const LIZZY: (&str, &str, &str, usize, &str) =
    ("parent", "Mr. Bennet", "Lizzy", 1, "Lizzy is not better");
const ELIZABETH: (&str, &str, &str, usize, &str) = (
    "parent",
    "Mr. Bennet",
    "Elizabeth",
    0,
    "Elizabeth had more quickness",
);

#[test]
fn names_are_alike_by_their_form_and_never_by_the_family_name() {
    for (a, b) in [
        ("Mr. Darcy", "Darcy"),
        ("Elizabeth", "Elizabeth Bennet"),
        ("Lizzy", "Elizabeth"),
        ("Eliza", "Elizabeth"),
        ("黛玉", "林黛玉"),
        ("三藏", "唐三藏"),
        ("伊丽莎白", "伊丽莎白·班纳特"),
    ] {
        assert!(alike(a, b) && alike(b, a), "{a} / {b}");
    }
    for (a, b) in [
        ("Jane Bennet", "Elizabeth Bennet"),
        ("Bennet", "Elizabeth Bennet"),
        ("Mr. Bennet", "Mrs. Bennet"),
        ("Miss Darcy", "Mr. Darcy"),
        ("Old Wickham", "Wickham"),
        ("Jane", "Elizabeth"),
        ("Ann", "Anthony"),
        ("Mr.", "Mr. Darcy"),
        ("王夫人", "王熙鳳"),
        ("玉", "黛玉"),
        ("班纳特", "伊丽莎白·班纳特"),
        ("班纳特", "伊丽莎白．班纳特"),
        ("吉英·班纳特", "伊丽莎白·班纳特"),
        ("老葛朗台", "葛朗台"),
    ] {
        assert!(!alike(a, b) && !alike(b, a), "{a} / {b}");
    }
}

#[test]
fn a_sentence_holds_all_of_the_name_and_does_not_end_at_a_title() {
    let around = |text: &str, name: &str| {
        let at = text.find(name).unwrap();
        text[sentence(text, at..at + name.len())].to_string()
    };
    let text = "It rained. “Mr. J. Darcy came,” she said. He left.";
    assert_eq!(around(text, "Darcy"), "“Mr. J. Darcy came,” she said.");
    let text = "It rained. St. John Rivers came. He left.";
    assert_eq!(around(text, "St. John Rivers"), "St. John Rivers came.");
    let text = "It rained. Diana and St. John Rivers came. He left.";
    for name in ["Diana", "Rivers"] {
        assert_eq!(around(text, name), "Diana and St. John Rivers came.");
    }
    assert_eq!(around("他來了。行者道：好！", "行者"), "行者道：好！");
}

/// Every place the open names can be asked about by: what is sent for it, and
/// the chunk that has to be read before they may be joined.
fn places(db: &Db) -> Vec<(String, String)> {
    let open = open_pairs(&db.reader(), "b").unwrap();
    open.iter()
        .flatten()
        .map(|pair| {
            (
                messages(&[pair])[1].content.clone(),
                pair.known_after.clone(),
            )
        })
        .collect()
}

#[test]
fn a_short_form_is_asked_about_where_both_have_been_shown() {
    let (_dir, db) = library(&[ELIZABETH, LIZZY]);
    // The whole chunk, though Elizabeth was in print before it.
    let sent = format!("1. Elizabeth / Lizzy\nText: {}", BOOK[1]);
    assert_eq!(places(&db), [(sent, "c1".to_string())]);

    let open = open_pairs(&db.reader(), "b").unwrap();
    let save = |verdict| {
        let (mut conn, at) = (db.conn.lock().unwrap(), &open[0][0].evidence);
        let names = ("Elizabeth", "Lizzy");
        store::save_name_link(&mut conn, "b", names, verdict, at, "c1").unwrap()
    };
    // "unsure" may be asked about again, by another place; "different" stands.
    assert!(save("unsure"));
    assert_eq!(places(&db).len(), 1);
    assert!(save("different") && !save("same"));
    assert!(places(&db).is_empty());
}

#[test]
fn father_and_son_and_sisters_are_not_asked_about() {
    let steward = "Old Wickham had been steward";
    let (_dir, db) = library(&[
        ("parent", "Old Wickham", "Wickham", 2, "Wickham was his son"),
        ("same_person", "Old Wickham", "Wickham", 2, steward),
        (
            "sibling",
            "Elizabeth Bennet",
            "Jane Bennet",
            3,
            "met Jane Bennet",
        ),
    ]);
    assert!(places(&db).is_empty());
}

#[test]
fn names_that_are_not_alike_are_asked_about_only_by_a_passage_that_says_so() {
    let provis = "the man named Provis";
    let (_dir, db) = library(&[("friend", "Darcy", "Provis", 3, provis)]);
    assert!(places(&db).is_empty());
    let (_dir, db) = library(&[("same_person", "Mr. Wickham", "Provis", 3, provis)]);
    let sent = format!("1. Mr. Wickham / Provis\nText: {provis}");
    assert_eq!(places(&db), [(sent, "c3".to_string())]);
}

/// What is sent about two names on file, and the chunk that prints both.
fn asked(chunks: &[&str], names: (&str, &str), others: &[&str]) -> Option<(String, String)> {
    let book: Vec<Text> = chunks
        .iter()
        .enumerate()
        .map(|(index, text)| Text {
            id: format!("c{index}"),
            chunk_index: index as i64,
            text: text.to_string(),
        })
        .collect();
    let all = [&[names.0, names.1], others].concat();
    let pair = by_shared_chunk(&book, names, &all)?;
    Some((messages(&[&pair])[1].content.clone(), pair.known_after))
}

#[test]
fn two_names_are_asked_about_by_the_first_chunk_that_prints_both() {
    let names = ("Anne", "Anne Elliot");
    let apart = ["There he saw little Anne.", "Anne Elliot bowed."];
    assert_eq!(asked(&apart, names, &[]), None);
    // All of the chunk, another Anne in it too, and the first mention.
    let both = "Now Anne de Bourgh sat, and Anne Elliot; then came Anne.";
    let (sent, known) = asked(&[apart[0], both], names, &[]).unwrap();
    assert_eq!(
        sent,
        format!("1. Anne / Anne Elliot\nAnne, earlier in the book: There he saw little Anne.\nText: {both}")
    );
    assert_eq!(known, "c1");
    let both = "惠岸行者與孫行者相見，行者笑道。";
    let (sent, _) = asked(&[both], ("孫行者", "行者"), &["惠岸行者"]).unwrap();
    assert!(sent.ends_with(both));
}

#[test]
fn part_of_a_longer_name_is_not_the_name_whether_or_not_that_one_is_on_file() {
    for (name, longer) in [
        ("Anne", "Anne de Bourgh"),
        ("Anne", "Mary‑Anne"),
        ("Charles", "Charles d’Artagnan"),
        ("Peter", "Peter the Great"),
        ("Collins", "—Mr. Collins"),
        ("Clare", "St. Clare"),
        ("安娜", "安娜·帕夫洛夫娜"),
        ("安娜", "安娜 · 帕夫洛夫娜"),
    ] {
        let text = format!("so {longer} came in");
        assert_eq!(place_alone(&text, name, &[name]), None, "{longer}");
    }
    for text in [
        "So. Anne’s hat fell.",
        "“Anne!” Mary said.",
        "he saw Anne, Mary and Jane",
    ] {
        assert!(place_alone(text, "Anne", &["Anne"]).is_some(), "{text}");
    }
    let (text, all) = ("甄寶玉來了，寶玉笑道。", ["寶玉", "甄寶玉"]);
    assert_eq!(place_alone(text, "寶玉", &all), text.rfind("寶玉"));
}

#[test]
fn only_a_plain_same_is_one_person() {
    let answer = "1. Ann / Mr. Ann: same\n2: different\n3. unsure";
    assert_eq!(
        read_verdicts(answer, &[("Ann", "Mr. Ann"); 4]),
        [Some("same"), Some("different"), Some("unsure"), None]
    );
    for answer in [
        "Same.",
        "1. same\n1. different",
        "1. Same family name, but different people",
        "1. same or different: unsure",
        "1. same? No, different",
        "1. different? No, same",
        "1. same?",
        "1. Ann / Mr. Ann / Anna: same",
        "1. Ann / Mr. Ann: same family name",
        "1. same\n2 different people: father and son",
        "1. same\n2. different",
        "1. same\nCorrection: 1. different",
        "1. same\n(though he may be the father)",
    ] {
        let verdict = read_verdicts(answer, &[("Ann", "Mr. Ann")])[0].unwrap_or("unsure");
        assert_eq!(verdict, "unsure", "{answer}");
    }
}

/// Settle the names with one answer for every request, and give what was sent.
async fn settle(db: &Db, answer: &str) -> (Outcome, Vec<String>) {
    let sent = Mutex::new(Vec::new());
    let outcome = settle_names(db, "b", |messages| {
        sent.lock().unwrap().push(messages[1].content.clone());
        async { Ok(answer.to_string()) }
    })
    .await
    .unwrap();
    (outcome, sent.into_inner().unwrap())
}

/// Who is one person for a reader who has read these chapters.
fn joined(db: &Db, chapter: i64) -> Vec<Vec<String>> {
    let conn = db.reader();
    let upto = ReadUpTo::Position(SpoilerCutoff::Section(chapter));
    let mut people = people(
        &name_links(&conn, "b", upto).unwrap(),
        &relations(&conn, "b", upto).unwrap(),
    );
    people.iter_mut().for_each(|names| names.sort());
    people
}

#[tokio::test]
async fn a_short_form_joins_from_where_both_have_been_shown() {
    let (_dir, db) = library(&[ELIZABETH, LIZZY]);
    let (outcome, sent) = settle(&db, "1. same").await;
    assert!(outcome.wrote && outcome.failure.is_none());
    assert_eq!(sent.len(), 1);
    assert!(joined(&db, 0).is_empty());
    assert_eq!(joined(&db, 1), [["Elizabeth", "Lizzy"]]);
    // Settled: nothing more to ask.
    assert!(settle(&db, "").await.1.is_empty());
}

#[tokio::test]
async fn anything_but_a_plain_same_leaves_two_people() {
    for answer in [
        "1. unsure",
        "1: different",
        "1. same\n1. different",
        "Same.",
        "1. Same family name, but different people",
        "1. same or different: unsure",
        "1. same? No, different",
    ] {
        let (_dir, db) = library(&[ELIZABETH, LIZZY]);
        let (outcome, _) = settle(&db, answer).await;
        assert!(joined(&db, 3).is_empty(), "{answer}");
        assert!(outcome.failure.is_none());
        // Settled all the same: it is not paid for again.
        assert!(settle(&db, "1. same").await.1.is_empty(), "{answer}");
    }
}

#[tokio::test]
async fn a_passage_that_only_implies_it_joins_them_at_its_end() {
    let (_dir, db) = library(&[]);
    {
        let mut conn = db.conn.lock().unwrap();
        conn.execute("DELETE FROM book_relation_passages", [])
            .unwrap();
        let told = new_row(
            "same_person",
            "Darcy",
            "Mr. Wickham",
            "",
            2,
            "steward to Darcy",
        );
        let passage = Passage {
            key: "both",
            first_chunk_id: "c2",
            last_chunk_id: "c3",
        };
        let result = PassageResult::Done {
            relations: &[told],
            model: "m",
            prompt_version: 1,
        };
        assert!(save_passage(&mut conn, "b", &passage, &result).unwrap());
    }
    assert_eq!(settle(&db, "1. same").await.1.len(), 1);
    assert!(joined(&db, 2).is_empty());
    assert_eq!(joined(&db, 3).len(), 1);
    assert!(settle(&db, "1. same").await.1.is_empty());
}

#[tokio::test]
async fn a_refused_request_is_taken_apart_and_costs_only_the_pair_it_is_about() {
    let (_dir, db) = library(&[
        ELIZABETH,
        LIZZY,
        (
            "friend",
            "Elizabeth",
            "Elizabeth Bennet",
            3,
            "met Jane Bennet",
        ),
        ("friend", "Wickham", "Mr. Wickham", 2, "Wickham was his son"),
        ("friend", "Darcy", "Jane Bennet", 3, "met Jane Bennet"),
        ("friend", "Darcy", "Jane", 3, "met Jane Bennet"),
    ]);
    let sent = Mutex::new(0);
    let refuse = || async {
        settle_names(&db, "b", |messages| {
            *sent.lock().unwrap() += 1;
            let refused = messages[1].content.contains("Lizzy");
            async move {
                if refused {
                    let failure = r#"AI_ROUTE_FAILED {"kind":"policy","services":[]}"#;
                    return Err(AppError::Ai(failure.to_string()));
                }
                Ok("1. different".to_string())
            }
        })
        .await
        .unwrap()
    };
    let outcome = refuse().await;
    assert!(outcome.failure.is_none() && outcome.wrote);
    let links = name_links(&db.reader(), "b", ReadUpTo::WholeBook).unwrap();
    let verdict = |name: &str| links.iter().find(|link| link.name_b == name).unwrap();
    assert_eq!(verdict("Lizzy").verdict, "unsure");
    let before = *sent.lock().unwrap();
    refuse().await;
    assert_eq!(*sent.lock().unwrap(), before, "asked once");
}

#[tokio::test]
async fn an_index_made_anew_brings_the_answers_back_and_a_deleted_book_asks_nothing() {
    let (_dir, db) = library(&[ELIZABETH, LIZZY]);
    settle(&db, "1. same").await;
    let run = |sql: &str| db.conn.lock().unwrap().execute_batch(sql).unwrap();
    run("DELETE FROM book_name_links");
    let (outcome, sent) = settle(&db, "").await;
    assert!(outcome.wrote && sent.is_empty());
    assert_eq!(joined(&db, 1).len(), 1);

    run("DELETE FROM book_name_links; DELETE FROM ai_result_cache;
         UPDATE book_chunks SET text = REPLACE(text, 'had', 'has')");
    let outcome = settle_names(&db, "b", |_| {
        run("DELETE FROM book_index_state; DELETE FROM books;");
        async { Ok("1. same".to_string()) }
    })
    .await
    .unwrap();
    assert!(!outcome.wrote);
    assert_eq!(
        paid::count(&db.reader(), "b", paid::Kind::PersonNames).unwrap(),
        0
    );
}

#[tokio::test]
async fn another_model_is_no_reason_to_ask_about_two_names_again() {
    let (_dir, db) = library(&[ELIZABETH, LIZZY]);
    let run = |sql: &str| db.conn.lock().unwrap().execute_batch(sql).unwrap();
    for answer in ["1. unsure", "1. same"] {
        run("DELETE FROM ai_result_cache; DELETE FROM book_name_links");
        assert_eq!(settle(&db, answer).await.1.len(), 1);
        for change in [
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_background_profile_id', 'gone')",
            "DELETE FROM book_name_links",
        ] {
            run(change);
            assert!(settle(&db, "1. same").await.1.is_empty(), "{answer}, {change}");
        }
    }
}

#[tokio::test]
async fn names_that_are_not_alike_need_a_passage_that_says_so() {
    let provis = "the man named Provis";
    let tie = ("friend", "Darcy", "Provis", 3, provis);
    let (_dir, db) = library(&[tie]);
    assert!(settle(&db, "1. same").await.1.is_empty());

    let told = ("same_person", "Mr. Wickham", "Provis", 3, provis);
    let (_dir, db) = library(&[told]);
    let (_, sent) = settle(&db, "1. same").await;
    assert_eq!(sent.len(), 1);
    assert!(joined(&db, 2).is_empty());
    assert_eq!(joined(&db, 3), [["Mr. Wickham", "Provis"]]);
}

#[tokio::test]
async fn a_passage_that_says_so_is_asked_about_after_an_unsure_answer() {
    let called = (
        "same_person",
        "Elizabeth",
        "Lizzy",
        3,
        "whom her father called Lizzy",
    );
    let (_dir, db) = library(&[ELIZABETH, LIZZY, called]);
    let sent = Mutex::new(0);
    settle_names(&db, "b", |messages| {
        *sent.lock().unwrap() += 1;
        let told = messages[1].content.contains("whom her father");
        async move { Ok(if told { "1. same" } else { "1. unsure" }.to_string()) }
    })
    .await
    .unwrap();
    assert_eq!(*sent.lock().unwrap(), 2);
    assert!(joined(&db, 2).is_empty());
    assert_eq!(joined(&db, 3).len(), 1);
}

#[tokio::test]
async fn two_found_to_be_different_stay_so_whatever_a_later_passage_says() {
    let called = (
        "same_person",
        "Elizabeth",
        "Lizzy",
        3,
        "whom her father called Lizzy",
    );
    let (_dir, db) = library(&[ELIZABETH, LIZZY, called]);
    let link = Evidence {
        chunk_id: "c1".to_string(),
        bytes: 0..BOOK[1].len(),
    };
    let save = |verdict| {
        let mut conn = db.conn.lock().unwrap();
        let names = ("Elizabeth", "Lizzy");
        store::save_name_link(&mut conn, "b", names, verdict, &link, "c1").unwrap()
    };
    assert!(save("different"));
    assert!(!save("unsure") && !save("same"));
    assert!(settle(&db, "1. same").await.1.is_empty());
    assert!(joined(&db, 3).is_empty());
}

#[tokio::test]
async fn an_index_made_anew_keeps_apart_two_who_were_found_to_be_different() {
    let called = |chunk, quote| ("same_person", "Darcy", "Wickham", chunk, quote);
    let forget = |db: &Db| {
        let conn = db.conn.lock().unwrap();
        conn.execute("DELETE FROM book_name_links", []).unwrap();
    };
    // Alike, and a passage that calls them one person.
    let lizzy = (
        "same_person",
        "Elizabeth",
        "Lizzy",
        3,
        "whom her father called Lizzy",
    );
    let (_dir, db) = library(&[ELIZABETH, LIZZY, lizzy]);
    assert_eq!(settle(&db, "1. different").await.1.len(), 1);
    forget(&db);
    assert!(settle(&db, "1. same").await.1.is_empty());
    assert!(joined(&db, 3).is_empty());

    // Not alike, by the later of two passages.
    let later = called(3, "the man named Provis");
    let earlier = called(2, "steward to Darcy, and Wickham");
    let (_dir, db) = library(&[later]);
    assert_eq!(settle(&db, "1. different").await.1.len(), 1);
    {
        let mut conn = db.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM book_relation_passages WHERE passage_key = 'c2'",
            [],
        )
        .unwrap();
        let passage = Passage {
            key: "c2",
            first_chunk_id: "c2",
            last_chunk_id: "c2",
        };
        let result = PassageResult::Done {
            relations: &[new_row(earlier.0, earlier.1, earlier.2, "x", 2, earlier.4)],
            model: "m",
            prompt_version: 1,
        };
        assert!(save_passage(&mut conn, "b", &passage, &result).unwrap());
    }
    forget(&db);
    assert!(settle(&db, "1. same").await.1.is_empty());
    assert!(joined(&db, 3).is_empty());
}

#[tokio::test]
async fn two_found_to_be_different_stay_so_when_other_sentences_show_them_first() {
    let (_dir, db) = library(&[ELIZABETH, LIZZY]);
    let run = |sql: &str| db.conn.lock().unwrap().execute_batch(sql).unwrap();
    assert_eq!(settle(&db, "1. different").await.1.len(), 1);
    run("DELETE FROM book_name_links; UPDATE book_chunks SET text = 'Elizabeth sat. ' || text WHERE id = 'c0'");
    assert!(settle(&db, "1. same").await.1.is_empty());
    assert!(joined(&db, 3).is_empty());
}

#[tokio::test]
async fn a_failed_request_leaves_the_pairs_for_later() {
    let (_dir, db) = library(&[ELIZABETH, LIZZY]);
    let outcome = settle_names(&db, "b", |_| async {
        Err(AppError::Other("AI_NETWORK".to_string()))
    })
    .await
    .unwrap();
    assert!(!outcome.wrote && outcome.failure.is_some());
    assert_eq!(settle(&db, "1. same").await.1.len(), 1);
}

#[test]
fn a_chain_of_names_never_makes_one_of_two_who_are_tied() {
    let link = |a: &str, b: &str, verdict: &str| NameLink {
        name_a: a.to_string(),
        name_b: b.to_string(),
        verdict: verdict.to_string(),
        quote: String::new(),
        chunk_index: 0,
    };
    let chain = [link("Ann", "Annie", "same"), link("Annie", "Anna", "same")];
    assert_eq!(people(&chain, &[]), [["Ann", "Annie", "Anna"]]);
    let mut apart = chain.to_vec();
    apart.push(link("Ann", "Anna", "different"));
    assert_eq!(people(&apart, &[]), [["Ann", "Annie"]]);
}
