#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SegmentMode {
    Index,
    Query,
}

/// `pub(crate)`, not private: `aliases.rs` reuses this exact range test for
/// two unrelated jobs (word-boundary rules on a Latin alias, and a query's
/// coarse script family) rather than re-deriving "is this character CJK" a
/// second time with the risk of the two definitions drifting apart.
pub(crate) fn is_cjk(character: char) -> bool {
    matches!(character as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF |
        0x3040..=0x309F | 0x30A0..=0x30FF | 0xAC00..=0xD7AF
    )
}

fn segment_cjk(run: &[char], mode: SegmentMode, output: &mut Vec<String>) {
    match mode {
        SegmentMode::Index => {
            output.extend(run.iter().map(|character| character.to_string()));
            output.extend(run.windows(2).map(|pair| pair.iter().collect()));
        }
        SegmentMode::Query => {
            if run.len() == 1 {
                output.push(run[0].to_string());
            } else {
                output.extend(run.windows(2).map(|pair| pair.iter().collect()));
            }
        }
    }
}

/// Adds CJK terms that sqlite's unicode61 tokenizer otherwise cannot form.
/// Non-CJK content remains intact for unicode61 to tokenize normally.
pub fn segment_for_fts(text: &str, mode: SegmentMode) -> String {
    let mut output = Vec::new();
    let mut cjk_run = Vec::new();
    let mut other = String::new();

    let flush = |cjk_run: &mut Vec<char>, other: &mut String, output: &mut Vec<String>| {
        if !other.is_empty() {
            output.push(std::mem::take(other));
        }
        if !cjk_run.is_empty() {
            segment_cjk(cjk_run, mode, output);
            cjk_run.clear();
        }
    };

    for character in text.chars() {
        if is_cjk(character) {
            if !other.is_empty() {
                output.push(std::mem::take(&mut other));
            }
            cjk_run.push(character);
        } else {
            if !cjk_run.is_empty() {
                segment_cjk(&cjk_run, mode, &mut output);
                cjk_run.clear();
            }
            other.push(character);
        }
    }
    flush(&mut cjk_run, &mut other, &mut output);
    output.join(" ")
}

/// Maximum character length for a section title to be treated as an informative
/// heading rather than an illustration caption or scraped sentence.
const MAX_INFORMATIVE_TITLE_CHARS: usize = 80;

fn alphanumeric_fold(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                current.push(lower);
            }
        } else if !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

fn is_roman_numeral(word: &str) -> bool {
    let bytes = word.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut i = 0;
    // Thousands: M{0,3}
    let mut count = 0;
    while i < bytes.len() && bytes[i] == b'm' && count < 3 {
        i += 1;
        count += 1;
    }
    // Hundreds: CM | CD | D?C{0,3}
    if bytes.get(i..i + 2) == Some(b"cm") || bytes.get(i..i + 2) == Some(b"cd") {
        i += 2;
    } else {
        if bytes.get(i) == Some(&b'd') {
            i += 1;
        }
        let mut c = 0;
        while i < bytes.len() && bytes[i] == b'c' && c < 3 {
            i += 1;
            c += 1;
        }
    }
    // Tens: XC | XL | L?X{0,3}
    if bytes.get(i..i + 2) == Some(b"xc") || bytes.get(i..i + 2) == Some(b"xl") {
        i += 2;
    } else {
        if bytes.get(i) == Some(&b'l') {
            i += 1;
        }
        let mut x = 0;
        while i < bytes.len() && bytes[i] == b'x' && x < 3 {
            i += 1;
            x += 1;
        }
    }
    // Ones: IX | IV | V?I{0,3}
    if bytes.get(i..i + 2) == Some(b"ix") || bytes.get(i..i + 2) == Some(b"iv") {
        i += 2;
    } else {
        if bytes.get(i) == Some(&b'v') {
            i += 1;
        }
        let mut ones = 0;
        while i < bytes.len() && bytes[i] == b'i' && ones < 3 {
            i += 1;
            ones += 1;
        }
    }
    i == bytes.len()
}

fn is_english_number_word(word: &str) -> bool {
    matches!(
        word,
        "one"
            | "two"
            | "three"
            | "four"
            | "five"
            | "six"
            | "seven"
            | "eight"
            | "nine"
            | "ten"
            | "eleven"
            | "twelve"
            | "thirteen"
            | "fourteen"
            | "fifteen"
            | "sixteen"
            | "seventeen"
            | "eighteen"
            | "nineteen"
            | "twenty"
            | "first"
            | "second"
            | "third"
            | "fourth"
            | "fifth"
            | "sixth"
            | "seventh"
            | "eighth"
            | "ninth"
            | "tenth"
            | "eleventh"
            | "twelfth"
    )
}

fn is_cjk_numeral_char(ch: char) -> bool {
    ch.is_ascii_digit()
        || matches!(
            ch,
            '０'
                ..='９'
                    | '〇'
                    | '零'
                    | '一'
                    | '二'
                    | '三'
                    | '四'
                    | '五'
                    | '六'
                    | '七'
                    | '八'
                    | '九'
                    | '十'
                    | '百'
                    | '千'
                    | '万'
                    | '萬'
                    | '两'
                    | '兩'
                    | '壹'
                    | '贰'
                    | '貳'
                    | '叁'
                    | '參'
                    | '肆'
                    | '伍'
                    | '陆'
                    | '陸'
                    | '柒'
                    | '捌'
                    | '玖'
                    | '拾'
                    | '佰'
                    | '仟'
        )
}

fn is_cjk_numeral_run(text: &str) -> bool {
    !text.is_empty() && text.chars().all(is_cjk_numeral_char)
}

fn is_generic_cjk_title(compact: &str) -> bool {
    if is_cjk_numeral_run(compact) {
        return true;
    }
    if matches!(
        compact,
        "目录"
            | "目錄"
            | "总目录"
            | "總目錄"
            | "前言"
            | "序"
            | "序言"
            | "自序"
            | "代序"
            | "译序"
            | "譯序"
            | "译者序"
            | "譯者序"
            | "导言"
            | "導言"
            | "导读"
            | "導讀"
            | "引言"
            | "引子"
            | "楔子"
            | "绪论"
            | "緒論"
            | "后记"
            | "後記"
            | "跋"
            | "尾声"
            | "尾聲"
            | "终章"
            | "終章"
            | "结语"
            | "結語"
            | "附录"
            | "附錄"
            | "注释"
            | "注釋"
            | "参考文献"
            | "參考文獻"
            | "致谢"
            | "致謝"
            | "鸣谢"
            | "鳴謝"
            | "版权"
            | "版權"
            | "版权页"
            | "版權頁"
            | "版权信息"
            | "版權信息"
            | "封面"
            | "封底"
            | "扉页"
            | "扉頁"
            | "内容简介"
            | "內容簡介"
            | "作者简介"
            | "作者簡介"
            | "出版说明"
            | "出版說明"
            | "全书完"
            | "全書完"
            | "完"
    ) {
        return true;
    }

    const CJK_UNITS: &[&str] = &[
        "部分", "章", "回", "节", "節", "卷", "部", "篇", "幕", "集", "册", "冊", "辑", "輯", "讲",
        "講", "课", "課", "话", "話", "封", "折",
    ];

    if let Some(rest) = compact.strip_prefix('第') {
        for unit in CJK_UNITS {
            if let Some(num) = rest.strip_suffix(unit) {
                if is_cjk_numeral_run(num) {
                    return true;
                }
            }
        }
    }

    for unit in ["卷", "部", "篇", "章", "回", "节", "節", "集", "册", "冊"] {
        if let Some(num) = compact.strip_prefix(unit) {
            if is_cjk_numeral_run(num) {
                return true;
            }
        }
    }

    false
}

fn is_generic_section_title(trimmed: &str, book_title: &str) -> bool {
    if trimmed.is_empty() || trimmed.chars().count() > MAX_INFORMATIVE_TITLE_CHARS {
        return true;
    }

    // Illustration captions scraped as headings in some Gutenberg EPUBs begin
    // with quotation marks (e.g. `“Engaged by the river.” CHAPTER XLV.`).
    if trimmed.starts_with([
        '"', '\'', '\u{201C}', '\u{201D}', '\u{2018}', '\u{2019}', '「', '『',
    ]) {
        return true;
    }

    let title_words = alphanumeric_fold(trimmed);
    if title_words.is_empty() {
        return true;
    }
    let book_words = alphanumeric_fold(book_title);
    if !book_words.is_empty() && title_words == book_words {
        return true;
    }

    let compact: String = trimmed.chars().filter(|ch| ch.is_alphanumeric()).collect();
    if compact.chars().any(is_cjk) && is_generic_cjk_title(&compact) {
        return true;
    }

    let joined = title_words.join(" ");
    if joined.contains("project gutenberg")
        || matches!(
            joined.as_str(),
            "table of contents"
                | "list of illustrations"
                | "title page"
                | "the end"
                | "about the author"
                | "about the publisher"
        )
    {
        return true;
    }

    if title_words.len() == 1 {
        let w = title_words[0].as_str();
        return w.chars().all(|c| c.is_ascii_digit())
            || is_roman_numeral(w)
            || matches!(
                w,
                "chapter"
                    | "ch"
                    | "letter"
                    | "part"
                    | "book"
                    | "section"
                    | "sec"
                    | "volume"
                    | "vol"
                    | "prologue"
                    | "epilogue"
                    | "preface"
                    | "introduction"
                    | "intro"
                    | "foreword"
                    | "afterword"
                    | "postscript"
                    | "contents"
                    | "toc"
                    | "illustrations"
                    | "frontispiece"
                    | "title"
                    | "copyright"
                    | "colophon"
                    | "appendix"
                    | "notes"
                    | "footnotes"
                    | "endnotes"
                    | "bibliography"
                    | "glossary"
                    | "index"
                    | "cover"
                    | "end"
                    | "finis"
                    | "dedication"
                    | "acknowledgments"
                    | "acknowledgements"
            );
    }

    if title_words.len() == 2 {
        let (w0, w1) = (title_words[0].as_str(), title_words[1].as_str());
        let is_prefix = matches!(
            w0,
            "chapter"
                | "ch"
                | "letter"
                | "part"
                | "book"
                | "section"
                | "sec"
                | "volume"
                | "vol"
                | "act"
                | "scene"
                | "canto"
                | "appendix"
        );
        let is_num = w1.chars().all(|c| c.is_ascii_digit())
            || is_roman_numeral(w1)
            || is_english_number_word(w1);
        if is_prefix && is_num {
            return true;
        }
    }

    false
}

/// Return a cleaned section title only when it adds real topical signal beyond
/// generic structural numbering (e.g. `Chapter 1`, `第一章`, `前言`) or
/// scraped illustration captions (`“...”`). Shared by FTS (`seg_title`) and
/// vector embedding inputs so both index the exact same headings.
pub fn informative_section_title(raw: Option<&str>, book_title: &str) -> Option<String> {
    let trimmed = raw?.trim();
    if is_generic_section_title(trimmed, book_title) {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indexes_cjk_unigrams_and_bigrams_without_losing_other_runs() {
        assert_eq!(
            segment_for_fts("红楼梦 hello", SegmentMode::Index),
            "红 楼 梦 红楼 楼梦  hello"
        );
    }

    #[test]
    fn query_uses_selective_cjk_bigrams_and_single_character_fallback() {
        assert_eq!(segment_for_fts("宝玉", SegmentMode::Query), "宝玉");
        assert_eq!(segment_for_fts("梦", SegmentMode::Query), "梦");
    }

    #[test]
    fn handles_kana_empty_and_punctuation() {
        assert_eq!(segment_for_fts("かな", SegmentMode::Index), "か な かな");
        assert_eq!(segment_for_fts("", SegmentMode::Query), "");
        assert_eq!(segment_for_fts("!?", SegmentMode::Query), "!?");
    }

    #[test]
    fn filters_generic_english_and_book_title_headings() {
        for generic in [
            "",
            "   ",
            "Chapter 1",
            "CHAPTER XXIV.",
            "Chapter Three",
            "Letter 4",
            "Part II",
            "CONTENTS",
            "Table of Contents",
            "Preface",
            "Epilogue",
            "THE FULL PROJECT GUTENBERG™ LICENSE",
            "Pride and Prejudice",
            "PRIDE. and PREJUDICE",
            "Frankenstein;",
        ] {
            let book = if generic.to_ascii_lowercase().contains("frankenstein") {
                "Frankenstein"
            } else {
                "Pride and Prejudice"
            };
            assert_eq!(
                informative_section_title(Some(generic), book),
                None,
                "expected generic heading {generic:?} to be filtered"
            );
        }
    }

    #[test]
    fn filters_generic_cjk_headings_but_keeps_named_chapters() {
        for generic in [
            "第一章",
            "第 12 章",
            "第十二回",
            "第三节",
            "第一卷",
            "第二部分",
            "卷三",
            "前言",
            "目录",
            "序",
            "序言",
            "后记",
            "後記",
            "尾声",
            "致谢",
            "版权页",
        ] {
            assert_eq!(
                informative_section_title(Some(generic), "红楼梦"),
                None,
                "expected generic CJK heading {generic:?} to be filtered"
            );
        }

        for meaningful in [
            "第一章 甄士隐梦幻识通灵",
            "第 3 章：逃离庄园",
            "I. A SCANDAL IN BOHEMIA",
            "VII. THE ADVENTURE OF THE BLUE CARBUNCLE",
            "Chapter 1: The Boy Who Lived",
        ] {
            assert_eq!(
                informative_section_title(Some(meaningful), "红楼梦"),
                Some(meaningful.to_string()),
                "expected informative heading {meaningful:?} to be kept"
            );
        }
    }

    #[test]
    fn filters_quoted_illustration_captions_and_overlong_pseudo_titles() {
        assert_eq!(
            informative_section_title(
                Some("“Engaged by the river.” CHAPTER XLV."),
                "Pride and Prejudice"
            ),
            None
        );
        assert_eq!(
            informative_section_title(Some("\"The Post.\" CHAPTER XLVIII."), "Pride and Prejudice"),
            None
        );
        assert_eq!(
            informative_section_title(Some("「插图说明」第三章"), "红楼梦"),
            None
        );
        let long_caption = "A".repeat(MAX_INFORMATIVE_TITLE_CHARS + 1);
        assert_eq!(informative_section_title(Some(&long_caption), "Book"), None);

        // Real English words made only of Roman-numeral letters must not be
        // misclassified as Roman numerals.
        for word in ["Civil", "Vivid", "Mill", "Dim"] {
            assert_eq!(
                informative_section_title(Some(word), "Book"),
                Some(word.to_string()),
                "{word:?} is a real word, not a Roman numeral"
            );
        }
        for roman in ["I", "IV", "XXIV", "XLII"] {
            assert_eq!(
                informative_section_title(Some(roman), "Book"),
                None,
                "{roman:?} is a Roman numeral and must be filtered"
            );
        }
    }
}
