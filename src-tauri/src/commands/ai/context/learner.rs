//! Who the reader is, as every AI entry reads it: explanation mode, CEFR
//! level, style and languages, normalized once. Entries used to query these
//! settings each in their own way or hardcode "a Chinese adult" and "B1".

use super::language::normalize_language;
use crate::commands::ai::prompt::{normalized_explanation_mode, normalized_explanation_style};
use crate::db::Db;

/// CEFR levels, easiest first.
pub(crate) const CEFR_LEVELS: [&str; 6] = ["A1", "A2", "B1", "B2", "C1", "C2"];

/// The reader's explanation settings, normalized once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LearnerSettings {
    /// `english_by_level`, `adaptive_bilingual` or `chinese`.
    pub explanation_mode: String,
    /// A CEFR level, `B1` when unset or damaged.
    pub cefr: String,
    /// `thorough` or `essential`.
    pub style: String,
    /// The translation language code, `zh` when unset or empty.
    pub translation_language: String,
    /// The app language through [`normalize_language`]: `zh` or `en`.
    pub language: String,
}

impl Default for LearnerSettings {
    fn default() -> Self {
        Self {
            explanation_mode: normalized_explanation_mode(None).to_string(),
            cefr: "B1".to_string(),
            style: normalized_explanation_style(None).to_string(),
            translation_language: "zh".to_string(),
            language: "zh".to_string(),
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
    pub(crate) fn load(db: &Db) -> Self {
        Self::from_conn(&db.reader())
    }

    pub(crate) fn from_conn(conn: &rusqlite::Connection) -> Self {
        let get = |key: &str| -> Option<String> {
            conn.query_row(
                "SELECT value FROM settings WHERE key = ?1",
                rusqlite::params![key],
                |row| row.get(0),
            )
            .ok()
        };
        Self {
            explanation_mode: normalized_explanation_mode(get("explanation_mode").as_deref())
                .to_string(),
            cefr: get("cefr_level")
                .as_deref()
                .and_then(cefr_level)
                .unwrap_or("B1")
                .to_string(),
            style: normalized_explanation_style(get("explanation_style").as_deref()).to_string(),
            translation_language: get("translation_language")
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| "zh".to_string()),
            language: normalize_language(&get("language").unwrap_or_default()).to_string(),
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

    fn library(settings: &[(&str, &str)]) -> (tempfile::TempDir, Db) {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            for (key, value) in settings {
                conn.execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                    rusqlite::params![key, value],
                )
                .unwrap();
            }
        }
        (dir, db)
    }

    #[test]
    fn an_untouched_library_reads_the_defaults() {
        let (_dir, db) = library(&[]);
        let settings = LearnerSettings::load(&db);
        // Whatever Db::init seeds, every field comes out in its normal form.
        assert!(matches!(
            settings.explanation_mode.as_str(),
            "english_by_level" | "adaptive_bilingual" | "chinese"
        ));
        assert!(matches!(
            settings.cefr.as_str(),
            "A1" | "A2" | "B1" | "B2" | "C1" | "C2"
        ));
        assert!(matches!(settings.style.as_str(), "thorough" | "essential"));
        assert!(!settings.translation_language.is_empty());
        assert!(matches!(settings.language.as_str(), "zh" | "en"));
    }

    #[test]
    fn damaged_values_land_on_the_defaults() {
        let (_dir, db) = library(&[
            ("explanation_mode", "bilingual?"),
            ("cefr_level", "Z9"),
            ("explanation_style", "brief"),
            ("translation_language", "  "),
            ("language", "zh-CN"),
        ]);
        assert_eq!(
            LearnerSettings::load(&db),
            LearnerSettings {
                explanation_mode: "adaptive_bilingual".into(),
                cefr: "B1".into(),
                style: "thorough".into(),
                translation_language: "zh".into(),
                language: "zh".into(),
            }
        );
    }

    #[test]
    fn set_values_come_through() {
        let (_dir, db) = library(&[
            ("explanation_mode", "english_by_level"),
            ("cefr_level", "C1"),
            ("explanation_style", "essential"),
            ("translation_language", "ja"),
            ("language", "en-US"),
        ]);
        assert_eq!(
            LearnerSettings::load(&db),
            LearnerSettings {
                explanation_mode: "english_by_level".into(),
                cefr: "C1".into(),
                style: "essential".into(),
                translation_language: "ja".into(),
                language: "en".into(),
            }
        );
    }

    #[test]
    fn a_chinese_reader_with_default_settings_reads_as_before() {
        let (_dir, db) = library(&[("language", "zh-CN")]);
        let learner = LearnerSettings::load(&db);
        assert_eq!(learner.cefr, "B1");
        assert_eq!(learner.explanation_mode, "adaptive_bilingual");
        assert_eq!(learner.language, "zh");
        assert_eq!(learner.reader(), "a Chinese adult");
        assert!(!learner.explains_in_english());
    }

    #[test]
    fn only_english_interface_with_english_explanations_explains_in_english() {
        let (_dir, db) = library(&[
            ("language", "en"),
            ("explanation_mode", "english_by_level"),
            ("cefr_level", "b2"),
        ]);
        let english = LearnerSettings::load(&db);
        assert!(english.explains_in_english());
        assert_eq!(english.reader(), "an adult");
        assert_eq!(english.cefr, "B2");
        for pairs in [
            [("language", "zh"), ("explanation_mode", "english_by_level")],
            [("language", "en"), ("explanation_mode", "adaptive_bilingual")],
            [("language", "en"), ("explanation_mode", "chinese")],
        ] {
            let (_dir, db) = library(&pairs);
            assert!(!LearnerSettings::load(&db).explains_in_english(), "{pairs:?}");
        }
    }

    #[test]
    fn a_damaged_level_is_b1() {
        let (_dir, db) = library(&[("cefr_level", "Z9")]);
        assert_eq!(LearnerSettings::load(&db).cefr, "B1");
        assert_eq!(cefr_rank("A2"), 1);
        assert_eq!(cefr_rank("junk"), 2);
    }
}
