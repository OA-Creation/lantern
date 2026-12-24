use super::*;
use crate::ai::grounding::relations::store::{save_passage, NewRelation, Passage, PassageResult};
use crate::db::Db;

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
