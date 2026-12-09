//! The reader as every AI entry describes them: explanation mode, CEFR
//! level, style and languages, read from settings in one place. Entries used
//! to read these keys themselves and to write "a Chinese adult" and "B1"
//! into their prompts whatever the reader had chosen.

use rusqlite::{params, Connection, OptionalExtension};

use super::language::normalize_language;
use crate::commands::ai::prompt::{normalized_explanation_mode, normalized_explanation_style};

/// CEFR levels, easiest first.
pub(crate) const CEFR_LEVELS: [&str; 6] = ["A1", "A2", "B1", "B2", "C1", "C2"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LearnerSettings {
    /// `adaptive_bilingual`, `chinese` or `english_by_level`.
    pub explanation_mode: &'static str,
    /// The declared level, A1..C2; B1 when unset or damaged.
    pub cefr: &'static str,
    /// `thorough` or `essential`.
    pub style: &'static str,
    /// Target language of translations; `zh` when unset.
    pub translation_language: String,
    /// The interface language, normalized: `zh` or `en`.
    pub language: &'static str,
}

impl Default for LearnerSettings {
    fn default() -> Self {
        Self {
            explanation_mode: normalized_explanation_mode(None),
            cefr: "B1",
            style: normalized_explanation_style(None),
            translation_language: "zh".to_string(),
            language: "zh",
        }
    }
}

/// A1..C2 as written by the settings page; anything else is `None`.
pub(crate) fn cefr_level(value: &str) -> Option<&'static str> {
    let upper = value.trim().to_ascii_uppercase();
    CEFR_LEVELS.into_iter().find(|level| *level == upper)
}

/// Position of a level in [`CEFR_LEVELS`]; an unknown level counts as B1.
pub(crate) fn cefr_rank(level: &str) -> usize {
    let level = cefr_level(level).unwrap_or("B1");
    CEFR_LEVELS
        .iter()
        .position(|known| *known == level)
        .unwrap_or(2)
}

impl LearnerSettings {
    pub(crate) fn load(conn: &Connection) -> Self {
        let get = |key: &str| -> Option<String> {
            conn.query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
        };
        Self {
            explanation_mode: normalized_explanation_mode(get("explanation_mode").as_deref()),
            cefr: get("cefr_level")
                .as_deref()
                .and_then(cefr_level)
                .unwrap_or("B1"),
            style: normalized_explanation_style(get("explanation_style").as_deref()),
            translation_language: get("translation_language")
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| "zh".to_string()),
            language: normalize_language(&get("language").unwrap_or_default()),
        }
    }

    /// Whether short glosses and sentence explanations are written in
    /// English: only for a reader who uses the English interface and chose
    /// explanations in English. Everyone else reads them in Chinese.
    pub(crate) fn explains_in_english(&self) -> bool {
        self.language == "en" && self.explanation_mode == "english_by_level"
    }

    /// Who the reader is, for a prompt's opening sentence ("You help {reader}
    /// read …"). A reader who gets Chinese explanations is described as
    /// before; one who chose English is not assumed to be Chinese.
    pub(crate) fn reader(&self) -> &'static str {
        if self.explains_in_english() {
            "an adult"
        } else {
            "a Chinese adult"
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;

    fn with_settings(pairs: &[(&str, &str)]) -> LearnerSettings {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            for (key, value) in pairs {
                conn.execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                    params![key, value],
                )
                .unwrap();
            }
        }
        let learner = LearnerSettings::load(&db.reader());
        drop(db);
        learner
    }

    #[test]
    fn a_chinese_reader_with_default_settings_reads_as_before() {
        let learner = with_settings(&[("language", "zh-CN")]);
        assert_eq!(learner.cefr, "B1");
        assert_eq!(learner.explanation_mode, "adaptive_bilingual");
        assert_eq!(learner.language, "zh");
        assert_eq!(learner.reader(), "a Chinese adult");
        assert!(!learner.explains_in_english());
    }

    #[test]
    fn only_english_interface_with_english_explanations_explains_in_english() {
        let english = with_settings(&[
            ("language", "en"),
            ("explanation_mode", "english_by_level"),
            ("cefr_level", "b2"),
        ]);
        assert!(english.explains_in_english());
        assert_eq!(english.reader(), "an adult");
        assert_eq!(english.cefr, "B2");
        for pairs in [
            [("language", "zh"), ("explanation_mode", "english_by_level")],
            [("language", "en"), ("explanation_mode", "adaptive_bilingual")],
            [("language", "en"), ("explanation_mode", "chinese")],
        ] {
            assert!(!with_settings(&pairs).explains_in_english(), "{pairs:?}");
        }
    }

    #[test]
    fn a_damaged_level_is_b1() {
        assert_eq!(with_settings(&[("cefr_level", "Z9")]).cefr, "B1");
        assert_eq!(cefr_rank("A2"), 1);
        assert_eq!(cefr_rank("junk"), 2);
    }
}
