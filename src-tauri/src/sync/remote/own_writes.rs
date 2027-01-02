//! What this device has written to the drive under its own names: for each of
//! its files, the SHA-256 of the copy last known to have arrived and of every
//! copy sent since whose arrival was never recorded.
//!
//! The transfer record (`state.rs`) goes away when sync is turned off, and a
//! crash can come between an upload and its entry there. Without this file the
//! own copy then found on the drive looks like another install's work. A hash
//! is noted *before* its upload starts, so whatever arrives is known.
//!
//! Only for recognising the library that wrote those copies: it lives in the
//! local app folder, goes with 重置全部数据, and is removed when a backup
//! replaces the library (`crate::restore`), since an older library must not
//! overwrite newer history unasked. Losing it is safe: the user is asked.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

const FILE_NAME: &str = "remote-sync-own-writes.json";
/// Unconfirmed copies remembered per file; the oldest go first.
const MAX_SENT: usize = 32;

#[derive(Debug, Default, Serialize, Deserialize)]
struct Written {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    arrived: Option<String>,
    #[serde(default)]
    sent: Vec<String>,
}

pub struct OwnWrites {
    path: PathBuf,
    account: String,
    /// Account key, then relative path.
    accounts: BTreeMap<String, BTreeMap<String, Written>>,
}

pub fn path(local_dir: &Path) -> PathBuf {
    local_dir.join(FILE_NAME)
}

impl OwnWrites {
    pub fn load(path: PathBuf, account: &str) -> OwnWrites {
        let accounts = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        OwnWrites { path, account: account.to_string(), accounts }
    }

    fn written(&self, rel: &str) -> Option<&Written> {
        self.accounts.get(&self.account)?.get(rel)
    }

    /// Whether this device wrote a copy of `rel` with this hash.
    pub fn wrote(&self, rel: &str, sha256: &str) -> bool {
        self.written(rel)
            .is_some_and(|w| w.arrived.as_deref() == Some(sha256) || w.sent.iter().any(|s| s == sha256))
    }

    pub fn knows(&self, rel: &str) -> bool {
        self.written(rel).is_some_and(|w| w.arrived.is_some())
    }

    /// About to send a copy.
    pub fn sending(&mut self, rel: &str, sha256: &str) -> std::io::Result<()> {
        if self.wrote(rel, sha256) {
            return Ok(());
        }
        let sent = &mut self.entry(rel).sent;
        sent.push(sha256.to_string());
        if sent.len() > MAX_SENT {
            sent.remove(0);
        }
        self.save()
    }

    /// That copy is on the drive; earlier ones are not any more.
    pub fn arrived(&mut self, rel: &str, sha256: &str) -> std::io::Result<()> {
        *self.entry(rel) = Written { arrived: Some(sha256.to_string()), sent: Vec::new() };
        self.save()
    }

    fn entry(&mut self, rel: &str) -> &mut Written {
        self.accounts
            .entry(self.account.clone())
            .or_default()
            .entry(rel.to_string())
            .or_default()
    }

    fn save(&self) -> std::io::Result<()> {
        let dir = self.path.parent().unwrap_or(Path::new("."));
        fs::create_dir_all(dir)?;
        let mut temp = tempfile::NamedTempFile::new_in(dir)?;
        temp.write_all(&serde_json::to_vec(&self.accounts).map_err(std::io::Error::other)?)?;
        temp.persist(&self.path).map_err(|e| e.error)?;
        Ok(())
    }
}
