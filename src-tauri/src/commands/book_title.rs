//! Clean a book's title when the reader asks for 「整理整本书」: a file often
//! calls itself 「书名：宣传语【畅销百万册】」, and the shelf should say 书名.
//!
//! The rule is "replace only when sure, otherwise leave it". What tells one
//! book from another cannot be listed in code (「权力的游戏」 looks just like a
//! slogan), so the title changes only when three things agree:
//!
//! 1. A model sorts the title's numbered pieces and is sure (`propose`). It
//!    never writes a title: the new one is the old one with pieces taken out
//!    (`without`), so it cannot translate, correct or complete.
//! 2. No removed piece counts a volume or names an edition (`is_numbered`).
//!    This is the only wording the code knows. Do not grow it: a case it
//!    misses belongs in the prompts.
//! 3. Asked separately, without seeing the first answer, the model finds no
//!    removed piece that could tell the book from another (`confirms`).
//!
//! This file only judges a title. Nothing calls it yet; writing the title and
//! the call from 「整理整本书」 come next.
#![allow(dead_code)]

use std::ops::Range;

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::json;

use super::ai::ChatMessage;

const SORT_PROMPT: &str = include_str!("book_title/sort_prompt.txt");
const CHECK_PROMPT: &str = include_str!("book_title/check_prompt.txt");

const REMOVABLE: [&str; 4] = ["praise", "describes", "label", "author"];
const OPEN: &str = "【[（(《〈「『〔";
const CLOSE: &str = "】]）)》〉」』〕";
const LOOSE: &str = "：:｜|—–_，；-";

fn is_cjk(character: char) -> bool {
    matches!(character, '\u{3400}'..='\u{9fff}' | '\u{3040}'..='\u{30ff}' | '\u{ac00}'..='\u{d7af}')
}

/// Where the pieces are that a title can lose. English words are never pieces
/// of their own: only punctuation, or a space beside a Chinese character, ends
/// one. A work named inside brackets (「电视剧《天道》原著」) ends none, and a
/// country mark stays with its name (「[英]道金斯」).
fn spans(title: &str) -> Vec<Range<usize>> {
    let mut found = Vec::new();
    let mut start = 0;
    let mut open = 0usize;
    for (position, character) in title.char_indices() {
        let end = position + character.len_utf8();
        let before = title[..position].chars().next_back();
        let after = title[end..].chars().next();
        let both = |test: fn(char) -> bool| before.is_some_and(test) && after.is_some_and(test);
        let either = |test: fn(char) -> bool| before.is_some_and(test) || after.is_some_and(test);
        let ends = match character {
            ':' => !both(|c| c.is_ascii_digit()),
            '-' => both(char::is_whitespace) || either(is_cjk),
            c if c.is_whitespace() => {
                let left = title[..position].trim_end().chars().next_back();
                let right = title[end..].trim_start().chars().next();
                left.is_some_and(is_cjk) || right.is_some_and(is_cjk)
            }
            '《' | '》' => open == 0,
            c => OPEN.contains(c) || CLOSE.contains(c) || LOOSE.contains(c),
        };
        if ends && !"《》".contains(character) {
            if OPEN.contains(character) {
                open += 1;
            } else if CLOSE.contains(character) {
                open = open.saturating_sub(1);
                let mut mark = title[start..position].chars();
                let one = mark.next().filter(|c| is_cjk(*c) && !is_count(*c));
                let opened = title[..start].chars().next_back();
                if one.is_some()
                    && mark.next().is_none()
                    && opened.is_some_and(|c| is_pair(c, character))
                    && after.is_some_and(is_cjk)
                {
                    start -= opened.map_or(0, char::len_utf8);
                    continue;
                }
            }
        }
        if ends {
            found.push(start..position);
            start = end;
        }
    }
    found.push(start..title.len());
    found
        .into_iter()
        .map(|span| {
            let piece = &title[span.clone()];
            let start = span.start + piece.len() - piece.trim_start().len();
            start..start + piece.trim().len()
        })
        .filter(|span| !span.is_empty())
        .collect()
}

fn pieces(title: &str) -> Vec<&str> {
    spans(title).into_iter().map(|span| &title[span]).collect()
}

/// The title inside 《》, when those marks wrap all of it.
fn unwrapped(title: &str) -> Option<&str> {
    let inner = title.trim().strip_prefix('《')?.strip_suffix('》')?.trim();
    (!inner.is_empty() && !inner.contains(['《', '》'])).then_some(inner)
}

/// `title` with the pieces at `gone` taken out, together with the brackets and
/// separators that only served them. `None` when that would leave a bracket
/// open or change what stays.
fn without(title: &str, gone: &[usize]) -> Option<String> {
    let spans = spans(title);
    let mut left = String::new();
    let mut from = 0;
    for &index in gone {
        let span = spans.get(index)?;
        left.push_str(title.get(from..span.start)?);
        from = span.end;
        left = close_gap(&left, title, &mut from)?;
    }
    left.push_str(&title[from..]);
    let new = left.trim_matches(|c: char| c.is_whitespace() || LOOSE.contains(c));
    let new = unwrapped(new).unwrap_or(new);

    let mut kept: Vec<&str> = pieces(title);
    let mut index = 0;
    kept.retain(|_| {
        index += 1;
        !gone.contains(&(index - 1))
    });
    // 「2001」 without "A Space Odyssey" names nothing.
    let whole = pieces(new) == kept && is_balanced(new);
    (whole && new.chars().any(char::is_alphabetic)).then(|| new.to_string())
}

fn is_pair(open: char, close: char) -> bool {
    let place = |set: &str, side| set.chars().position(|c| c == side);
    place(OPEN, open).is_some_and(|at| place(CLOSE, close) == Some(at))
}

fn is_balanced(title: &str) -> bool {
    let mut open = Vec::new();
    title.chars().all(|c| {
        if OPEN.contains(c) {
            open.push(c);
        }
        !CLOSE.contains(c) || open.pop().is_some_and(|before| is_pair(before, c))
    }) && open.is_empty()
}

/// Join what stands before and after a removed piece. Moves `from` past what
/// is dropped on the right.
fn close_gap(left: &str, title: &str, from: &mut usize) -> Option<String> {
    let mut left = left.trim_end();
    loop {
        let right = title[*from..].trim_start();
        let after = right.chars().next();
        let before = left.chars().next_back();
        let is = |side: Option<char>, set: &str| side.is_some_and(|c| set.contains(c));
        let skip = |c: Option<char>| title.len() - right.len() + c.map_or(0, char::len_utf8);
        let shorter = before.map_or(left, |c| left[..left.len() - c.len_utf8()].trim_end());
        if is(before, OPEN) {
            if is(after, LOOSE) {
                *from = skip(after);
            } else if is(after, CLOSE) {
                if !is_pair(before?, after?) {
                    return None;
                }
                left = shorter;
                *from = skip(after);
            } else {
                *from = skip(None);
                return after.map(|_| left.to_string());
            }
        } else if is(before, LOOSE) {
            left = shorter;
        } else if before.is_none() {
            if is(after, CLOSE) {
                return None;
            }
            *from = skip(None);
            if !is(after, LOOSE) {
                return Some(String::new());
            }
            *from = skip(after);
        } else if after.is_none() || is(after, CLOSE) || is(after, LOOSE) || is(after, OPEN) {
            return Some(left.to_string());
        } else {
            *from = skip(None);
            return Some(format!("{left} "));
        }
    }
}

fn is_figure(c: char) -> bool {
    c.is_ascii_digit() || matches!(c, '０'..='９' | 'Ⅰ'..='ⅿ')
}

fn is_count(c: char) -> bool {
    is_figure(c) || "零一二三四五六七八九十百两上中下".contains(c)
}

/// Whether a piece counts a volume or names an edition: 第二部, 全3册, 卷上,
/// 修订版, Book Two, 2nd Edition, 「某某 2」, "Something II".
fn is_numbered(piece: &str) -> bool {
    const COUNTS: [&str; 13] = [
        "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "first",
        "second", "third",
    ];
    let chars: Vec<char> = piece.chars().collect();
    let unit = |c: char| "卷册冊部集季辑輯篇编編".contains(c);
    if chars.iter().all(|c| is_count(*c))
        || chars
            .windows(2)
            .any(|pair| unit(pair[0]) && is_count(pair[1]) || is_count(pair[0]) && unit(pair[1]))
        || piece.replace("出版", "").contains('版')
    {
        return true;
    }

    let lower = piece.to_lowercase();
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    let roman = |word: &str| word.chars().all(|c| matches!(c, 'i' | 'v' | 'x'));
    let counted = |word: &str| {
        word.chars().all(|c| c.is_ascii_digit()) || roman(word) || COUNTS.contains(&word)
    };
    let part = |word: &str| {
        let word = word.trim_end_matches('s');
        ["volume", "vol", "book", "part", "season", "episode"].contains(&word)
    };
    if words.contains(&"edition")
        || words
            .windows(2)
            .any(|pair| part(pair[0]) && counted(pair[1]) || counted(pair[0]) && part(pair[1]))
    {
        return true;
    }
    // A small number at the end reads as a volume, but 「豆瓣9.5」 is a rating.
    let digits = chars.iter().rev().take_while(|c| is_figure(**c)).count();
    let mut before = chars.iter().rev().skip(digits);
    let rating = before.next() == Some(&'.') && before.next().is_some_and(char::is_ascii_digit);
    (1..=3).contains(&digits) && !rating || words.last().is_some_and(|word| roman(word))
}

/// A shorter title, not yet checked by the second question.
#[derive(Debug, PartialEq)]
struct Proposal {
    title: String,
    removed: Vec<String>,
}

/// The JSON object in a model's reply, whatever stands around it.
fn parse<T: DeserializeOwned>(reply: &str) -> Option<T> {
    let json = reply.get(reply.find('{')?..=reply.rfind('}')?)?;
    serde_json::from_str(json).ok()
}

/// Read the answer to the first question (`sort_messages`).
fn propose(title: &str, reply: &str) -> Option<Proposal> {
    #[derive(Deserialize)]
    struct Sorted {
        n: usize,
        kind: String,
    }
    #[derive(Deserialize)]
    struct Reply {
        pieces: Vec<Sorted>,
        sure: bool,
    }
    let reply: Reply = parse(reply)?;
    let pieces = pieces(title);
    let in_order = reply.pieces.iter().map(|piece| piece.n);
    if !reply.sure
        || !in_order.eq(1..=pieces.len())
        || !reply.pieces.iter().any(|piece| piece.kind == "name")
    {
        return None;
    }
    let gone: Vec<usize> = reply
        .pieces
        .iter()
        .filter(|piece| REMOVABLE.contains(&piece.kind.as_str()))
        .map(|piece| piece.n - 1)
        .collect();
    if gone.is_empty() || gone.iter().any(|&index| is_numbered(pieces[index])) {
        return None;
    }
    Some(Proposal {
        title: without(title, &gone)?,
        removed: gone.iter().map(|&at| pieces[at].to_string()).collect(),
    })
}

/// Read the answer to the second question (`check_messages`): true only when
/// it says of every removed piece that it tells no books apart.
fn confirms(proposal: &Proposal, reply: &str) -> bool {
    #[derive(Deserialize)]
    struct Answer {
        n: usize,
        apart: bool,
    }
    #[derive(Deserialize)]
    struct Reply {
        answers: Vec<Answer>,
    }
    parse::<Reply>(reply).is_some_and(|reply| {
        let in_order = reply.answers.iter().map(|answer| answer.n);
        in_order.eq(1..=proposal.removed.len()) && reply.answers.iter().all(|a| !a.apart)
    })
}

fn numbered_list<S: AsRef<str>>(pieces: &[S]) -> Vec<serde_json::Value> {
    let numbered = pieces.iter().enumerate();
    numbered
        .map(|(index, piece)| json!({ "n": index + 1, "text": piece.as_ref() }))
        .collect()
}

fn ask(prompt: &str, data: serde_json::Value) -> Vec<ChatMessage> {
    vec![
        ChatMessage {
            role: "system".to_string(),
            content: prompt.to_string(),
        },
        ChatMessage {
            role: "user".to_string(),
            content: data.to_string(),
        },
    ]
}

fn sort_messages(title: &str, author: &str, language: Option<&str>) -> Vec<ChatMessage> {
    let pieces = numbered_list(&pieces(title));
    let data = json!({ "title": title, "author": author, "language": language, "pieces": pieces });
    ask(SORT_PROMPT, data)
}

fn check_messages(title: &str, author: &str, proposal: &Proposal) -> Vec<ChatMessage> {
    let removed = numbered_list(&proposal.removed);
    let data =
        json!({ "title": title, "author": author, "short": proposal.title, "removed": removed });
    ask(CHECK_PROMPT, data)
}

#[cfg(test)]
mod tests;
