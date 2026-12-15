use super::{BlockText, SectionText, CHUNK_MAX_TOKENS, CHUNK_TARGET_TOKENS, SNIPPET_MAX_CHARS};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChunkDraft {
    pub section_index: i64,
    pub section_href: Option<String>,
    pub section_title: Option<String>,
    pub char_start: Option<i64>,
    pub char_end: Option<i64>,
    pub text: String,
    pub snippet: String,
    pub token_estimate: usize,
}

fn is_cjk(character: char) -> bool {
    matches!(character as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF |
        0x3040..=0x309F | 0x30A0..=0x30FF | 0xAC00..=0xD7AF
    )
}

pub fn estimate_tokens(text: &str) -> usize {
    let cjk = text.chars().filter(|character| is_cjk(*character)).count();
    let non_cjk_bytes = text.len().saturating_sub(
        text.chars()
            .filter(|character| is_cjk(*character))
            .map(char::len_utf8)
            .sum::<usize>(),
    );
    cjk + non_cjk_bytes.div_ceil(4)
}

fn normalize_whitespace(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_at_boundary(value: &str, maximum: usize) -> String {
    let chars = value.chars().collect::<Vec<_>>();
    if chars.len() <= maximum {
        return value.to_string();
    }
    let mut end = maximum;
    while end > 0
        && !chars[end - 1].is_whitespace()
        && !matches!(chars[end - 1], '。' | '．' | '.' | '!' | '?' | '！' | '？')
    {
        end -= 1;
    }
    if end == 0 {
        end = maximum;
    }
    chars[..end]
        .iter()
        .collect::<String>()
        .trim_end()
        .to_string()
}

fn snippet_for(text: &str) -> String {
    truncate_at_boundary(&normalize_whitespace(text), SNIPPET_MAX_CHARS)
}

/// Terminators that end a sentence on their own. Chinese prose puts no space
/// after `。`, so requiring one — as the halfwidth rule does — finds no
/// boundary anywhere in a Chinese paragraph.
const TERMINATORS_ALWAYS_CUT: [char; 3] = ['。', '！', '？'];

/// Terminators that only end a sentence when whitespace or the end of the text
/// follows. That lookahead is what keeps `3.14`, `v2.13.1` and `$1.50` whole.
const TERMINATORS_CUT_BEFORE_SPACE: [char; 4] = ['.', '!', '?', '．'];

/// Words whose trailing period belongs to the word. Without this the reader is
/// quoted `Mr.` as an example sentence — these fire constantly in English
/// fiction, which is most of what Lantern reads.
const ABBREVIATIONS: [&str; 24] = [
    "mr", "mrs", "ms", "dr", "prof", "st", "mt", "fr", "jr", "sr", "rev", "hon", "no", "vs", "etc",
    "al", "cf", "fig", "approx", "inc", "ltd", "co", "dept", "univ",
];

/// Punctuation that belongs to the sentence it closes rather than to the next
/// one: the `」` in `好的。」`, or the `！` in `真的吗？！`. Cutting straight after
/// the terminator would start the following sentence with an orphaned bracket.
fn is_sentence_tail(character: char) -> bool {
    matches!(
        character,
        '」' | '』'
            | '）'
            | '》'
            | '〉'
            | '】'
            | '〕'
            | '｝'
            | '”'
            | '’'
            | '"'
            | '\''
            | ')'
            | ']'
            | '}'
    ) || TERMINATORS_ALWAYS_CUT.contains(&character)
        || TERMINATORS_CUT_BEFORE_SPACE.contains(&character)
}

/// Whether the `.` at `dot_index` is part of a word rather than the end of a
/// sentence. Three shapes, cheapest first: a run of periods (`paused...`), a
/// dotted initialism recognised by shape rather than by dictionary (`U.S.`,
/// `Ph.D.`, `e.g.`), and the abbreviation list above.
///
/// Each of these errs toward *not* cutting. That is the safe direction: an
/// under-split example sentence is longer than it needed to be, an over-split
/// one is a fragment the reader cannot read.
fn is_word_internal_period(chars: &[char], dot_index: usize) -> bool {
    if dot_index > 0 && chars[dot_index - 1] == '.' {
        return true;
    }
    if dot_index >= 2 && chars[dot_index - 2] == '.' {
        return true;
    }
    let start = chars[..dot_index]
        .iter()
        .rposition(|character| !character.is_alphabetic())
        .map_or(0, |position| position + 1);
    if start == dot_index {
        return false;
    }
    let word = chars[start..dot_index]
        .iter()
        .flat_map(|character| character.to_lowercase())
        .collect::<String>();
    ABBREVIATIONS.contains(&word.as_str())
}

pub(crate) fn sentence_split(text: &str) -> Vec<String> {
    let chars = text.chars().collect::<Vec<_>>();
    let mut chunks = Vec::new();
    let mut start = 0;
    let mut index = 0;
    while index < chars.len() {
        let character = chars[index];
        let cut_at = if TERMINATORS_ALWAYS_CUT.contains(&character) {
            let mut tail = index + 1;
            while tail < chars.len() && is_sentence_tail(chars[tail]) {
                tail += 1;
            }
            Some(tail)
        } else if TERMINATORS_CUT_BEFORE_SPACE.contains(&character)
            && (index + 1 == chars.len() || chars[index + 1].is_whitespace())
            && !(character == '.' && is_word_internal_period(&chars, index))
        {
            Some(index + 1)
        } else {
            None
        };
        let Some(cut_at) = cut_at else {
            index += 1;
            continue;
        };
        let sentence: String = chars[start..cut_at].iter().collect();
        if !sentence.trim().is_empty() {
            chunks.push(sentence);
        }
        start = cut_at;
        index = cut_at;
    }
    if start < chars.len() {
        let rest: String = chars[start..].iter().collect();
        if !rest.trim().is_empty() {
            chunks.push(rest);
        }
    }
    if chunks.is_empty() {
        vec![text.to_string()]
    } else {
        chunks
    }
}

/// Break text that offers no sentence boundary at all — a PDF text layer, or
/// a stretch of prose with no terminator — into pieces under the hard
/// maximum. Words stay whole where the text has spaces; a script that does
/// not use them falls back to a character cut.
fn split_without_terminator(text: &str) -> Vec<String> {
    let mut pieces = Vec::new();
    let mut current = String::new();
    for character in text.chars() {
        let mut next = current.clone();
        next.push(character);
        if !current.is_empty() && estimate_tokens(&next) > CHUNK_MAX_TOKENS {
            // Back off to the last space when there is one in the second half
            // — otherwise a script that uses no spaces (CJK) would take the
            // hard cut, which there costs one character rather than a word.
            let cut = current
                .rfind(char::is_whitespace)
                .filter(|index| *index >= current.len() / 2);
            let rest = cut
                .map(|index| current.split_off(index + 1))
                .unwrap_or_default();
            pieces.push(current.trim().to_string());
            current = rest;
        }
        current.push(character);
    }
    if !current.trim().is_empty() {
        pieces.push(current.trim().to_string());
    }
    pieces
}

fn split_oversized_block(block: &BlockText) -> Vec<BlockText> {
    if estimate_tokens(&block.text) <= CHUNK_MAX_TOKENS {
        return vec![block.clone()];
    }
    let sentences = sentence_split(&block.text);
    let mut result = Vec::new();
    let mut current = String::new();
    for sentence in sentences {
        // One "sentence" can itself exceed the hard maximum when the block
        // contains no terminator at all — `sentence_split` then returns the
        // whole block unchanged. Cutting it is the only way to keep the
        // chunk under the cap it exists to enforce.
        if estimate_tokens(&sentence) > CHUNK_MAX_TOKENS {
            if !current.is_empty() {
                result.push(BlockText {
                    text: std::mem::take(&mut current),
                    char_start: block.char_start,
                    char_end: block.char_end,
                });
            }
            for piece in split_without_terminator(&sentence) {
                result.push(BlockText {
                    text: piece,
                    char_start: block.char_start,
                    char_end: block.char_end,
                });
            }
            continue;
        }
        let next = if current.is_empty() {
            sentence.clone()
        } else {
            format!("{current} {sentence}")
        };
        if !current.is_empty() && estimate_tokens(&next) > CHUNK_MAX_TOKENS {
            result.push(BlockText {
                text: current,
                char_start: block.char_start,
                char_end: block.char_end,
            });
            current = sentence;
        } else {
            current = next;
        }
    }
    if !current.is_empty() {
        result.push(BlockText {
            text: current,
            char_start: block.char_start,
            char_end: block.char_end,
        });
    }
    result
}

fn draft(section: &SectionText, blocks: &[BlockText]) -> Option<ChunkDraft> {
    let text = blocks
        .iter()
        .map(|block| block.text.trim())
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if text.is_empty() {
        return None;
    }
    Some(ChunkDraft {
        section_index: section.section_index,
        section_href: section.section_href.clone(),
        section_title: section.section_title.clone(),
        char_start: blocks.iter().filter_map(|block| block.char_start).min(),
        char_end: blocks.iter().filter_map(|block| block.char_end).max(),
        snippet: snippet_for(&text),
        token_estimate: estimate_tokens(&text),
        text,
    })
}

pub fn chunk_sections(sections: Vec<SectionText>) -> Vec<ChunkDraft> {
    let mut chunks = Vec::new();
    for section in sections {
        let blocks = section
            .blocks
            .iter()
            .flat_map(split_oversized_block)
            .collect::<Vec<_>>();
        let mut current = Vec::new();
        let mut current_tokens = 0;
        for block in blocks {
            let tokens = estimate_tokens(&block.text);
            if !current.is_empty() && current_tokens + tokens > CHUNK_TARGET_TOKENS {
                if let Some(chunk) = draft(&section, &current) {
                    chunks.push(chunk);
                }
                current.clear();
                current_tokens = 0;
            }
            current_tokens += tokens;
            current.push(block);
        }
        if let Some(chunk) = draft(&section, &current) {
            chunks.push(chunk);
        }
    }
    chunks
}

/// Target window, stride, and single-side bridge sizes for C4 parent-child and
/// cross-chunk bridge subchunk embeddings (measured by `estimate_tokens`).
pub const SUBCHUNK_WINDOW_TOKENS: usize = 160;
pub const SUBCHUNK_STEP_TOKENS: usize = 105;
pub const SUBCHUNK_BRIDGE_HALF_TOKENS: usize = 65;

/// Cap a single non-CJK whitespace-free run so pathological tokens (e.g. long
/// URLs) still allow sliding windows to advance cleanly.
const MAX_NON_CJK_ATOM_BYTES: usize = 64;

#[derive(Debug, Clone, Copy)]
pub struct ParentChunkInput<'a> {
    pub id: &'a str,
    pub section_index: i64,
    pub text: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubchunkDraft {
    pub parent_chunk_id: String,
    pub bridge_chunk_id: Option<String>,
    pub sub_index: i64,
    pub text: String,
}

#[derive(Debug, Clone, Copy)]
struct SubchunkAtom {
    start: usize,
    end: usize,
    cum_cjk_start: usize,
    cum_non_cjk_start: usize,
    cum_cjk_end: usize,
    cum_non_cjk_end: usize,
}

fn is_cjk_trailing_punct(ch: char) -> bool {
    matches!(
        ch,
        '，' | '。'
            | '！'
            | '？'
            | '；'
            | '：'
            | '、'
            | '·'
            | '…'
            | '—'
            | '」'
            | '』'
            | '）'
            | '】'
            | '》'
            | '〉'
            | '〕'
            | '｝'
            | '”'
            | '’'
    )
}

fn tokenize_for_subchunks(normalized: &str) -> Vec<SubchunkAtom> {
    let mut atoms: Vec<SubchunkAtom> = Vec::new();
    let mut cjk_so_far = 0usize;
    let mut non_cjk_so_far = 0usize;
    let mut open_non_cjk: Option<SubchunkAtom> = None;

    for (byte_idx, ch) in normalized.char_indices() {
        let ch_len = ch.len_utf8();
        let ch_end = byte_idx + ch_len;
        let ch_is_cjk = is_cjk(ch);
        let next_cjk = cjk_so_far + usize::from(ch_is_cjk);
        let next_non_cjk = non_cjk_so_far + if ch_is_cjk { 0 } else { ch_len };

        if ch.is_whitespace() {
            if let Some(atom) = open_non_cjk.take() {
                atoms.push(atom);
            }
        } else if ch_is_cjk {
            if let Some(atom) = open_non_cjk.take() {
                atoms.push(atom);
            }
            atoms.push(SubchunkAtom {
                start: byte_idx,
                end: ch_end,
                cum_cjk_start: cjk_so_far,
                cum_non_cjk_start: non_cjk_so_far,
                cum_cjk_end: next_cjk,
                cum_non_cjk_end: next_non_cjk,
            });
        } else if open_non_cjk.is_none()
            && is_cjk_trailing_punct(ch)
            && atoms
                .last()
                .is_some_and(|a| a.end == byte_idx && a.cum_cjk_end > a.cum_cjk_start)
        {
            if let Some(last) = atoms.last_mut() {
                last.end = ch_end;
                last.cum_cjk_end = next_cjk;
                last.cum_non_cjk_end = next_non_cjk;
            }
        } else if let Some(atom) = open_non_cjk.as_mut() {
            if ch_end - atom.start > MAX_NON_CJK_ATOM_BYTES {
                let finished = *atom;
                atoms.push(finished);
                *atom = SubchunkAtom {
                    start: byte_idx,
                    end: ch_end,
                    cum_cjk_start: cjk_so_far,
                    cum_non_cjk_start: non_cjk_so_far,
                    cum_cjk_end: next_cjk,
                    cum_non_cjk_end: next_non_cjk,
                };
            } else {
                atom.end = ch_end;
                atom.cum_cjk_end = next_cjk;
                atom.cum_non_cjk_end = next_non_cjk;
            }
        } else {
            open_non_cjk = Some(SubchunkAtom {
                start: byte_idx,
                end: ch_end,
                cum_cjk_start: cjk_so_far,
                cum_non_cjk_start: non_cjk_so_far,
                cum_cjk_end: next_cjk,
                cum_non_cjk_end: next_non_cjk,
            });
        }

        cjk_so_far = next_cjk;
        non_cjk_so_far = next_non_cjk;
    }

    if let Some(atom) = open_non_cjk.take() {
        atoms.push(atom);
    }
    atoms
}

fn slice_tokens(atoms: &[SubchunkAtom], start: usize, end: usize) -> usize {
    let cjk = atoms[end].cum_cjk_end - atoms[start].cum_cjk_start;
    let non_cjk = atoms[end].cum_non_cjk_end - atoms[start].cum_non_cjk_start;
    cjk + non_cjk.div_ceil(4)
}

/// Build C4 intra-chunk sliding-window subchunks and same-section cross-chunk
/// bridge subchunks from an ordered list of parent chunks.
///
/// Short parent chunks (`<= SUBCHUNK_WINDOW_TOKENS`) omit redundant intra-chunk
/// subchunks because the parent vector already represents them at the same
/// granularity, while still participating in cross-chunk bridges with adjacent
/// same-section parents.
pub fn build_subchunks(parents: &[ParentChunkInput<'_>]) -> Vec<SubchunkDraft> {
    build_subchunks_with_params(
        parents,
        SUBCHUNK_WINDOW_TOKENS,
        SUBCHUNK_STEP_TOKENS,
        SUBCHUNK_BRIDGE_HALF_TOKENS,
    )
}

fn build_subchunks_with_params(
    parents: &[ParentChunkInput<'_>],
    window_tokens: usize,
    step_tokens: usize,
    bridge_half_tokens: usize,
) -> Vec<SubchunkDraft> {
    let mut subchunks = Vec::new();
    let prepared: Vec<(String, Vec<SubchunkAtom>)> = parents
        .iter()
        .map(|parent| {
            let normalized = normalize_whitespace(parent.text);
            let atoms = tokenize_for_subchunks(&normalized);
            (normalized, atoms)
        })
        .collect();
    let mut next_index_by_parent = vec![0_i64; parents.len()];

    for (idx, parent) in parents.iter().enumerate() {
        let (normalized, atoms) = &prepared[idx];
        let n = atoms.len();
        if n == 0 {
            continue;
        }
        // Short parent chunks stay covered by their own parent vector.
        if slice_tokens(atoms, 0, n - 1) <= window_tokens {
            continue;
        }
        let mut start = 0usize;
        let mut prev_start: Option<usize> = None;
        loop {
            let actual_start = if slice_tokens(atoms, start, n - 1) <= window_tokens {
                let mut back = start;
                while back > 0 && slice_tokens(atoms, back - 1, n - 1) <= window_tokens {
                    back -= 1;
                }
                back
            } else {
                start
            };
            if prev_start.is_some_and(|prev| actual_start <= prev) {
                break;
            }
            let mut end = actual_start;
            while end + 1 < n && slice_tokens(atoms, actual_start, end + 1) <= window_tokens {
                end += 1;
            }
            let sub_index = next_index_by_parent[idx];
            next_index_by_parent[idx] += 1;
            subchunks.push(SubchunkDraft {
                parent_chunk_id: parent.id.to_string(),
                bridge_chunk_id: None,
                sub_index,
                text: normalized[atoms[actual_start].start..atoms[end].end].to_string(),
            });
            prev_start = Some(actual_start);
            if end + 1 >= n {
                break;
            }
            let mut next_start = actual_start + 1;
            while next_start < n && slice_tokens(atoms, actual_start, next_start - 1) < step_tokens
            {
                next_start += 1;
            }
            if next_start >= n {
                break;
            }
            start = next_start;
        }
    }

    for idx in 0..parents.len().saturating_sub(1) {
        if parents[idx].section_index != parents[idx + 1].section_index {
            continue;
        }
        let (left_norm, left_atoms) = &prepared[idx];
        let (right_norm, right_atoms) = &prepared[idx + 1];
        if left_atoms.is_empty() || right_atoms.is_empty() {
            continue;
        }
        let mut left_start = left_atoms.len() - 1;
        while left_start > 0
            && slice_tokens(left_atoms, left_start - 1, left_atoms.len() - 1) <= bridge_half_tokens
        {
            left_start -= 1;
        }
        let left_text =
            &left_norm[left_atoms[left_start].start..left_atoms[left_atoms.len() - 1].end];

        let mut right_end = 0usize;
        while right_end + 1 < right_atoms.len()
            && slice_tokens(right_atoms, 0, right_end + 1) <= bridge_half_tokens
        {
            right_end += 1;
        }
        let right_text = &right_norm[right_atoms[0].start..right_atoms[right_end].end];

        let sub_index = next_index_by_parent[idx];
        next_index_by_parent[idx] += 1;
        subchunks.push(SubchunkDraft {
            parent_chunk_id: parents[idx].id.to_string(),
            bridge_chunk_id: Some(parents[idx + 1].id.to_string()),
            sub_index,
            text: format!("{left_text} {right_text}"),
        });
    }

    subchunks
}

#[cfg(test)]
mod tests {
    use super::*;

    fn section(index: i64, blocks: Vec<&str>) -> SectionText {
        SectionText {
            section_index: index,
            section_href: None,
            section_title: None,
            blocks: blocks
                .into_iter()
                .map(|text| BlockText {
                    text: text.to_string(),
                    char_start: None,
                    char_end: None,
                })
                .collect(),
        }
    }

    #[test]
    fn estimates_cjk_conservatively() {
        assert_eq!(estimate_tokens("你好abcd"), 3);
    }

    #[test]
    fn does_not_cross_sections_and_uses_verbatim_snippets() {
        let chunks = chunk_sections(vec![section(0, vec!["One."]), section(1, vec!["Two."])]);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].section_index, 0);
        assert_eq!(chunks[1].section_index, 1);
        assert!(chunks[0].text.starts_with(&chunks[0].snippet));
    }

    #[test]
    fn oversized_text_without_any_terminator_is_split_at_the_hard_max() {
        // A PDF text layer, or a long run of dialogue with no punctuation at
        // all, gives `sentence_split` nothing to cut at: the whole block comes
        // back as one "sentence", so the packer used to store it whole — a
        // single chunk of thousands of tokens against a hard cap of 500.
        let value = "word ".repeat(4_000);
        let chunks = chunk_sections(vec![section(0, vec![&value])]);
        assert!(
            chunks.len() > 1,
            "the block must be split, not stored whole"
        );
        let largest = chunks
            .iter()
            .map(|chunk| chunk.token_estimate)
            .max()
            .unwrap_or(0);
        assert!(
            largest <= CHUNK_MAX_TOKENS,
            "a {largest}-token chunk exceeds the hard cap of {CHUNK_MAX_TOKENS}"
        );
    }

    #[test]
    fn splits_oversized_blocks_at_sentence_boundaries() {
        let value = (0..300).map(|_| "Sentence.").collect::<Vec<_>>().join(" ");
        let chunks = chunk_sections(vec![section(0, vec![&value])]);
        assert!(chunks.len() > 1);
        assert!(chunks
            .iter()
            .all(|chunk| chunk.token_estimate <= CHUNK_MAX_TOKENS));
    }

    // ---------------------------------------------------------------------
    // `sentence_split` — direct unit tests.
    //
    // The rule has two halves. `。！？` cut on their own, then swallow any
    // closing bracket or second terminator behind them. `. ! ? ．` cut only
    // when whitespace or the end of the text follows, and `.` additionally
    // has to survive a lookbehind that recognises abbreviations, dotted
    // initialisms and ellipses.
    //
    // Everywhere the rule is unsure it declines to cut. Under-splitting costs
    // a longer example sentence; over-splitting costs a fragment.
    //
    // These sentences are product-visible: they become the example sentences
    // quoted back to the reader in the learning card. A wrong cut shows the
    // reader half a sentence.
    // ---------------------------------------------------------------------

    // --- Abbreviations ---------------------------------------------------

    #[test]
    fn does_not_split_after_a_title_abbreviation() {
        assert_eq!(
            sentence_split("Mr. Holmes lit his pipe."),
            ["Mr. Holmes lit his pipe."]
        );
        assert_eq!(
            sentence_split("Mrs. Hudson knocked twice."),
            ["Mrs. Hudson knocked twice."]
        );
        assert_eq!(
            sentence_split("Dr. Watson arrived late."),
            ["Dr. Watson arrived late."]
        );
        assert_eq!(
            sentence_split("They met on St. James Street."),
            ["They met on St. James Street."]
        );
        assert_eq!(
            sentence_split("Prof. Nakamura wrote the preface."),
            ["Prof. Nakamura wrote the preface."]
        );
    }

    #[test]
    fn does_not_split_after_a_latin_abbreviation() {
        assert_eq!(
            sentence_split("Bring warm clothes, e.g. a coat, before you go."),
            ["Bring warm clothes, e.g. a coat, before you go."]
        );
        assert_eq!(
            sentence_split("The result, i.e. the sum, was wrong."),
            ["The result, i.e. the sum, was wrong."]
        );
        assert_eq!(
            sentence_split("Apples, pears, etc. were on the table."),
            ["Apples, pears, etc. were on the table."]
        );
        assert_eq!(
            sentence_split("It was Ada vs. the machine."),
            ["It was Ada vs. the machine."]
        );
    }

    #[test]
    fn does_not_split_inside_a_dotted_initialism() {
        assert_eq!(
            sentence_split("The U.S. economy slowed sharply."),
            ["The U.S. economy slowed sharply."]
        );
        assert_eq!(
            sentence_split("She earned a Ph.D. in botany."),
            ["She earned a Ph.D. in botany."]
        );
    }

    // --- Decimals and numbers --------------------------------------------

    #[test]
    fn keeps_decimals_and_version_strings_intact() {
        // These pass: the period is followed by a digit, never whitespace.
        assert_eq!(
            sentence_split("Pi is roughly 3.14 in most textbooks."),
            ["Pi is roughly 3.14 in most textbooks."]
        );
        assert_eq!(
            sentence_split("The book cost $1.50 at the fair."),
            ["The book cost $1.50 at the fair."]
        );
        assert_eq!(
            sentence_split("Lantern v2.13.1 fixed the reader."),
            ["Lantern v2.13.1 fixed the reader."]
        );
    }

    #[test]
    fn does_not_split_after_a_numeric_abbreviation() {
        assert_eq!(
            sentence_split("Turn to No. 5 on the list."),
            ["Turn to No. 5 on the list."]
        );
    }

    // --- Ellipses ---------------------------------------------------------

    #[test]
    fn does_not_split_at_a_mid_sentence_ellipsis() {
        assert_eq!(
            sentence_split("He paused... then left."),
            ["He paused... then left."]
        );
    }

    // --- Quotes and brackets ---------------------------------------------

    #[test]
    fn keeps_a_terminator_inside_quotation_marks_with_its_sentence() {
        assert_eq!(
            sentence_split("\"Stop!\" she said."),
            ["\"Stop!\" she said."]
        );
    }

    #[test]
    fn merges_a_parenthetical_terminator_with_the_following_sentence() {
        // Defensible, and asserted as-is: a terminator before `)` is not
        // followed by whitespace, so no cut happens there and the closing
        // bracket keeps its sentence whole. The cost is under-splitting — the
        // next sentence is glued on — which yields a longer example sentence,
        // never a truncated one. Under-splitting is the safe failure direction
        // for a quoted example, so this trade-off is left alone.
        assert_eq!(
            sentence_split("He left early (the door was open.) Nobody noticed."),
            ["He left early (the door was open.) Nobody noticed."]
        );
    }

    // --- CJK punctuation --------------------------------------------------

    #[test]
    fn splits_chinese_sentences_at_full_width_terminators() {
        assert_eq!(
            sentence_split("他说完就走了。屋里安静下来。"),
            ["他说完就走了。", "屋里安静下来。"]
        );
        assert_eq!(
            sentence_split("真的吗？我不信！他笑了。"),
            ["真的吗？", "我不信！", "他笑了。"]
        );
    }

    #[test]
    fn keeps_a_closing_bracket_with_the_sentence_it_closes() {
        // Chinese dialogue closes after the period, not before it. Cutting at
        // the terminator alone would hand the reader an example sentence that
        // opens with a stray `」`.
        assert_eq!(
            sentence_split("他说：「好的。」然后就走了。"),
            ["他说：「好的。」", "然后就走了。"]
        );
        assert_eq!(
            sentence_split("真的吗？！我不信。"),
            ["真的吗？！", "我不信。"]
        );
    }

    #[test]
    fn splits_a_mixed_chinese_and_english_paragraph_at_every_terminator() {
        assert_eq!(
            sentence_split("他读到 Chapter 3。The room was quiet. 然后合上了书。"),
            [
                "他读到 Chapter 3。",
                "The room was quiet.",
                " 然后合上了书。"
            ]
        );
    }

    #[test]
    fn keeps_oversized_chinese_blocks_within_the_token_budget() {
        // The functional consequence of the rule above: Chinese prose puts no
        // space after `。`, so `sentence_split` finds no boundary at all and
        // `split_oversized_block` cannot break the block up.
        let value = (0..300).map(|_| "他说完就走了。").collect::<String>();
        let chunks = chunk_sections(vec![section(0, vec![&value])]);
        assert!(chunks
            .iter()
            .all(|chunk| chunk.token_estimate <= CHUNK_MAX_TOKENS));
    }

    // --- Boundary shapes --------------------------------------------------

    #[test]
    fn returns_the_input_unchanged_when_there_is_no_terminator() {
        assert_eq!(sentence_split("No terminator here"), ["No terminator here"]);
    }

    #[test]
    fn returns_a_single_empty_sentence_for_blank_input() {
        // Defensible, and asserted as-is: the `chunks.is_empty()` fallback
        // returns the original text rather than an empty vector, so blank input
        // round-trips instead of vanishing. Callers (`split_oversized_block`)
        // only reach this with non-empty prose, and `draft` filters empty text
        // out downstream, so the quirk is unreachable in production.
        assert_eq!(sentence_split(""), [""]);
        assert_eq!(sentence_split("   "), ["   "]);
    }

    #[test]
    fn drops_trailing_whitespace_after_the_final_terminator() {
        assert_eq!(sentence_split("Hello.   "), ["Hello."]);
    }

    #[test]
    fn treats_consecutive_terminators_as_one_boundary() {
        assert_eq!(
            sentence_split("Really?! I had no idea."),
            ["Really?!", " I had no idea."]
        );
    }

    #[test]
    fn does_not_split_at_a_newline_without_a_terminator() {
        assert_eq!(
            sentence_split("He turned the page\nand kept reading."),
            ["He turned the page\nand kept reading."]
        );
    }

    #[test]
    fn splits_at_a_terminator_followed_by_a_newline() {
        assert_eq!(
            sentence_split("The end.\nA new line begins."),
            ["The end.", "\nA new line begins."]
        );
    }

    #[test]
    fn carries_the_separating_whitespace_into_the_following_sentence() {
        // Defensible, and asserted as-is: the cut lands immediately after the
        // terminator, so every sentence but the first keeps its leading space.
        // Callers normalise (`normalize_whitespace`) or re-join with a space,
        // so the leading space is invisible in product output.
        assert_eq!(
            sentence_split("One. Two. Three."),
            ["One.", " Two.", " Three."]
        );
    }

    #[test]
    fn build_subchunks_slices_long_english_with_overlap_and_same_section_bridges() {
        let ch0_a = (0..220)
            .map(|i| format!("word{i:03}"))
            .collect::<Vec<_>>()
            .join(" ");
        let ch0_b = (0..220)
            .map(|i| format!("next{i:03}"))
            .collect::<Vec<_>>()
            .join(" ");
        let ch1_a = (0..220)
            .map(|i| format!("chap{i:03}"))
            .collect::<Vec<_>>()
            .join(" ");
        let parents = [
            ParentChunkInput {
                id: "c0",
                section_index: 0,
                text: &ch0_a,
            },
            ParentChunkInput {
                id: "c1",
                section_index: 0,
                text: &ch0_b,
            },
            ParentChunkInput {
                id: "c2",
                section_index: 1,
                text: &ch1_a,
            },
        ];

        let subs = build_subchunks(&parents);
        let c0_intra: Vec<&SubchunkDraft> = subs
            .iter()
            .filter(|s| s.parent_chunk_id == "c0" && s.bridge_chunk_id.is_none())
            .collect();
        assert!(
            c0_intra.len() >= 2,
            "long English parent must produce multiple sliding windows, got {}",
            c0_intra.len()
        );
        for sub in &c0_intra {
            assert!(
                estimate_tokens(&sub.text) <= SUBCHUNK_WINDOW_TOKENS,
                "subchunk exceeded window budget: {}",
                estimate_tokens(&sub.text)
            );
            // Whole words only — never sliced mid-word.
            for word in sub.text.split_whitespace() {
                assert!(
                    word.starts_with("word") && word.len() == 7,
                    "broken word: {word:?}"
                );
            }
        }
        assert!(c0_intra.first().unwrap().text.starts_with("word000"));
        assert!(c0_intra.last().unwrap().text.ends_with("word219"));
        // Adjacent windows overlap.
        let first_words: std::collections::HashSet<&str> =
            c0_intra[0].text.split_whitespace().collect();
        assert!(
            c0_intra[1]
                .text
                .split_whitespace()
                .any(|w| first_words.contains(w)),
            "consecutive sliding windows must overlap"
        );

        let bridges: Vec<&SubchunkDraft> = subs
            .iter()
            .filter(|s| s.bridge_chunk_id.is_some())
            .collect();
        assert_eq!(
            bridges.len(),
            1,
            "only same-section adjacent chunks get a bridge"
        );
        assert_eq!(bridges[0].parent_chunk_id, "c0");
        assert_eq!(bridges[0].bridge_chunk_id.as_deref(), Some("c1"));
        assert!(bridges[0].text.contains("word219"));
        assert!(bridges[0].text.contains("next000"));
        assert!(
            estimate_tokens(&bridges[0].text) <= SUBCHUNK_BRIDGE_HALF_TOKENS * 2 + 2,
            "bridge exceeded budget: {}",
            estimate_tokens(&bridges[0].text)
        );
    }

    #[test]
    fn build_subchunks_slices_spaceless_cjk_without_inserting_spaces() {
        let cjk_a: String = (0..45).map(|_| "林黛玉进了贾府，见了贾母众人。").collect();
        let cjk_b: String = (0..45).map(|_| "贾宝玉摔玉发痴，众人连忙劝慰。").collect();
        assert!(!cjk_a.contains(' ') && !cjk_b.contains(' '));

        let parents = [
            ParentChunkInput {
                id: "zh0",
                section_index: 0,
                text: &cjk_a,
            },
            ParentChunkInput {
                id: "zh1",
                section_index: 0,
                text: &cjk_b,
            },
        ];
        let subs = build_subchunks(&parents);
        let intra: Vec<&SubchunkDraft> = subs
            .iter()
            .filter(|s| s.parent_chunk_id == "zh0" && s.bridge_chunk_id.is_none())
            .collect();
        assert!(
            intra.len() >= 4,
            "~675-char spaceless CJK parent must yield multiple subchunks, got {}",
            intra.len()
        );
        for sub in &intra {
            assert!(
                estimate_tokens(&sub.text) <= SUBCHUNK_WINDOW_TOKENS,
                "CJK subchunk exceeded window: {}",
                estimate_tokens(&sub.text)
            );
            assert!(
                !sub.text.contains(' '),
                "spaceless CJK intra-chunk subchunk must not insert spaces"
            );
            let first_char = sub.text.chars().next().unwrap();
            assert!(
                !is_cjk_trailing_punct(first_char),
                "CJK subchunk must not open with orphaned punctuation: {first_char:?}"
            );
        }
        assert!(intra.first().unwrap().text.starts_with("林黛玉"));
        assert!(intra.last().unwrap().text.ends_with("众人。"));

        let bridges: Vec<&SubchunkDraft> = subs
            .iter()
            .filter(|s| s.bridge_chunk_id.is_some())
            .collect();
        assert_eq!(bridges.len(), 1);
        assert!(bridges[0].text.contains("众人。"));
        assert!(bridges[0].text.contains("贾宝玉"));
        assert!(estimate_tokens(&bridges[0].text) <= SUBCHUNK_BRIDGE_HALF_TOKENS * 2 + 2);
    }

    #[test]
    fn build_subchunks_skips_redundant_intra_windows_for_short_parents_but_keeps_bridges() {
        let parents = [
            ParentChunkInput {
                id: "short-0",
                section_index: 0,
                text: "A brief opening paragraph in chapter one.",
            },
            ParentChunkInput {
                id: "short-1",
                section_index: 0,
                text: "A second brief paragraph still inside chapter one.",
            },
            ParentChunkInput {
                id: "short-2",
                section_index: 1,
                text: "Chapter two opens with another short paragraph.",
            },
        ];

        let subs = build_subchunks(&parents);
        let intra_count = subs.iter().filter(|s| s.bridge_chunk_id.is_none()).count();
        assert_eq!(
            intra_count, 0,
            "parents <= SUBCHUNK_WINDOW_TOKENS must not emit duplicate intra-chunk subchunks"
        );
        assert_eq!(subs.len(), 1, "only the same-section pair gets a bridge");
        assert_eq!(subs[0].parent_chunk_id, "short-0");
        assert_eq!(subs[0].bridge_chunk_id.as_deref(), Some("short-1"));
        assert_eq!(
            subs[0].text,
            "A brief opening paragraph in chapter one. A second brief paragraph still inside chapter one."
        );
    }
}
