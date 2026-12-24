//! The saved relationships as a reader may see them: people, each with the
//! names the book has shown to be theirs, and the ties between them.
//!
//! Everything here comes from reads cut at one position, so nothing says that
//! more is saved further on. Who is who is worked out on every read, because a
//! join the reader has not got to yet must not show in an earlier row.

use std::collections::HashMap;

use rusqlite::{params, Connection};
use serde::Serialize;

use super::alias_joins::by_alias;
use super::checks::SAME_PERSON;
use super::names::{alike, by_form, people as joined_names, split_title};
use super::store::{self, NameLink, ReadUpTo, Relation, RelationChange};
use crate::ai::grounding::aliases::{foldable_name_text, name_occurs};
use crate::error::AppResult;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Person {
    /// The first of their names the rows print. Two people can turn out to be
    /// one, and earlier passages can come in later, so whoever keeps an id
    /// finds its person again by `names`: it is always one of them.
    pub(crate) id: String,
    /// The fullest name the reader has met.
    pub(crate) name: String,
    pub(crate) names: Vec<String>,
}

/// What the story later says of a tie.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TieChange {
    /// doubted, false, ended or changed.
    pub(crate) status: String,
    pub(crate) quote: String,
    pub(crate) speaker: Option<String>,
    /// Where it stands among the changes read.
    #[serde(skip)]
    order: usize,
    /// Chunk, and place in it.
    #[serde(skip)]
    at: (i64, i64),
}

/// One tie: `a` is the `type` of `b`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Tie {
    pub(crate) id: String,
    pub(crate) a: String,
    pub(crate) b: String,
    #[serde(rename = "type")]
    pub(crate) tie_type: String,
    /// The book's own word for it; empty when the text names none.
    pub(crate) tie_word: String,
    /// stated, said or inferred.
    pub(crate) kind: String,
    pub(crate) speaker: Option<String>,
    pub(crate) note: Option<String>,
    pub(crate) quote: String,
    pub(crate) chunk_id: String,
    pub(crate) section_index: i64,
    pub(crate) chunk_index: i64,
    pub(crate) char_start: Option<i64>,
    pub(crate) char_end: Option<i64>,
    pub(crate) section_title: Option<String>,
    pub(crate) section_href: Option<String>,
    pub(crate) change: Option<TieChange>,
    #[serde(skip)]
    at: (i64, i64),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeopleRelations {
    pub(crate) people: Vec<Person>,
    pub(crate) relations: Vec<Tie>,
}

/// `knows_all`: the reader may see the whole book, even if the rows wanted
/// here stop at `upto`.
pub(crate) fn people_relations(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
    knows_all: bool,
) -> AppResult<PeopleRelations> {
    // One snapshot: a passage saved in between would bring names or changes
    // for rows that were not read.
    let conn = conn.unchecked_transaction()?;
    let mut rows = store::relations(&conn, book_id, upto)?;
    let mut links = by_form(&rows);
    links.extend(by_alias(&conn, book_id, knows_all, &rows)?);
    links.extend(store::name_links(&conn, book_id, upto)?);
    let changes = store::changes(&conn, book_id, upto)?;
    let people = list_people(&rows, &joined_names(&links, &rows));
    let place_in_chunk = |chunk_index: i64, quote: &str| -> AppResult<Option<i64>> {
        // Only a change makes the order inside one chunk matter.
        if !changes
            .iter()
            .any(|change| change.chunk_index == chunk_index)
        {
            return Ok(None);
        }
        // The last place the words stand, as when a row is saved.
        let mut texts = conn.prepare_cached(
            "SELECT text FROM book_chunks WHERE book_id = ?1 AND chunk_index = ?2",
        )?;
        let mut texts = texts.query(params![book_id, chunk_index])?;
        let at = match texts.next()? {
            Some(row) => row.get::<_, String>(0)?.rfind(quote),
            None => None,
        };
        Ok(at.map(|at| at as i64))
    };
    let guessed = guessed_rows(&people, &rows, &links);
    for index in guessed {
        rows[index].basis = "inferred".to_string();
    }
    let mut relations = ties(&people, rows, &changes, place_in_chunk)?;
    let mut place = conn.prepare(
        "SELECT section_title, section_href FROM book_chunks WHERE book_id = ?1 AND id = ?2",
    )?;
    for tie in &mut relations {
        let mut found = place.query(params![book_id, tie.chunk_id])?;
        if let Some(row) = found.next()? {
            tie.section_title = row.get(0)?;
            tie.section_href = row.get(1)?;
        }
    }
    Ok(PeopleRelations { people, relations })
}

/// The people the rows name, in the order the book brings them.
fn list_people(rows: &[Relation], joined: &[Vec<String>]) -> Vec<Person> {
    let mut people: Vec<Person> = Vec::new();
    for name in rows.iter().flat_map(|row| [&row.a_printed, &row.b_printed]) {
        if people.iter().any(|person| person.names.contains(name)) {
            continue;
        }
        let group = joined.iter().find(|names| names.contains(name));
        let names = group.cloned().unwrap_or_else(|| vec![name.clone()]);
        people.push(Person {
            id: name.clone(),
            name: fullest(&names).to_string(),
            names,
        });
    }
    people
}

/// The stated rows with a name that was not yet known to be the person's.
fn guessed_rows(people: &[Person], rows: &[Relation], links: &[NameLink]) -> Vec<usize> {
    // Who was joined by a row's own chunk, worked out once for each number of
    // links there were by then: they come in reading order.
    let mut joined: HashMap<usize, Vec<Vec<String>>> = HashMap::new();
    let mut guessed = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let names = [&row.a_printed, &row.b_printed];
        let joins = |name: &&String| person_with(people, name).is_some_and(|p| p.names.len() > 1);
        if row.basis != "stated" || !names.iter().any(joins) {
            continue;
        }
        let by_then = links.partition_point(|link| link.chunk_index <= row.chunk_index);
        let known = joined
            .entry(by_then)
            .or_insert_with(|| joined_names(&links[..by_then], rows));
        if names.iter().any(|name| is_guessed(name, people, known)) {
            guessed.push(index);
        }
    }
    guessed
}

/// Whether a row's plain "George" was not yet known to be the Mr. George it
/// is counted for now: it may have been another one, so the tie is no longer
/// plainly stated. `known` is who was joined by the time of the row.
fn is_guessed(name: &str, people: &[Person], known: &[Vec<String>]) -> bool {
    let words = |name: &str| {
        let (title, words) = split_title(name);
        (title.is_some(), foldable_name_text(&words.join(" ")))
    };
    let (titled, plain) = words(name);
    if titled || plain.contains(&' ') {
        return false;
    }
    let is_longer = |other: &String| {
        let (titled, words) = words(other);
        (titled || words != plain) && name_occurs(&words, &plain)
    };
    let known = known
        .iter()
        .find(|names| names.iter().any(|one| one == name));
    person_with(people, name).is_some_and(|person| person.names.iter().any(is_longer))
        && !known.is_some_and(|names| names.iter().any(is_longer))
}

/// The name to show: one without a title if there is one, then the longest.
fn fullest(names: &[String]) -> &str {
    let rank = |name: &&String| {
        let (title, words) = split_title(name);
        (title.is_none(), words.len(), name.chars().count())
    };
    names.iter().max_by_key(rank).map_or("", String::as_str)
}

fn person_with<'a>(people: &'a [Person], name: &str) -> Option<&'a Person> {
    let mut all = people.iter();
    all.find(|person| person.names.iter().any(|known| known == name))
}

/// The rows as ties between people. The book says most things more than once:
/// one row stands for them all, the plainest and then the first.
fn ties(
    people: &[Person],
    rows: Vec<Relation>,
    changes: &[RelationChange],
    place_in_chunk: impl Fn(i64, &str) -> AppResult<Option<i64>>,
) -> AppResult<Vec<Tie>> {
    let mut found: Vec<Tie> = Vec::new();
    for row in rows {
        if row.kind == SAME_PERSON {
            continue;
        }
        let person = |name: &str| person_with(people, name).map(|person| person.id.clone());
        let (Some(a), Some(b)) = (person(&row.a_printed), person(&row.b_printed)) else {
            continue;
        };
        if a == b {
            continue;
        }
        let shown = |name: Option<&String>| {
            let name = name?;
            Some(person_with(people, name).map_or(name, |person| &person.name)).cloned()
        };
        // Changes come in reading order, and the last one holds.
        let change = changes
            .iter()
            .enumerate()
            .rfind(|(_, change)| change.relation_id == row.id);
        let change = match change {
            Some((order, change)) => Some(TieChange {
                status: change.status.clone(),
                quote: change.quote.clone(),
                speaker: shown(change.said_by.as_ref()),
                order,
                at: (
                    change.chunk_index,
                    // It counts from the end of its chapter, past its words.
                    place_in_chunk(change.chunk_index, &change.quote)?.unwrap_or(i64::MAX),
                ),
            }),
            None => None,
        };
        let tie = Tie {
            a,
            b,
            speaker: shown(row.said_by.as_ref()),
            change,
            at: (
                row.chunk_index,
                // Words not in this chunk stand in one before it.
                place_in_chunk(row.chunk_index, &row.quote)?.unwrap_or(0),
            ),
            id: row.id,
            tie_type: row.kind,
            tie_word: row.tie_word,
            kind: row.basis,
            note: row.note,
            quote: row.quote,
            chunk_id: row.chunk_id,
            section_index: row.section_index,
            chunk_index: row.chunk_index,
            char_start: row.char_start,
            char_end: row.char_end,
            section_title: None,
            section_href: None,
        };
        match found.iter_mut().find(|other| says_the_same(other, &tie)) {
            // In place, so that the list does not move under the reader.
            Some(other) if stands_for(&tie, other) => *other = tie,
            Some(_) => {}
            None => found.push(tie),
        }
    }
    Ok(found)
}

/// Whether a tie read later says it better than the one before: the plainest
/// does, except that what the story takes back or changes is never hidden.
fn stands_for(tie: &Tie, before: &Tie) -> bool {
    let changed_at = |tie: &Tie| tie.change.as_ref().map(|change| change.order);
    let plainness = |tie: &Tie| match tie.kind.as_str() {
        "stated" => 0,
        "said" => 1,
        _ => 2,
    };
    match (changed_at(tie), changed_at(before)) {
        (None, None) => plainness(tie) < plainness(before),
        (tie, before) => tie > before,
    }
}

/// Whether two ties would read the same, `other` being the later one.
fn says_the_same(one: &Tie, other: &Tie) -> bool {
    // Said again after the story took it back, it is news.
    let after = |change: &TieChange| other.at > change.at;
    if one.tie_type != other.tie_type || one.change.as_ref().is_some_and(after) {
        return false;
    }
    let same_way = one.a == other.a && one.b == other.b;
    let turned = one.a == other.b && one.b == other.a;
    match one.tie_type.as_str() {
        "spouse" | "sibling" | "friend" | "enemy" => same_way || turned,
        // An aunt and a cousin are both relatives.
        "relative" => {
            (same_way || turned)
                && foldable_name_text(&one.tie_word) == foldable_name_text(&other.tie_word)
        }
        _ => same_way,
    }
}

/// Whom the reader means by the text they pressed: a name exactly, or else a
/// shorter or longer form of one. Nobody when it could be two people, and a
/// family name could be anybody's who has it.
pub(crate) fn person_of(people: &[Person], picked: &str) -> Option<String> {
    let picked = picked.trim().replace('\u{2019}', "'");
    let picked = picked
        .strip_suffix("'s")
        .or_else(|| picked.strip_suffix('\''))
        .unwrap_or(&picked);
    let wanted = foldable_name_text(picked);
    if wanted.is_empty() {
        return None;
    }
    let only = |fits: &dyn Fn(&str) -> bool| {
        let mut fitting = people
            .iter()
            .filter(|person| person.names.iter().any(|name| fits(name)));
        let first = fitting.next()?;
        fitting.next().is_none().then_some(first)
    };
    if let Some(person) = only(&|name| foldable_name_text(name) == wanted) {
        return Some(person.id.clone());
    }
    // The words of a name alone: without its title, and without the dots
    // between the parts of a foreign name in Chinese.
    let bare = |name: &str| foldable_name_text(&split_title(name).1.join(" "));
    let core = bare(picked);
    if core.is_empty() {
        return None;
    }
    let a_form = |name: &str| {
        let name_text = bare(name);
        alike(name, picked) && (name_occurs(&name_text, &core) || name_occurs(&core, &name_text))
    };
    only(&|name| a_form(name) || name_occurs(&bare(name), &core))
        .filter(|person| person.names.iter().any(|name| a_form(name)))
        .map(|person| person.id.clone())
}

#[cfg(test)]
#[path = "view_tests.rs"]
mod tests;
