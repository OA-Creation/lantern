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
}
