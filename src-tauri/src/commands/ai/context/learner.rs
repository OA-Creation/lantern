//! Who the reader is, as every explaining entry reads it: the learning card,
//! explain and a custom action used to query the same five settings each in
//! their own way (one defaulted an empty translation language, one did not).

use super::language::normalize_language;
use crate::commands::ai::prompt::{
    normalized_cefr_level, normalized_explanation_mode, normalized_explanation_style,
};
use crate::db::Db;

/// The reader's explanation settings, normalized once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::commands::ai) struct LearnerSettings {
    /// `english_by_level`, `adaptive_bilingual` or `chinese`.
    pub explanation_mode: String,
    /// A CEFR level, `B1` when unset or damaged.
    pub cefr: String,
    /// `thorough` or `essential`.
    pub style: String,
    /// The translation language code, `zh` when unset or empty.
    pub translation_language: String,
    /// The app language through [`normalize_language`]: the reader profile's
    /// labels are written in it.
    pub language: String,
}

impl LearnerSettings {
    pub(in crate::commands::ai) fn load(db: &Db) -> Self {
        Self::from_conn(&db.reader())
    }

    pub(in crate::commands::ai) fn from_conn(conn: &rusqlite::Connection) -> Self {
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
            cefr: normalized_cefr_level(&get("cefr_level").unwrap_or_default()).to_string(),
            style: normalized_explanation_style(get("explanation_style").as_deref()).to_string(),
            translation_language: get("translation_language")
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| "zh".to_string()),
            language: normalize_language(&get("language").unwrap_or_default()).to_string(),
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
}
