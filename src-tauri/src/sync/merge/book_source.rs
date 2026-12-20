//! Complete book source identity and legacy path updates.

use crate::error::{AppError, AppResult};
use crate::sync::{
    book_fields::{self, FieldClock},
    validation,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::Serialize;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub(crate) struct Source {
    pub file_path: String,
    pub source_file_path: String,
    pub source_sha256: Option<String>,
    pub format: String,
    pub source_format: String,
    pub render_format: String,
    pub conversion_version: i32,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub(crate) struct Observed {
    pub source: Source,
    pub clock: FieldClock,
    pub quality: String,
}

fn invalid() -> AppError {
    AppError::Other("SYNC_BOOK_SOURCE_INVALID".into())
}

impl Source {
    // Current replacements always retain the original format and store one blob.
    // Historical layouts with distinct paths need separate evidence before repair.
    pub fn validate_replacement(&self) -> AppResult<()> {
        let ext = self
            .file_path
            .rsplit_once('.')
            .ok_or_else(invalid)?
            .1
            .to_ascii_lowercase();
        let source = self.source_format.as_str();
        let render = self.render_format.as_str();
        let text = matches!(source, "txt" | "markdown" | "html");
        if text {
            validation::validate_source_path(&self.file_path)?;
        } else {
            validation::validate_book_path(&self.file_path)?;
        }
        let extension_matches =
            source == ext || matches!((source, ext.as_str()), ("markdown", "md") | ("html", "htm"));
        let compatible = if text {
            self.format == "text" && render == "text"
        } else {
            self.format == source
                && (render == source
                    || (render == "epub" && matches!(source, "mobi" | "azw" | "azw3")))
        };
        if self.file_path != self.source_file_path
            || self.conversion_version < 0
            || !extension_matches
            || !compatible
            || self.file_path.contains('\0')
            || self
                .source_sha256
                .as_ref()
                .is_some_and(|s| s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(invalid());
        }
        Ok(())
    }
}

pub(crate) fn load(conn: &Connection, id: &str) -> AppResult<Option<Observed>> {
    Ok(conn
        .query_row(
            "SELECT file_path, COALESCE(source_file_path,file_path), source_sha256, format,
                COALESCE(source_format,format), COALESCE(render_format,format),
                COALESCE(conversion_version,0), source_quality, c.updated_at, c.updated_by_device
         FROM books b JOIN book_field_clocks c ON b.id=c.book_id AND c.field='source'
         WHERE b.id=?1",
            [id],
            |r| {
                Ok(Observed {
                    source: Source {
                        file_path: r.get(0)?,
                        source_file_path: r.get(1)?,
                        source_sha256: r.get(2)?,
                        format: r.get(3)?,
                        source_format: r.get(4)?,
                        render_format: r.get(5)?,
                        conversion_version: r.get(6)?,
                    },
                    quality: r.get(7)?,
                    clock: FieldClock {
                        updated_at: r.get(8)?,
                        updated_by_device: r.get(9)?,
                    },
                })
            },
        )
        .optional()?)
}

#[cfg_attr(not(test), allow(dead_code))] // Replay and snapshots arrive in P9.
pub(crate) enum Evidence<'a> {
    Path(&'a str),
    Complete(Source),
    // Only after independently establishing authority for a recorded alternative.
    Authoritative(Source),
}

fn retain(tx: &Transaction, id: &str, value: &Observed) -> AppResult<()> {
    let json = serde_json::to_string(value).map_err(|_| invalid())?;
    tx.execute(
        "INSERT OR IGNORE INTO _sync_repair_conflicts(entity,entity_id,book_id,alternative)
                VALUES ('book',?1,?1,?2)",
        params![id, json],
    )?;
    Ok(())
}

/// Caller resolves missing parents through deferred replay. Re-read within the
/// transaction so an old observation can never overwrite a concurrent edit.
pub(crate) fn apply(
    tx: &Transaction,
    id: &str,
    clock: &FieldClock,
    input: Evidence<'_>,
) -> AppResult<bool> {
    let old = load(tx, id)?.ok_or_else(|| AppError::Other("SYNC_BOOK_SOURCE_MISSING".into()))?;
    if clock < &old.clock {
        return Ok(false);
    }
    let equal = clock == &old.clock;
    let authoritative = matches!(input, Evidence::Authoritative(_));
    let (source, quality) = match input {
        Evidence::Path(path) => {
            if equal
                && path == old.source.file_path
                && old.source.source_sha256.is_some()
                && old.source.validate_replacement().is_ok()
            {
                // A same-path legacy replay adds no identity information. Keep
                // the complete source and its verified hash intact.
                return Ok(false);
            }
            if equal && (old.quality != "legacy" || path != old.source.file_path) {
                return Ok(false);
            }
            // Only a proven legacy path event can supersede a non-null hash.
            let next = Source {
                file_path: path.into(),
                source_file_path: path.into(),
                source_sha256: None,
                ..old.source.clone()
            };
            next.validate_replacement()?;
            (next, "provisional")
        }
        Evidence::Complete(next) | Evidence::Authoritative(next) => {
            next.validate_replacement()?;
            if next.source_sha256.is_none() || next.source_format != old.source.source_format {
                return Err(invalid());
            }
            if equal {
                let candidate = Observed {
                    source: next.clone(),
                    clock: clock.clone(),
                    quality: "complete".into(),
                };
                let consistent = old.source.file_path == next.file_path
                    && (old.quality == "provisional"
                        || old.source == next
                        || (old.quality == "legacy"
                            && (old.source.source_sha256.is_none()
                                || old.source.file_path != old.source.source_file_path)));
                if old.quality == "conflicting" || !consistent {
                    let known: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM _sync_repair_conflicts WHERE entity='book'
                         AND entity_id=?1 AND alternative=?2)",
                        params![
                            id,
                            serde_json::to_string(&candidate).map_err(|_| invalid())?
                        ],
                        |r| r.get(0),
                    )?;
                    if old.quality == "complete" && known && !authoritative {
                        // A previous authoritative resolution rejected this exact copy.
                        return Ok(false);
                    }
                    if old.quality == "conflicting" && (!authoritative || !known) {
                        retain(tx, id, &candidate)?;
                        return Ok(false);
                    }
                }
                if old.quality != "conflicting" && !consistent {
                    retain(tx, id, &old)?;
                    retain(tx, id, &candidate)?;
                    tx.execute(
                        "UPDATE books SET source_quality='conflicting',preparation_state='pending',
                                preparation_error=NULL WHERE id=?1",
                        [id],
                    )?;
                    return Ok(true);
                } else if old.quality == "complete" {
                    return Ok(false);
                }
            }
            (next, "complete")
        }
    };
    let reset = old.source != source || old.quality == "conflicting";
    tx.execute(
        "UPDATE books SET file_path=?2,source_file_path=?3,source_sha256=?4,format=?5,
         source_format=?6,render_format=?7,conversion_version=?8,source_quality=?9,
         preparation_error=CASE WHEN ?10 THEN NULL ELSE preparation_error END,
         preparation_state=CASE WHEN NOT ?10 THEN preparation_state
           WHEN ?7='text' OR (?7='epub' AND ?6<>'epub') THEN 'pending' ELSE 'ready' END
         WHERE id=?1",
        params![
            id,
            source.file_path,
            source.source_file_path,
            source.source_sha256,
            source.format,
            source.source_format,
            source.render_format,
            source.conversion_version,
            quality,
            reset
        ],
    )?;
    if !equal {
        book_fields::stamp(tx, id, "source", clock.updated_at, &clock.updated_by_device)?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;

    fn clock(ts: i64) -> FieldClock {
        FieldClock {
            updated_at: ts,
            updated_by_device: "a".into(),
        }
    }

    fn setup(tx: &Transaction) -> Source {
        tx.execute("INSERT INTO books(id,title,author,file_path,format,status,progress,created_at,updated_at,updated_by_device)
            VALUES ('b','Title','A','books/old.pdf','pdf','reading',42,1,1,'a')",[]).unwrap();
        book_fields::stamp(tx, "b", "title", 99, "z").unwrap();
        Source {
            file_path: "books/new.pdf".into(),
            source_file_path: "books/new.pdf".into(),
            source_sha256: Some("a".repeat(64)),
            format: "pdf".into(),
            source_format: "pdf".into(),
            render_format: "pdf".into(),
            conversion_version: 0,
        }
    }

    fn with_book(test: impl FnOnce(&Transaction, Source)) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let mut conn = db.conn.lock().unwrap();
        let tx = conn.transaction().unwrap();
        test(&tx, setup(&tx));
    }

    #[test]
    fn equal_partial_and_complete_converge_in_both_orders() {
        for partial_first in [false, true] {
            with_book(|tx, next| {
                if partial_first {
                    assert!(apply(tx, "b", &clock(2), Evidence::Path(&next.file_path)).unwrap());
                }
                assert!(apply(tx, "b", &clock(2), Evidence::Complete(next.clone())).unwrap());
                assert!(!apply(tx, "b", &clock(2), Evidence::Path(&next.file_path)).unwrap());
                assert!(!apply(tx, "b", &clock(2), Evidence::Complete(next.clone())).unwrap());
                let row = load(tx, "b").unwrap().unwrap();
                assert_eq!(row.source, next);
                assert_eq!(row.quality, "complete");
                assert_eq!(row.clock, clock(2));
                assert_eq!(book_fields::load(tx, "b").unwrap()["title"].updated_at, 99);
                assert!(tx.query_row("SELECT updated_at=99 AND progress=42 AND preparation_state='ready' FROM books",[],|r|r.get::<_,bool>(0)).unwrap());
            });
        }
    }

    #[test]
    fn conflict_blocks_duplicates_until_authority_or_newer_source() {
        for resolve in [true, false] {
            with_book(|tx, next| {
                let other = Source {
                    source_sha256: Some("b".repeat(64)),
                    ..next.clone()
                };
                apply(tx, "b", &clock(2), Evidence::Complete(next.clone())).unwrap();
                apply(tx, "b", &clock(2), Evidence::Complete(other.clone())).unwrap();
                assert!(!apply(tx, "b", &clock(2), Evidence::Complete(next.clone())).unwrap());
                assert!(!apply(tx, "b", &clock(2), Evidence::Path(&next.file_path)).unwrap());
                assert_eq!(load(tx, "b").unwrap().unwrap().quality, "conflicting");
                assert_eq!(
                    tx.query_row("SELECT COUNT(*) FROM _sync_repair_conflicts", [], |r| r
                        .get::<_, i64>(0))
                        .unwrap(),
                    2
                );
                if resolve {
                    assert!(
                        apply(tx, "b", &clock(2), Evidence::Authoritative(other.clone())).unwrap()
                    );
                    assert!(!apply(tx, "b", &clock(2), Evidence::Complete(next.clone())).unwrap());
                } else {
                    assert!(apply(tx, "b", &clock(3), Evidence::Complete(other.clone())).unwrap());
                }
                assert!(!apply(tx, "b", &clock(1), Evidence::Complete(next)).unwrap());
                let row = load(tx, "b").unwrap().unwrap();
                assert_eq!(row.source, other);
                assert_eq!(row.quality, "complete");
            });
        }
    }

    #[test]
    fn conversion_resets_only_when_identity_changes() {
        with_book(|tx, next| {
            tx.execute(
                "UPDATE books SET format='mobi',render_format='epub',preparation_error='old'",
                [],
            )
            .unwrap();
            let mobi = Source {
                file_path: "books/new.mobi".into(),
                source_file_path: "books/new.mobi".into(),
                format: "mobi".into(),
                source_format: "mobi".into(),
                render_format: "epub".into(),
                conversion_version: 3,
                ..next
            };
            apply(tx, "b", &clock(2), Evidence::Complete(mobi.clone())).unwrap();
            assert!(tx
                .query_row(
                    "SELECT preparation_state='pending' AND preparation_error IS NULL FROM books",
                    [],
                    |r| r.get::<_, bool>(0)
                )
                .unwrap());
            tx.execute("UPDATE books SET preparation_state='preparing'", [])
                .unwrap();
            apply(tx, "b", &clock(3), Evidence::Complete(mobi)).unwrap();
            assert!(tx
                .query_row("SELECT preparation_state='preparing' FROM books", [], |r| r
                    .get::<_, bool>(0))
                .unwrap());
        });
    }

    #[test]
    fn invalid_replacements_leave_source_untouched() {
        with_book(|tx, next| {
            for path in ["books/../new.pdf", "sources/new.pdf", "books/new.epub"] {
                assert!(apply(tx, "b", &clock(2), Evidence::Path(path)).is_err());
            }
            for bad in [
                Source {
                    conversion_version: -1,
                    ..next.clone()
                },
                Source {
                    source_sha256: None,
                    ..next.clone()
                },
                Source {
                    source_sha256: Some("abcd".into()),
                    ..next.clone()
                },
                Source {
                    source_file_path: "books/other.pdf".into(),
                    ..next
                },
            ] {
                assert!(apply(tx, "b", &clock(2), Evidence::Complete(bad)).is_err());
            }
            assert_eq!(load(tx, "b").unwrap().unwrap().clock, clock(1));
        });
    }

    #[test]
    fn equal_same_path_partial_replay_keeps_complete_legacy_source() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let mut conn = db.conn.lock().unwrap();
        let tx = conn.transaction().unwrap();
        tx.execute(
            "INSERT INTO books(id,title,author,file_path,format,source_file_path,source_sha256,
             source_quality,status,progress,created_at,updated_at,updated_by_device)
             VALUES ('b','Title','A','books/current.pdf','pdf','books/current.pdf',?1,
             'legacy','reading',42,1,20,'a')",
            [&"a".repeat(64)],
        )
        .unwrap();
        let before = load(&tx, "b").unwrap().unwrap();
        assert!(!apply(
            &tx,
            "b",
            &FieldClock {
                updated_at: 20,
                updated_by_device: "a".into()
            },
            Evidence::Path("books/current.pdf")
        )
        .unwrap());
        assert_eq!(load(&tx, "b").unwrap().unwrap(), before);
    }
}
