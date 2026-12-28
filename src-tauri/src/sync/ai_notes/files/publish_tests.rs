use std::path::PathBuf;

use serde_json::{json, Value};
use tempfile::TempDir;

use super::*;

const NOW: i64 = 1_800_000_000_000;

/// A library with one EPUB, b1, in front of a folder it may share.
struct Device {
    id: Uuid,
    db: Db,
    shared: PathBuf,
    _dir: TempDir,
}

impl Device {
    fn new(n: u8, shared: &TempDir) -> Self {
        let dir = TempDir::new().unwrap();
        let device = Self {
            id: Uuid::from_bytes([n; 16]),
            db: Db::init(dir.path()).unwrap(),
            shared: shared.path().to_path_buf(),
            _dir: dir,
        };
        device.add_book("b1", "epub");
        device
    }

    fn sql(&self, sql: &str) {
        self.db.conn.lock().unwrap().execute_batch(sql).unwrap();
    }

    fn add_book(&self, id: &str, format: &str) {
        self.sql(&format!(
            "INSERT INTO books (id, title, author, file_path, source_format, status, progress, created_at, updated_at)
             VALUES ('{id}','T','A','books/{id}.epub','{format}','reading',0,1,1)"
        ));
    }

    /// As the AI's answer for passage `n` of a chapter is kept.
    fn make(&self, book: &str, n: u8) {
        let word = json!([{"quote": format!("word{n}"), "lemma": "word", "kind": "idiom", "level": "C1",
                           "key": true, "gloss": "词"}]);
        let sentence = json!([{"sentence": "It was.", "level": "B2", "reason": "syntax", "translation": "是的。"}]);
        self.sql(&format!(
            "INSERT INTO pregloss_cache VALUES ('{book}',0,'{0}',1,{n},'{word}',5,0);
             INSERT INTO sentence_gloss_cache VALUES ('{book}',0,'en:{0}',1,NULL,'{sentence}',5,0);",
            hash(n)
        ));
    }

    fn rows(&self) -> Vec<String> {
        let conn = self.db.conn.lock().unwrap();
        let mut statement = conn
            .prepare(
                "SELECT book_id || section_index || chunk_hash || quote(chunk_char_start) || created_at, items_json
                 FROM (SELECT * FROM pregloss_cache UNION ALL SELECT * FROM sentence_gloss_cache) ORDER BY 1",
            )
            .unwrap();
        let rows = statement
            .query_map([], |row| {
                let items: Value = serde_json::from_str(&row.get::<_, String>(1)?).unwrap();
                Ok(format!("{} {items}", row.get::<_, String>(0)?))
            })
            .unwrap();
        rows.collect::<Result<_, _>>().unwrap()
    }

    fn publish(&self, now: i64) -> bool {
        publish(&self.shared, &self.db, self.id, "b1", now).unwrap()
    }

    fn read_in(&self) -> Vec<String> {
        read_in(&self.shared, &self.db, self.id).unwrap()
    }

    fn path(&self) -> PathBuf {
        self.shared.join(path_of("b1", self.id))
    }

    fn rev(&self) -> i64 {
        super::super::revision(&fs::read(self.path()).unwrap()).unwrap()
    }
}

fn hash(n: u8) -> String {
    format!("{n:02x}").repeat(32)
}

#[test]
fn what_one_device_made_arrives_on_another_and_does_not_come_back() {
    let shared = TempDir::new().unwrap();
    let (mac, phone) = (Device::new(1, &shared), Device::new(2, &shared));
    assert!(!mac.publish(NOW) && mac.read_in().is_empty());
    mac.make("b1", 1);
    assert!(mac.publish(NOW));
    assert!(!mac.publish(NOW + 1), "nothing new");
    assert_eq!(phone.read_in(), ["b1"]);
    assert_eq!(phone.rows(), mac.rows());
    assert!(phone.read_in().is_empty());
    // The Mac's rows are the Mac's to send.
    assert!(!phone.publish(NOW));
    phone.make("b1", 2);
    assert!(phone.publish(NOW));
    assert_eq!(own_rows(&phone.db.reader(), Kind::Words, "b1").unwrap().len(), 1);
    assert_eq!(mac.read_in(), ["b1"]);
    assert_eq!(phone.rows(), mac.rows());
    assert!(!mac.publish(NOW + 2 * REPAIR_EVERY_MS));
}

#[test]
fn a_converted_book_is_not_shared() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.sql("UPDATE books SET source_format = 'mobi'");
    mac.make("b1", 1);
    assert!(!mac.publish(NOW));
    assert!(!mac.path().exists());
}

#[test]
fn a_restored_backup_goes_on_from_its_own_file() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.make("b1", 1);
    mac.make("b1", 2);
    assert!(mac.publish(NOW));
    // The same device with an older library, and a clock now set right.
    let restored = Device::new(1, &shared);
    restored.make("b1", 1);
    restored.make("b1", 3);
    let early = NOW - 1_000_000;
    assert!(restored.publish(early));
    assert_eq!(restored.rev(), NOW + 1);
    assert_eq!(restored.read_in(), ["b1"]);
    assert_eq!(restored.rows().len(), 6);
    // Its own rows again, and all in the file: nothing more to write.
    assert_eq!(own_rows(&restored.db.reader(), Kind::Words, "b1").unwrap().len(), 3);
    assert!(!restored.publish(early));
    restored.make("b1", 4);
    assert!(restored.publish(early));
    assert_eq!(restored.rev(), NOW + 2);
}

#[test]
fn an_old_copy_that_keeps_coming_back_costs_one_write_an_hour() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.make("b1", 1);
    assert!(mac.publish(NOW));
    let old = fs::read(mac.path()).unwrap();
    mac.make("b1", 2);
    assert!(mac.publish(NOW + 1));
    let mut writes = 0;
    for minute in 1..=180 {
        fs::write(mac.path(), &old).unwrap();
        mac.read_in();
        writes += usize::from(mac.publish(NOW + 1 + minute * 60_000));
    }
    assert_eq!(writes, 3);
    assert_eq!(mac.rev(), NOW + 1 + REPAIR_EVERY_MS * 3);
    // A whole file that is gone is put back at once.
    fs::remove_file(mac.path()).unwrap();
    assert!(mac.publish(NOW + 1 + 181 * 60_000));
}

#[test]
fn an_evicted_file_is_waited_for() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.make("b1", 1);
    assert!(mac.publish(NOW));
    let placeholder = icloud::icloud_placeholder_path(&mac.path()).unwrap();
    fs::rename(mac.path(), &placeholder).unwrap();
    mac.make("b1", 2);
    assert!(!mac.publish(NOW + 1) && !mac.path().exists());
    assert!(Device::new(2, &shared).read_in().is_empty());
    fs::rename(&placeholder, mac.path()).unwrap();
    assert!(mac.publish(NOW + 1));
}

#[test]
fn a_broken_file_is_absent_and_a_later_format_is_left_alone() {
    let shared = TempDir::new().unwrap();
    let (mac, phone) = (Device::new(1, &shared), Device::new(2, &shared));
    mac.make("b1", 1);
    fs::create_dir_all(shared.path().join(DIR)).unwrap();
    fs::write(mac.path(), "half a file").unwrap();
    assert!(phone.read_in().is_empty());
    assert!(mac.publish(NOW));
    assert_eq!(phone.read_in(), ["b1"]);

    let later = pack(br#"{"v":2,"rev":9,"words":"another shape"}"#).unwrap();
    fs::write(mac.path(), &later).unwrap();
    mac.make("b1", 2);
    assert!(!mac.publish(NOW + 1) && phone.read_in().is_empty());
    assert_eq!(fs::read(mac.path()).unwrap(), later);
}

#[test]
fn a_clock_set_right_does_not_stop_the_repair() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    let year = 365 * 24 * REPAIR_EVERY_MS;
    mac.make("b1", 1);
    assert!(mac.publish(NOW + year));
    let old = fs::read(mac.path()).unwrap();
    mac.make("b1", 2);
    assert!(mac.publish(NOW + year));
    let rev = mac.rev();
    let mut writes = 0;
    for minute in 0..120 {
        fs::write(mac.path(), &old).unwrap();
        writes += usize::from(mac.publish(NOW + minute * 60_000));
    }
    assert_eq!(writes, 2);
    assert!(mac.publish(NOW + 180 * 60_000));
    assert_eq!(mac.rev(), rev + 3);
}

#[test]
fn a_file_that_changed_since_it_was_read_is_not_written_over() {
    let shared = TempDir::new().unwrap();
    let path = shared.path().join("ai-notes/f.json.gz");
    let first = replace_if(&path, b"one", |path| !path.exists()).unwrap();
    assert_eq!(first, stamp(&path));
    assert_eq!(replace_if(&path, b"two", |path| !path.exists()).unwrap(), None);
    assert_eq!(fs::read(&path).unwrap(), b"one");
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
}

#[test]
fn a_write_the_library_did_not_note_is_not_repeated() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.make("b1", 1);
    assert!(mac.publish(NOW));
    mac.sql("UPDATE ai_notes_own SET published = 0, rev = 0, stamp = '', written = 0");
    assert!(!mac.publish(NOW + 1));
    mac.make("b1", 2);
    assert!(mac.publish(NOW - 5));
    assert_eq!(mac.rev(), NOW + 1);
}
