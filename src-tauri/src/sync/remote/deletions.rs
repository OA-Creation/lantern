//! Files to remove from the drive, asked for and not yet in the transfer
//! record. That record belongs to the running transfer, which may be in the
//! middle of a long pass or not running at all; a request kept in memory
//! would be lost when the app quits, and the file would come back. So it is
//! written here first, and the transfer takes it over at its next pass.

use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::{fs, io};

use serde::{Deserialize, Serialize};

const FILE: &str = "remote-sync-deletes.json";

static LOCK: Mutex<()> = Mutex::new(());

fn lock() -> MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Serialize, Deserialize)]
struct Requests {
    /// As in the transfer record: those for another account do not count.
    account: String,
    rels: BTreeSet<String>,
}

/// Next to the transfer record.
fn path(state_path: &Path) -> PathBuf {
    state_path.with_file_name(FILE)
}

/// The requests waiting for `account`: none when the file is missing, for
/// another account or damaged.
fn read(path: &Path, account: &str) -> io::Result<BTreeSet<String>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(BTreeSet::new()),
        Err(e) => return Err(e),
    };
    match serde_json::from_slice::<Requests>(&bytes) {
        Ok(requests) if requests.account == account => Ok(requests.rels),
        Ok(_) => Ok(BTreeSet::new()),
        Err(e) => {
            log::warn!("[sync/remote] the waiting deletions are damaged: {e}");
            Ok(BTreeSet::new())
        }
    }
}

pub fn add(state_path: &Path, account: &str, rels: &[String]) -> io::Result<()> {
    let _lock = lock();
    let path = path(state_path);
    let mut all = read(&path, account)?;
    all.extend(rels.iter().cloned());
    let bytes = serde_json::to_vec(&Requests { account: account.to_string(), rels: all })?;
    let mut temp = tempfile::NamedTempFile::new_in(path.parent().unwrap_or(Path::new(".")))?;
    io::Write::write_all(&mut temp, &bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(&path).map_err(|e| e.error)?;
    Ok(())
}

/// Hand the waiting requests to `keep`; they leave the file once it has
/// saved them.
pub fn drain(
    state_path: &Path,
    account: &str,
    keep: impl FnOnce(BTreeSet<String>) -> io::Result<()>,
) -> io::Result<()> {
    let _lock = lock();
    let path = path(state_path);
    let rels = read(&path, account)?;
    if !rels.is_empty() {
        keep(rels)?;
    }
    remove(&path)
}

/// Forget them, with the transfer record.
pub fn discard(state_path: &Path) {
    let _lock = lock();
    if let Err(e) = remove(&path(state_path)) {
        log::warn!("[sync/remote] could not remove the waiting deletions: {e}");
    }
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_wait_for_their_account_until_they_are_saved_elsewhere() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("remote-sync-state.json");
        let take = |account: &str| {
            let mut taken = Vec::new();
            drain(&state, account, |rels| {
                taken.extend(rels);
                Ok(())
            })
            .unwrap();
            taken
        };
        add(&state, "a", &["books/1.pdf".into()]).unwrap();
        add(&state, "a", &["books/2.pdf".into()]).unwrap();
        assert!(drain(&state, "a", |_| Err(io::Error::other("disk full"))).is_err());
        assert_eq!(take("a"), ["books/1.pdf", "books/2.pdf"]);
        assert!(take("a").is_empty());

        add(&state, "a", &["books/1.pdf".into()]).unwrap();
        assert!(take("b").is_empty());
        assert!(take("a").is_empty());

        // Damaged: dropped, and the next request is kept.
        fs::write(path(&state), b"{").unwrap();
        add(&state, "a", &["books/3.pdf".into()]).unwrap();
        assert_eq!(take("a"), ["books/3.pdf"]);

        add(&state, "a", &["books/1.pdf".into()]).unwrap();
        discard(&state);
        assert!(take("a").is_empty());
    }
}
