//! Work out what language a book is in, from the book itself.
//!
//! `dc:language` is spec-required and read at import (see `epub.rs`), but a
//! great many real files leave it out — and those are exactly the files this
//! whole area exists for. The fallback is to look at the prose.
//!
//! Deliberately not an AI call. The model earns its keep on titles and
//! authors, where it is genuinely *guessing* at something a filename mangled;
//! language is not a guess. A few hundred words of prose settle it, offline
//! and free, and asking a reader to check the answer would be asking them to
//! confirm that a Chinese book is in Chinese.
//!
//! It runs while the grounding index is being built, on text that has already
//! been extracted for chunking, so it costs one pass over a sample and no I/O
//! of its own.

/// How much prose to look at. `whatlang` is reliable well before this;
/// the rest of a novel adds runtime without adding confidence.
const SAMPLE_CHARS: usize = 2_000;

/// Below this, `whatlang` is guessing from too little evidence. Storing
/// nothing beats storing a coin flip — a NULL invites a later, better answer,
/// whereas a wrong tag looks settled and nobody revisits it.
const MIN_CONFIDENCE: f64 = 0.5;

/// Detect a BCP 47 primary subtag, or `None` when the text is too short, too
/// ambiguous, or in a language this build does not map.
///
/// The tag is bare (`"en"`, not `"en-GB"`): prose reveals the language, not
/// the region, and inventing a region would be inventing information.
/// `dc:language` values keep whatever region they were written with — that
/// one came from the publisher and is a fact about the file.
pub fn detect(text: &str) -> Option<String> {
    let sample: String = text
        .chars()
        .filter(|value| !value.is_control())
        .take(SAMPLE_CHARS)
        .collect();
    if sample.trim().chars().count() < 32 {
        return None;
    }
    let info = whatlang::detect(&sample)?;
    if info.confidence() < MIN_CONFIDENCE {
        return None;
    }
    two_letter_code(info.lang()).map(str::to_string)
}

/// Minimum Latin letter count before invoking `whatlang` to distinguish
/// same-script Latin languages (e.g. French query on an English book). Short
/// queries like `"Darcy?"` or `"Netherfield"` stay on the zero-cost path and
/// never trigger a false cross-lingual rewrite.
const MIN_LATIN_WHATLANG_CHARS: usize = 24;
const MIN_LATIN_WHATLANG_WORDS: usize = 4;
const MIN_SAME_SCRIPT_CONFIDENCE: f64 = 0.85;

/// Normalize a BCP 47 / ISO 639 language tag (e.g. `"en-GB"`, `"zh_Hans"`,
/// `"cmn"`) to a lowercase primary code matching [`detect`]'s vocabulary.
#[cfg_attr(not(test), allow(dead_code))]
pub fn normalize_code(raw: &str) -> Option<String> {
    let primary = raw
        .trim()
        .split(['-', '_'])
        .next()?
        .trim()
        .to_ascii_lowercase();
    if primary.is_empty() || !primary.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    let mapped = match primary.as_str() {
        "cmn" | "yue" | "zho" | "chi" => "zh",
        "eng" => "en",
        "jpn" => "ja",
        "kor" => "ko",
        "spa" => "es",
        "fra" | "fre" => "fr",
        "deu" | "ger" => "de",
        "rus" => "ru",
        "por" => "pt",
        "ita" => "it",
        "nld" | "dut" => "nl",
        "pol" => "pl",
        "tur" => "tr",
        "ara" => "ar",
        "heb" => "he",
        "hin" => "hi",
        "ben" => "bn",
        "vie" => "vi",
        "tha" => "th",
        "ind" => "id",
        "swe" => "sv",
        "dan" => "da",
        "fin" => "fi",
        "nob" | "nor" => "nb",
        "ces" | "cze" => "cs",
        "ell" | "gre" => "el",
        "ukr" => "uk",
        "hun" => "hu",
        "ron" | "rum" => "ro",
        other => other,
    };
    Some(mapped.to_string())
}

/// Human-readable English name for a normalized language code, used in
/// book-blind query rewrite prompts.
#[cfg_attr(not(test), allow(dead_code))]
pub fn display_name(code: &str) -> Option<&'static str> {
    let normalized = normalize_code(code)?;
    Some(match normalized.as_str() {
        "zh" => "Chinese",
        "en" => "English",
        "ja" => "Japanese",
        "ko" => "Korean",
        "es" => "Spanish",
        "fr" => "French",
        "de" => "German",
        "ru" => "Russian",
        "pt" => "Portuguese",
        "it" => "Italian",
        "nl" => "Dutch",
        "pl" => "Polish",
        "tr" => "Turkish",
        "ar" => "Arabic",
        "he" => "Hebrew",
        "hi" => "Hindi",
        "bn" => "Bengali",
        "vi" => "Vietnamese",
        "th" => "Thai",
        "id" => "Indonesian",
        "sv" => "Swedish",
        "da" => "Danish",
        "fi" => "Finnish",
        "nb" => "Norwegian",
        "cs" => "Czech",
        "el" => "Greek",
        "uk" => "Ukrainian",
        "hu" => "Hungarian",
        "ro" => "Romanian",
        _ => return None,
    })
}

#[derive(Default)]
struct ScriptCounts {
    han: usize,
    kana: usize,
    hangul: usize,
    latin: usize,
    cyrillic: usize,
    arabic: usize,
    hebrew: usize,
    greek: usize,
    thai: usize,
    devanagari: usize,
    bengali: usize,
}

impl ScriptCounts {
    fn from_text(text: &str) -> Self {
        let mut counts = Self::default();
        for ch in text.chars() {
            match ch as u32 {
                0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF => counts.han += 1,
                0x3040..=0x30FF => counts.kana += 1,
                0xAC00..=0xD7AF | 0x1100..=0x11FF | 0x3130..=0x318F => counts.hangul += 1,
                0x0400..=0x04FF => counts.cyrillic += 1,
                0x0600..=0x06FF => counts.arabic += 1,
                0x0590..=0x05FF => counts.hebrew += 1,
                0x0370..=0x03FF => counts.greek += 1,
                0x0E00..=0x0E7F => counts.thai += 1,
                0x0900..=0x097F => counts.devanagari += 1,
                0x0980..=0x09FF => counts.bengali += 1,
                _ if ch.is_ascii_alphabetic()
                    || matches!(ch as u32, 0x00C0..=0x024F | 0x1E00..=0x1EFF) =>
                {
                    counts.latin += 1;
                }
                _ => {}
            }
        }
        counts
    }

    fn total(&self) -> usize {
        self.han
            + self.kana
            + self.hangul
            + self.latin
            + self.cyrillic
            + self.arabic
            + self.hebrew
            + self.greek
            + self.thai
            + self.devanagari
            + self.bengali
    }

    fn non_latin(&self) -> usize {
        self.total() - self.latin
    }

    fn has_cjk_or_hangul(&self) -> bool {
        self.han >= 2 || self.kana > 0 || self.hangul > 0
    }
}

fn is_latin_language(code: &str) -> bool {
    matches!(
        code,
        "en" | "es"
            | "fr"
            | "de"
            | "pt"
            | "it"
            | "nl"
            | "pl"
            | "tr"
            | "sv"
            | "da"
            | "fi"
            | "nb"
            | "cs"
            | "hu"
            | "ro"
            | "id"
            | "vi"
    )
}

fn high_confidence_differs(text: &str, book_code: &str) -> bool {
    let Some(info) = whatlang::detect(text) else {
        return false;
    };
    if !info.is_reliable() || info.confidence() < MIN_SAME_SCRIPT_CONFIDENCE {
        return false;
    }
    two_letter_code(info.lang()).is_some_and(|detected| detected != book_code)
}

/// Zero-cost check for whether a reader's question is in a different language
/// than the book (`books.language`).
///
/// Uses an allocation-free script scan first so CJK/Latin/Kana/Hangul/Cyrillic
/// pairs resolve in nanoseconds (including mixed-script questions like
/// `"Mr. Darcy 为什么拒绝 Elizabeth？"` against an English book). Only long
/// same-script Latin/Cyrillic/Han-only queries fall back to `whatlang` with a
/// strict reliability threshold so same-language questions incur zero rewrite
/// latency.
#[cfg_attr(not(test), allow(dead_code))]
pub fn is_cross_lingual_query(query: &str, book_lang: Option<&str>) -> bool {
    let Some(book_code) = book_lang.and_then(normalize_code) else {
        return false;
    };
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return false;
    }
    let counts = ScriptCounts::from_text(trimmed);
    if counts.total() == 0 {
        return false;
    }

    if is_latin_language(&book_code) {
        if counts.kana > 0
            || counts.hangul > 0
            || counts.han >= 2
            || (counts.han >= 1 && counts.latin == 0)
            || counts.cyrillic >= 2
            || counts.arabic >= 2
            || counts.hebrew >= 2
            || counts.greek >= 2
            || counts.thai >= 2
            || counts.devanagari >= 2
            || counts.bengali >= 2
        {
            return true;
        }
        if counts.non_latin() == 0
            && counts.latin >= MIN_LATIN_WHATLANG_CHARS
            && trimmed.split_whitespace().count() >= MIN_LATIN_WHATLANG_WORDS
        {
            return high_confidence_differs(trimmed, &book_code);
        }
        return false;
    }

    match book_code.as_str() {
        "zh" => {
            if counts.kana >= 2 || counts.hangul >= 2 {
                return true;
            }
            if counts.han > 0 {
                return false;
            }
            counts.total() >= 2
        }
        "ja" => {
            if counts.kana > 0 {
                return false;
            }
            if counts.hangul >= 2 {
                return true;
            }
            if counts.han == 0 {
                return counts.total() >= 2;
            }
            // Pure-Han queries on a Japanese book could be Japanese kanji
            // terms (`夏目漱石`) or Chinese prose; require length + high
            // confidence before treating as cross-lingual.
            counts.han >= 6 && high_confidence_differs(trimmed, "ja")
        }
        "ko" => {
            if counts.hangul > 0 {
                return false;
            }
            counts.kana > 0 || counts.han >= 2 || counts.total() >= 2
        }
        "ru" | "uk" => {
            if counts.has_cjk_or_hangul() {
                return true;
            }
            if counts.cyrillic == 0 {
                return counts.total() >= 2 || counts.han >= 1;
            }
            if counts.cyrillic >= MIN_LATIN_WHATLANG_CHARS
                && counts.total() == counts.cyrillic
                && trimmed.split_whitespace().count() >= MIN_LATIN_WHATLANG_WORDS
            {
                return high_confidence_differs(trimmed, &book_code);
            }
            false
        }
        "ar" => {
            if counts.has_cjk_or_hangul() {
                return true;
            }
            counts.arabic == 0 && (counts.total() >= 2 || counts.han >= 1)
        }
        "he" => {
            if counts.has_cjk_or_hangul() {
                return true;
            }
            counts.hebrew == 0 && (counts.total() >= 2 || counts.han >= 1)
        }
        "el" => {
            if counts.has_cjk_or_hangul() {
                return true;
            }
            counts.greek == 0 && (counts.total() >= 2 || counts.han >= 1)
        }
        "th" => {
            if counts.has_cjk_or_hangul() {
                return true;
            }
            counts.thai == 0 && (counts.total() >= 2 || counts.han >= 1)
        }
        "hi" => {
            if counts.has_cjk_or_hangul() {
                return true;
            }
            counts.devanagari == 0 && (counts.total() >= 2 || counts.han >= 1)
        }
        "bn" => {
            if counts.has_cjk_or_hangul() {
                return true;
            }
            counts.bengali == 0 && (counts.total() >= 2 || counts.han >= 1)
        }
        _ => false,
    }
}

/// `whatlang` speaks ISO 639-3; `dc:language` and every consumer downstream
/// speak BCP 47, whose primary subtag is ISO 639-1 where one exists. Mapped
/// explicitly rather than by table lookup so an unmapped language yields
/// `None` — a book in a language this build cannot name is better left
/// unlabelled than labelled with a code nothing else understands.
fn two_letter_code(lang: whatlang::Lang) -> Option<&'static str> {
    use whatlang::Lang;
    Some(match lang {
        Lang::Cmn => "zh",
        Lang::Eng => "en",
        Lang::Jpn => "ja",
        Lang::Kor => "ko",
        Lang::Spa => "es",
        Lang::Fra => "fr",
        Lang::Deu => "de",
        Lang::Rus => "ru",
        Lang::Por => "pt",
        Lang::Ita => "it",
        Lang::Nld => "nl",
        Lang::Pol => "pl",
        Lang::Tur => "tr",
        Lang::Ara => "ar",
        Lang::Heb => "he",
        Lang::Hin => "hi",
        Lang::Ben => "bn",
        Lang::Vie => "vi",
        Lang::Tha => "th",
        Lang::Ind => "id",
        Lang::Swe => "sv",
        Lang::Dan => "da",
        Lang::Fin => "fi",
        Lang::Nob => "nb",
        Lang::Ces => "cs",
        Lang::Ell => "el",
        Lang::Ukr => "uk",
        Lang::Hun => "hu",
        Lang::Ron => "ro",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_english_prose() {
        let text = "It is a truth universally acknowledged, that a single man in \
             possession of a good fortune, must be in want of a wife. However little \
             known the feelings or views of such a man may be on his first entering a \
             neighbourhood, this truth is so well fixed in the minds of the surrounding \
             families, that he is considered as the rightful property of some one or \
             other of their daughters.";
        assert_eq!(detect(text).as_deref(), Some("en"));
    }

    #[test]
    fn detects_chinese_prose() {
        let text = "凡是有钱的单身汉，总想娶位太太，这已经成了一条举世公认的真理。\
             这样的单身汉，每逢新搬到一个地方，四邻八舍虽然完全不了解他的性情如何，\
             见解如何，可是，既然这样的一条真理早已在人们心目中根深蒂固，\
             因此人们总是把他看作自己某一个女儿理所应得的一笔财产。";
        assert_eq!(detect(text).as_deref(), Some("zh"));
    }

    #[test]
    fn refuses_to_guess_from_a_scrap() {
        assert_eq!(detect(""), None);
        assert_eq!(detect("Chapter 1"), None);
    }

    #[test]
    fn normalizes_bcp47_and_iso639_tags() {
        assert_eq!(normalize_code("en-GB").as_deref(), Some("en"));
        assert_eq!(normalize_code("ZH_Hans").as_deref(), Some("zh"));
        assert_eq!(normalize_code("cmn").as_deref(), Some("zh"));
        assert_eq!(normalize_code("jpn").as_deref(), Some("ja"));
        assert_eq!(normalize_code("  ").as_deref(), None);
        assert_eq!(normalize_code("123").as_deref(), None);
        assert_eq!(display_name("en-US"), Some("English"));
        assert_eq!(display_name("zh-CN"), Some("Chinese"));
        assert_eq!(display_name("ja"), Some("Japanese"));
    }

    #[test]
    fn detects_cross_lingual_pairs_across_scripts_and_mixed_names() {
        // Chinese querying English book (pure Chinese and mixed with English names)
        assert!(is_cross_lingual_query("达西是谁？", Some("en")));
        assert!(is_cross_lingual_query(
            "Mr. Darcy 为什么在第一章拒绝和 Elizabeth 跳舞？",
            Some("en-GB")
        ));
        assert!(is_cross_lingual_query("谁？", Some("en")));
        // Japanese / Korean querying English book
        assert!(is_cross_lingual_query(
            "主人公はなぜ去ったのですか？",
            Some("en")
        ));
        assert!(is_cross_lingual_query("주인공은 왜 떠났나요?", Some("en")));
        // English querying Chinese / Japanese / Korean book
        assert!(is_cross_lingual_query(
            "Why did the protagonist leave?",
            Some("zh-CN")
        ));
        assert!(is_cross_lingual_query(
            "Why did the protagonist leave?",
            Some("ja")
        ));
        assert!(is_cross_lingual_query(
            "Why did the protagonist leave?",
            Some("ko")
        ));
        // Japanese querying Chinese book
        assert!(is_cross_lingual_query(
            "主人公はなぜ去ったのですか？",
            Some("zh")
        ));
        // Long Latin-script cross-lingual query (French querying English book)
        assert!(is_cross_lingual_query(
            "Pourquoi le personnage principal refuse-t-il de parler à la famille dans ce chapitre ?",
            Some("en")
        ));
    }

    #[test]
    fn keeps_same_language_and_ambiguous_queries_false() {
        // Same-language English queries (short and long)
        assert!(!is_cross_lingual_query("Who is Darcy?", Some("en")));
        assert!(!is_cross_lingual_query(
            "After realizing how vanity and first impressions blinded her judgment of two men, how does the heroine describe her sudden self-awakening?",
            Some("en")
        ));
        assert!(!is_cross_lingual_query("Pemberley", Some("en")));
        // Same-language Chinese queries (including English abbreviations/names)
        assert!(!is_cross_lingual_query("宝玉为什么摔玉？", Some("zh")));
        assert!(!is_cross_lingual_query(
            "这本书里的 AI 隐喻是什么意思？",
            Some("zh-Hans")
        ));
        // Same-language Japanese queries (with kana, or short kanji terms)
        assert!(!is_cross_lingual_query(
            "主人公はなぜ去ったのか？",
            Some("ja")
        ));
        assert!(!is_cross_lingual_query("夏目漱石", Some("ja")));
        // Missing book language, empty, or punctuation-only queries
        assert!(!is_cross_lingual_query("达西是谁？", None));
        assert!(!is_cross_lingual_query("达西是谁？", Some("")));
        assert!(!is_cross_lingual_query("   ", Some("en")));
        assert!(!is_cross_lingual_query("12345 ???", Some("en")));
    }
}
