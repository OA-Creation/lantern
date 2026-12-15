//! The reader's language, read the same way by every AI entry.

/// The `language` setting as the prompts use it: `"zh"` for any Chinese
/// locale tag (`zh`, `zh-CN`, `zh_Hans`, …), otherwise `"en"`. Entries used
/// to compare the raw setting with `"zh"`, so a `zh-CN` value answered in
/// English.
pub(crate) fn normalize_language(setting: &str) -> &'static str {
    let tag = setting.trim().to_ascii_lowercase();
    if tag == "zh" || tag.starts_with("zh-") || tag.starts_with("zh_") {
        "zh"
    } else {
        "en"
    }
}

/// The stored `language` setting, normalized; `None` when it was never set,
/// so a caller with its own fallback (the gloss's `translation_language`) can
/// still tell "unset" from "English".
pub(crate) fn language_setting(conn: &rusqlite::Connection) -> Option<&'static str> {
    conn.query_row(
        "SELECT value FROM settings WHERE key = 'language'",
        [],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .filter(|value| !value.trim().is_empty())
    .map(|value| normalize_language(&value))
}

/// The language an answer is written in: `"zh"` or `"en"`, from the
/// `language` setting, English when unset.
pub(crate) fn response_language(conn: &rusqlite::Connection) -> &'static str {
    language_setting(conn).unwrap_or("en")
}

/// Canonical English name for a known BCP-47 language tag (case-insensitive,
/// accepts `-` or `_` separators and region/script subtags such as `"zh-CN"`,
/// `"zh_Hans"`, `"zh-TW"`, `"ja-JP"`, `"fr-FR"`). Returns `None` for blank or
/// unrecognized tags so allow-listed prompts never interpolate untrusted input.
pub(crate) fn known_language_name(tag: &str) -> Option<&'static str> {
    let normalized = tag.trim().to_ascii_lowercase().replace('_', "-");
    if normalized.is_empty() {
        return None;
    }
    let mut parts = normalized.split('-');
    let primary = parts.next()?;
    match primary {
        "en" => Some("English"),
        "zh" => {
            if parts.any(|sub| matches!(sub, "hant" | "tw" | "hk" | "mo")) {
                Some("Chinese (Traditional)")
            } else {
                Some("Chinese (Simplified)")
            }
        }
        "ja" => Some("Japanese"),
        "ko" => Some("Korean"),
        "es" => Some("Spanish"),
        "fr" => Some("French"),
        "de" => Some("German"),
        "pt" => Some("Portuguese"),
        "it" => Some("Italian"),
        "ru" => Some("Russian"),
        "ar" => Some("Arabic"),
        "nl" => Some("Dutch"),
        _ => None,
    }
}

/// Canonical short locale code for a known BCP-47 language tag (e.g.
/// `"zh-CN"` / `"zh_Hans"` -> `"zh"`, `"zh-TW"` / `"zh-Hant"` -> `"zh-Hant"`,
/// `"ja-JP"` -> `"ja"`, `"fr-FR"` -> `"fr"`), falling back to `"en"` when
/// blank or unrecognized.
pub(crate) fn normalize_locale_code(tag: &str) -> &'static str {
    let normalized = tag.trim().to_ascii_lowercase().replace('_', "-");
    if normalized.is_empty() {
        return "en";
    }
    let mut parts = normalized.split('-');
    match parts.next().unwrap_or("") {
        "en" => "en",
        "zh" => {
            if parts.any(|sub| matches!(sub, "hant" | "tw" | "hk" | "mo")) {
                "zh-Hant"
            } else {
                "zh"
            }
        }
        "ja" => "ja",
        "ko" => "ko",
        "es" => "es",
        "fr" => "fr",
        "de" => "de",
        "pt" => "pt",
        "it" => "it",
        "ru" => "ru",
        "ar" => "ar",
        "nl" => "nl",
        _ => "en",
    }
}

/// The stored `language` setting normalized through [`normalize_locale_code`],
/// defaulting to `"en"` when unset or blank.
pub(crate) fn stored_locale_code(conn: &rusqlite::Connection) -> &'static str {
    conn.query_row(
        "SELECT value FROM settings WHERE key = 'language'",
        [],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .map(|value| normalize_locale_code(&value))
    .unwrap_or("en")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn_with_language(value: Option<&str>) -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            .unwrap();
        if let Some(value) = value {
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('language', ?1)",
                [value],
            )
            .unwrap();
        }
        conn
    }

    #[test]
    fn the_setting_is_read_through_the_one_normalizer() {
        assert_eq!(response_language(&conn_with_language(Some("zh-CN"))), "zh");
        assert_eq!(
            response_language(&conn_with_language(Some("zh_Hans"))),
            "zh"
        );
        assert_eq!(response_language(&conn_with_language(Some("en-US"))), "en");
        assert_eq!(response_language(&conn_with_language(None)), "en");
        assert_eq!(language_setting(&conn_with_language(None)), None);
        assert_eq!(language_setting(&conn_with_language(Some("  "))), None);
    }

    #[test]
    fn any_chinese_tag_is_chinese() {
        for tag in ["zh", "zh-CN", "zh_Hans", " ZH-tw "] {
            assert_eq!(normalize_language(tag), "zh", "{tag}");
        }
        for tag in ["en", "en-US", "", "fr", "zhx"] {
            assert_eq!(normalize_language(tag), "en", "{tag}");
        }
    }

    #[test]
    fn known_language_name_and_locale_code_handle_minor_languages_and_region_tags() {
        let cases = [
            ("zh", Some("Chinese (Simplified)"), "zh"),
            ("zh-CN", Some("Chinese (Simplified)"), "zh"),
            ("zh_Hans", Some("Chinese (Simplified)"), "zh"),
            ("ZH-tw", Some("Chinese (Traditional)"), "zh-Hant"),
            ("zh_Hant_HK", Some("Chinese (Traditional)"), "zh-Hant"),
            ("en", Some("English"), "en"),
            ("en-US", Some("English"), "en"),
            ("ja", Some("Japanese"), "ja"),
            ("ja-JP", Some("Japanese"), "ja"),
            ("ko", Some("Korean"), "ko"),
            ("ko_KR", Some("Korean"), "ko"),
            ("fr", Some("French"), "fr"),
            ("fr-FR", Some("French"), "fr"),
            ("de", Some("German"), "de"),
            ("de-AT", Some("German"), "de"),
            ("es", Some("Spanish"), "es"),
            ("es-MX", Some("Spanish"), "es"),
            ("pt-BR", Some("Portuguese"), "pt"),
            ("it-IT", Some("Italian"), "it"),
            ("ru", Some("Russian"), "ru"),
            ("ar-SA", Some("Arabic"), "ar"),
            ("nl", Some("Dutch"), "nl"),
            ("", None, "en"),
            ("   ", None, "en"),
            ("xx-invalid", None, "en"),
        ];
        for (input, expected_name, expected_code) in cases {
            assert_eq!(known_language_name(input), expected_name, "name({input})");
            assert_eq!(normalize_locale_code(input), expected_code, "code({input})");
        }
        assert_eq!(stored_locale_code(&conn_with_language(Some("ja-JP"))), "ja");
        assert_eq!(stored_locale_code(&conn_with_language(Some("zh-CN"))), "zh");
        assert_eq!(stored_locale_code(&conn_with_language(Some("  "))), "en");
        assert_eq!(stored_locale_code(&conn_with_language(None)), "en");
    }
}
