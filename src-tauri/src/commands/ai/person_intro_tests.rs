use super::super::person_card::tests::{library, pressed, save_relation};
use super::*;
use crate::ai::grounding::relations::store::ReadUpTo;

fn card(db: &Db, entity: &str, chapter: usize, context: &str) -> Gathered {
    gather(db, &pressed(entity, chapter, Some(context))).unwrap()
}

fn sent(card: &Gathered) -> String {
    request_for(card).pop().unwrap().content
}

fn answer(db: &Db, card: &Gathered) {
    keep(db, "b", card, "any".to_string(), "person\nAn officer.").unwrap();
}

fn kept(db: &Db, card: &Gathered) -> bool {
    on_file(db, "b", card).unwrap().is_some()
}

#[test]
fn the_introduction_is_asked_for_again_only_with_a_new_passage() {
    let (_dir, db) = library();
    let first = card(&db, "Mr. Wickham", 1, "it rained");
    assert!(!kept(&db, &first));
    answer(&db, &first);
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    let related = card(&db, "Mr. Wickham", 1, "it rained");
    assert_ne!(sent(&first), sent(&related));
    let intro = on_file(&db, "b", &related).unwrap().unwrap();
    assert_eq!((&*intro.kind, &*intro.text), ("person", "An officer."));
    // Read on, to where there is one more passage with the name.
    assert!(!kept(
        &db,
        &card(&db, "Mr. Wickham", 3, "Mr. Wickham danced.")
    ));
}

#[test]
fn a_fuller_name_found_meanwhile_does_not_ask_again() {
    let (_dir, db) = library();
    answer(&db, &card(&db, "Wickham", 1, "it rained"));
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    let named = card(&db, "Wickham", 1, "it rained");
    assert_eq!(named.title, "Mr. Wickham");
    assert!(kept(&db, &named));
    // Somebody else in the same passages is somebody else.
    assert!(!kept(&db, &card(&db, "Mr. Denny", 1, "it rained")));
}

#[test]
fn going_back_never_shows_what_was_written_further_on() {
    let (_dir, db) = library();
    // Within one passage: read on is fine, turned back is not.
    let page = |end: &str| card(&db, "Colonel Forster", 5, end);
    answer(
        &db,
        &page("Colonel Forster was there. The colonel sat down."),
    );
    assert!(kept(&db, &page("The colonel sat down. Later he ran away.")));
    assert!(!kept(&db, &page("Colonel Forster was there.")));
    // Building the index again gives every passage a new id.
    let conn = db.conn.lock().unwrap();
    conn.execute("UPDATE book_chunks SET id = 'new' || id", [])
        .unwrap();
    drop(conn);
    assert!(kept(&db, &page("The colonel sat down.")));
}

#[test]
fn going_back_into_a_finished_passage_does_not_show_what_came_after() {
    // The only passage with the name, then the second of two.
    for passages in [1, 2] {
        let (_dir, db) = library();
        if passages == 2 {
            let conn = db.conn.lock().unwrap();
            let named = "UPDATE book_chunks SET text = 'Colonel Forster wrote.' WHERE id = 'c1'";
            conn.execute(named, []).unwrap();
        }
        let after = card(&db, "Colonel Forster", 6, "Mr. Wickham married Lydia.");
        assert_eq!(after.texts.len(), passages);
        assert!(after.now_reading.is_none());
        answer(&db, &after);
        assert!(kept(&db, &after));

        let middle = card(&db, "Colonel Forster", 5, "Colonel Forster was there.");
        assert_eq!(middle.texts.len(), passages - 1);
        assert_eq!(known_by(&middle, "x"), known_by(&after, "x"));
        assert!(!kept(&db, &middle), "{passages}");
        // Asked again there, it is on file for both, and not paid for again.
        std::thread::sleep(std::time::Duration::from_millis(2));
        keep(&db, "b", &middle, "other".to_string(), "person\nA colonel.").unwrap();
        for card in [&middle, &after] {
            let intro = on_file(&db, "b", card).unwrap().unwrap();
            assert_eq!(intro.text, "A colonel.");
        }
    }
}

#[test]
fn facts_reach_no_further_than_the_passages_they_are_sent_with() {
    let (_dir, db) = library();
    // Known only from a passage without the name in it: not sent, since the
    // same introduction would show before that passage too.
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO book_relation_changes (id, relation_id, book_id, status, quote,
             section_index, chunk_index)
         SELECT 'x', id, 'b', 'ended', '', 1, 1 FROM book_relations",
        [],
    )
    .unwrap();
    drop(conn);
    let here = card(&db, "Mr. Wickham", 2, "“He was my godfather,”");
    assert_eq!(here.sources.len(), 1);
    assert!(sent(&here).contains("Mr. Denny is a friend of Mr. Wickham\n"));
}

#[test]
fn one_unreadable_passage_is_no_failure_of_the_card() {
    let told = |reason: &str| worth_telling(Some(AppError::Ai(reason.to_string()))).is_err();
    assert!(!told("AI_EMPTY_RESPONSE"));
    assert!(told("AI_AUTH_FAILED"));
    assert!(worth_telling(None).is_ok());
}

#[test]
fn an_answer_is_read_with_or_without_its_first_word() {
    let intro = |answer: &str| read_intro(answer).map(|intro| (intro.kind, intro.text));
    let of = |kind: &str, text: &str| Some((kind.to_string(), text.to_string()));
    assert_eq!(intro("person\n\n他是军官。"), of("person", "他是军官。"));
    assert_eq!(intro("**Term**\n限定继承。"), of("term", "限定继承。"));
    assert_eq!(
        intro("他是军官。\n很讨人喜欢。"),
        of("person", "他是军官。\n很讨人喜欢。")
    );
    assert_eq!(intro("person"), None);
    assert_eq!(intro("  "), None);
}

#[test]
fn what_the_story_took_back_is_not_a_fact_and_a_guess_is_marked_as_one() {
    let (_dir, db) = library();
    let friend = ("Mr. Denny", "Mr. Wickham");
    save_relation(&db, 0, "friend", friend, "Mr. Denny");
    let read = || view::people_relations(&db.reader(), "b", ReadUpTo::WholeBook, true).unwrap();
    let mut known = read();
    let plain = "Mr. Denny is a friend of Mr. Wickham";
    assert_eq!(facts_about(&known, "Mr. Wickham"), [plain]);
    known.relations[0].kind = "inferred".to_string();
    let guess = facts_about(&known, "Mr. Wickham");
    assert_eq!(guess, [format!("{plain} (not certain)")]);

    let id = known.relations[0].id.clone();
    let after = |status: &str, chunk: i64| {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO book_relation_changes (id, relation_id, book_id, status, quote,
                 section_index, chunk_index) VALUES (?1, ?2, 'b', ?1, '', ?3, ?3)",
            rusqlite::params![status, id, chunk],
        )
        .unwrap();
        drop(conn);
        facts_about(&read(), "Mr. Wickham")
    };
    assert_eq!(after("doubted", 1), [format!("{plain} (not certain)")]);
    assert_eq!(after("ended", 2), [format!("{plain} (this is over)")]);
    assert!(after("false", 3).is_empty());
}

#[test]
fn a_name_two_people_have_brings_neither_of_them_the_others_facts() {
    let (_dir, db) = library();
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    save_relation(&db, 3, "enemy", ("Mr. Wickham", "Lydia"), "danced");
    for (passage, full) in [("c0", "George Wickham"), ("c3", "Henry Wickham")] {
        let conn = db.conn.lock().unwrap();
        for (name, other, sort) in [
            ("Mr. Wickham", "", "shared"),
            ("Mr. Wickham", full, ""),
            (full, "", "full"),
            (full, "Mr. Wickham", ""),
        ] {
            conn.execute(
                "INSERT INTO book_passage_names VALUES ('b', ?1, ?2, ?3, 0, 0, ?4)",
                [passage, name, other, sort],
            )
            .unwrap();
        }
    }
    // Neither the one read of first, nor both.
    let either = card(&db, "Mr. Wickham", 6, "Mr. Wickham");
    assert!(!sent(&either).contains("Mr. Denny is a friend"));
    let henry = card(&db, "Henry Wickham", 6, "Henry Wickham");
    assert_eq!(henry.names, ["Henry Wickham"]);
    assert!(!sent(&henry).contains("Mr. Denny is a friend"));
}

#[test]
fn somebody_new_is_not_told_of_as_whoever_had_a_name_like_theirs() {
    let (_dir, db) = library();
    save_relation(&db, 0, "friend", ("Mr. Denny", "Wickham"), "Mr. Denny");
    // His row stands at the end of its passage, after the last text with his name.
    save_relation(&db, 6, "enemy", ("Henry Wickham", "Lydia"), "Lydia");
    let conn = db.conn.lock().unwrap();
    let named = "UPDATE book_chunks SET text = 'Henry Wickham wrote.' WHERE id = 'c5'";
    conn.execute(named, []).unwrap();
    drop(conn);
    let mut ask = pressed("Henry Wickham", 6, None);
    ask.whole_book = true;
    let henry = gather(&db, &ask).unwrap();
    assert_eq!(henry.title, "Henry Wickham");
    assert!(!sent(&henry).contains("Mr. Denny is a friend"));
}
