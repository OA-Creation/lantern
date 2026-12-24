//! Which of a book's names are one person.
//!
//! The name links say, each from its place in the book on; the joining is
//! worked out when reading, so a reader who has not got there still sees two
//! people.

use std::collections::BTreeSet;

use super::checks::SAME_PERSON;
use super::store::{NameLink, Relation};
use crate::ai::grounding::segment::is_cjk;

/// Forms of address in English, without their full stop.
const TITLES: [&str; 12] = [
    "Mr", "Mrs", "Ms", "Miss", "Dr", "Sir", "Lady", "Lord", "Madame", "Captain", "Colonel", "Aunt",
];

/// What stands between the parts of a foreign name in Chinese.
const DOTS: [char; 5] = ['·', '•', '‧', '・', '．'];

/// A name's title and the words after it.
pub(super) fn split_title(name: &str) -> (Option<&str>, Vec<&str>) {
    let mut words: Vec<&str> = name
        .split(|c: char| c.is_whitespace() || DOTS.contains(&c))
        .filter(|word| !word.is_empty())
        .collect();
    let title = words.first().map(|word| word.trim_end_matches('.'));
    let title = title.filter(|word| TITLES.contains(word));
    if title.is_some() {
        words.remove(0);
    }
    (title, words)
}

/// Whether two names are alike enough to ask: one is the other without its
/// title, its family name or, in Chinese, what comes before the given name;
/// or it looks like the short form of the other. A family name in common says
/// nothing.
pub(super) fn alike(a: &str, b: &str) -> bool {
    let foreign = a.contains(DOTS) || b.contains(DOTS);
    if !foreign && (a.contains(is_cjk) || b.contains(is_cjk)) {
        let (long, short) = if a.len() > b.len() { (a, b) } else { (b, a) };
        // 老葛朗台 is the father of the one called 葛朗台.
        return short.chars().count() > 1
            && long
                .strip_suffix(short)
                .is_some_and(|before| !matches!(before, "老" | "小" | "大"));
    }
    let ((title_a, a), (title_b, b)) = (split_title(a), split_title(b));
    if a.is_empty()
        || b.is_empty()
        || (title_a.is_some() && title_b.is_some() && title_a != title_b)
    {
        return false;
    }
    if a.starts_with(&b) || b.starts_with(&a) {
        return true;
    }
    if foreign {
        return false;
    }
    let ([a], [b]) = (&a[..], &b[..]) else {
        return false;
    };
    let (a, b) = (a.to_lowercase(), b.to_lowercase());
    let (long, short) = if a.len() > b.len() { (a, b) } else { (b, a) };
    // Lizzy, Elizabeth.
    let start: String = short.chars().take(3).collect();
    short.chars().count() > 3 && long.contains(&start)
}

fn ordered<'a>(a: &'a str, b: &'a str) -> (&'a str, &'a str) {
    if a <= b {
        (a, b)
    } else {
        (b, a)
    }
}

/// The names of each person who goes by more than one, from what the reader
/// may see: pass the links and rows read up to one position. A join that
/// would make one person of two who are tied to each other, or were found to
/// be different, is left out.
pub(crate) fn people(links: &[NameLink], rows: &[Relation]) -> Vec<Vec<String>> {
    let two: BTreeSet<_> = links
        .iter()
        .filter(|link| link.verdict == "different")
        .map(|link| ordered(&link.name_a, &link.name_b))
        .chain(
            rows.iter()
                .filter(|row| row.kind != SAME_PERSON)
                .map(|row| ordered(&row.a_printed, &row.b_printed)),
        )
        .collect();
    let mut people: Vec<Vec<String>> = Vec::new();
    for link in links.iter().filter(|link| link.verdict == "same") {
        let mut take = |name: &String| {
            let known = people.iter().position(|person| person.contains(name));
            known.map_or_else(|| vec![name.clone()], |index| people.swap_remove(index))
        };
        let mut one = take(&link.name_a);
        if one.contains(&link.name_b) {
            people.push(one);
            continue;
        }
        let other = take(&link.name_b);
        let apart = one
            .iter()
            .any(|a| other.iter().any(|b| two.contains(&ordered(a, b))));
        if apart {
            people.extend([one, other]);
        } else {
            one.extend(other);
            people.push(one);
        }
    }
    people.retain(|person| person.len() > 1);
    people
}

#[cfg(test)]
#[path = "names_tests.rs"]
mod tests;
