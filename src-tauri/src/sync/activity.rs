//! One answer to "is this library syncing, and how did the last sync go",
//! for every page (`docs/impls` sync-progress plan 2, part A).
//!
//! The state is a small in-memory record; nothing here touches the sync
//! folder, the event format or the transfer rules. Writers update it and
//! emit [`EVENT`] with the whole snapshot; pages that open later read it
//! with the `sync_activity` command. The lock is held only to copy a few
//! fields, never across I/O, so a tick or a pass is not slowed by it.

use std::sync::Mutex;

use serde::Serialize;

/// Sent with the whole [`Snapshot`] whenever it changes.
pub const EVENT: &str = "sync-activity";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// Nothing known yet (sync just started, or off).
    Idle,
    Syncing,
    Ok,
    Failed,
}

/// The steps of one "sync now", in the order they run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    /// Write this device's changes into the sync folder.
    Collect,
    /// Carry the folder to and from the cloud drive.
    Drive,
    /// Apply other devices' changes to the library.
    Merge,
}

/// Which part failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
    /// The sync folder itself (iCloud, or the local folder the drive
    /// carries).
    Folder,
    Drive,
}

/// Last result of one channel.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ChannelLine {
    pub last_ok_ms: Option<i64>,
    pub error_code: Option<String>,
    pub bytes_up: u64,
    pub bytes_down: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Snapshot {
    pub state: State,
    /// The step under way, while syncing.
    pub phase: Option<Phase>,
    /// The steps this run goes through (the drive step only with a drive).
    pub phases: Vec<Phase>,
    /// This run (or the last one): changes this device sent out.
    pub sent: usize,
    /// Changes from other devices applied here.
    pub received: usize,
    /// Files moved to and from the drive.
    pub files_up: usize,
    pub files_down: usize,
    pub bytes_up: u64,
    pub bytes_down: u64,
    pub error_code: Option<String>,
    pub error_channel: Option<Channel>,
    /// The last time everything finished without error (unix millis).
    pub last_ok_ms: Option<i64>,
    pub started_ms: Option<i64>,
    pub folder: ChannelLine,
    pub drive: ChannelLine,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            state: State::Idle,
            phase: None,
            phases: Vec::new(),
            sent: 0,
            received: 0,
            files_up: 0,
            files_down: 0,
            bytes_up: 0,
            bytes_down: 0,
            error_code: None,
            error_channel: None,
            last_ok_ms: None,
            started_ms: None,
            folder: ChannelLine::default(),
            drive: ChannelLine::default(),
        }
    }
}

/// App state. `generation` numbers each manual run, so a stopped run does
/// not overwrite what came after it.
#[derive(Default)]
pub struct SyncActivity {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    snapshot: Snapshot,
    /// A manual run is under way.
    running: bool,
    generation: u64,
}

impl SyncActivity {
    pub fn snapshot(&self) -> Snapshot {
        self.lock().snapshot.clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Start a manual run. `None` when one is already under way: the
    /// caller leaves it alone (one run at a time).
    pub fn begin(&self, phases: Vec<Phase>, now_ms: i64) -> Option<(u64, Snapshot)> {
        let mut inner = self.lock();
        if inner.running {
            return None;
        }
        inner.running = true;
        inner.generation += 1;
        let s = &mut inner.snapshot;
        s.state = State::Syncing;
        s.phase = phases.first().copied();
        s.phases = phases;
        s.sent = 0;
        s.received = 0;
        s.files_up = 0;
        s.files_down = 0;
        s.bytes_up = 0;
        s.bytes_down = 0;
        s.error_code = None;
        s.error_channel = None;
        s.started_ms = Some(now_ms);
        Some((inner.generation, inner.snapshot.clone()))
    }

    /// Update the run `generation`, if it is still the current one.
    pub fn update(&self, generation: u64, f: impl FnOnce(&mut Snapshot)) -> Option<Snapshot> {
        let mut inner = self.lock();
        if !inner.running || inner.generation != generation {
            return None;
        }
        f(&mut inner.snapshot);
        Some(inner.snapshot.clone())
    }

    /// End the run `generation`: `Ok` or the failure. Ignored when the run
    /// was stopped meanwhile.
    pub fn finish(
        &self,
        generation: u64,
        result: Result<(), (Channel, String)>,
        now_ms: i64,
    ) -> Option<Snapshot> {
        let mut inner = self.lock();
        if !inner.running || inner.generation != generation {
            return None;
        }
        inner.running = false;
        let s = &mut inner.snapshot;
        s.phase = None;
        match result {
            Ok(()) => {
                s.state = State::Ok;
                s.last_ok_ms = Some(now_ms);
            }
            Err((channel, code)) => {
                s.state = State::Failed;
                s.error_channel = Some(channel);
                s.error_code = Some(code);
            }
        }
        Some(inner.snapshot.clone())
    }

    /// The person pressed stop: the run is dropped and the state goes back
    /// to what the last finished sync said.
    pub fn cancel(&self) -> Option<Snapshot> {
        let mut inner = self.lock();
        if !inner.running {
            return None;
        }
        inner.running = false;
        inner.generation += 1;
        let s = &mut inner.snapshot;
        s.phase = None;
        s.state = if s.folder.error_code.is_some() || s.drive.error_code.is_some() {
            State::Failed
        } else if s.last_ok_ms.is_some() {
            State::Ok
        } else {
            State::Idle
        };
        Some(inner.snapshot.clone())
    }

    /// A tick of the sync folder ended (manual or the watcher's).
    pub fn note_folder(&self, result: Result<(), String>, now_ms: i64) -> Snapshot {
        self.note(Channel::Folder, result, 0, 0, now_ms)
    }

    /// A drive pass ended (manual or on the runner's own clock).
    pub fn note_drive(&self, result: Result<(u64, u64), String>, now_ms: i64) -> Snapshot {
        let (up, down) = result.as_ref().copied().unwrap_or((0, 0));
        self.note(Channel::Drive, result.map(|_| ()), up, down, now_ms)
    }

    fn note(
        &self,
        channel: Channel,
        result: Result<(), String>,
        bytes_up: u64,
        bytes_down: u64,
        now_ms: i64,
    ) -> Snapshot {
        let mut inner = self.lock();
        let running = inner.running;
        let s = &mut inner.snapshot;
        let line = match channel {
            Channel::Folder => &mut s.folder,
            Channel::Drive => &mut s.drive,
        };
        match &result {
            Ok(()) => {
                line.last_ok_ms = Some(now_ms);
                line.error_code = None;
                if channel == Channel::Drive {
                    line.bytes_up = bytes_up;
                    line.bytes_down = bytes_down;
                }
            }
            Err(code) => line.error_code = Some(code.clone()),
        }
        // Between manual runs the overall state follows the background
        // work: a failure shows, and the next success clears it.
        if !running {
            match result {
                Ok(()) => {
                    let other_failed = match channel {
                        Channel::Folder => s.drive.error_code.is_some(),
                        Channel::Drive => s.folder.error_code.is_some(),
                    };
                    if !other_failed {
                        s.state = State::Ok;
                        s.last_ok_ms = Some(now_ms);
                        s.error_code = None;
                        s.error_channel = None;
                    }
                }
                Err(code) => {
                    s.state = State::Failed;
                    s.error_channel = Some(channel);
                    s.error_code = Some(code);
                }
            }
        }
        inner.snapshot.clone()
    }
}

/// A short code for a failed tick, never its details (they can hold paths).
pub fn folder_error_code(error: &crate::error::AppError) -> String {
    use crate::error::AppError;
    match error {
        AppError::Io(_) => "local_io".into(),
        AppError::Db(_) => "database".into(),
        AppError::Other(text)
            if !text.is_empty()
                && text.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_') =>
        {
            text.to_ascii_lowercase()
        }
        _ => "folder".into(),
    }
}

/// Emit the snapshot to every window. Best effort.
pub fn emit<R: tauri::Runtime>(app: &tauri::AppHandle<R>, snapshot: &Snapshot) {
    let _ = tauri::Emitter::emit(app, EVENT, snapshot);
}

/// Record a folder tick from anywhere that has an app handle.
pub fn note_folder_tick<R: tauri::Runtime>(app: &tauri::AppHandle<R>, result: Result<(), String>) {
    use tauri::Manager;
    if let Some(state) = app.try_state::<SyncActivity>() {
        let snapshot = state.note_folder(result, crate::time::now_ms());
        emit(app, &snapshot);
    }
}

/// Record a drive pass from anywhere that has an app handle.
pub fn note_drive_pass<R: tauri::Runtime>(app: &tauri::AppHandle<R>, result: Result<(u64, u64), String>) {
    use tauri::Manager;
    if let Some(state) = app.try_state::<SyncActivity>() {
        let snapshot = state.note_drive(result, crate::time::now_ms());
        emit(app, &snapshot);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_goes_through_its_phases_and_ends_ok() {
        let a = SyncActivity::default();
        let (g, s) = a.begin(vec![Phase::Collect, Phase::Drive, Phase::Merge], 1).unwrap();
        assert_eq!(s.state, State::Syncing);
        assert_eq!(s.phase, Some(Phase::Collect));
        let s = a.update(g, |s| s.phase = Some(Phase::Drive)).unwrap();
        assert_eq!(s.phase, Some(Phase::Drive));
        let s = a.finish(g, Ok(()), 9).unwrap();
        assert_eq!(s.state, State::Ok);
        assert_eq!(s.phase, None);
        assert_eq!(s.last_ok_ms, Some(9));
    }

    #[test]
    fn error_codes_never_carry_details() {
        use crate::error::AppError;
        assert_eq!(folder_error_code(&AppError::Other("/Users/x/secret".into())), "folder");
        assert_eq!(folder_error_code(&AppError::Other("SYNC_FOLDER_NOT_CONFIGURED".into())), "sync_folder_not_configured");
        assert_eq!(folder_error_code(&AppError::Io(std::io::Error::other("/p"))), "local_io");
    }

    #[test]
    fn one_run_at_a_time() {
        let a = SyncActivity::default();
        assert!(a.begin(vec![Phase::Merge], 1).is_some());
        assert!(a.begin(vec![Phase::Merge], 2).is_none());
    }

    #[test]
    fn a_failure_keeps_its_code_and_channel() {
        let a = SyncActivity::default();
        let (g, _) = a.begin(vec![Phase::Drive], 1).unwrap();
        let s = a.finish(g, Err((Channel::Drive, "offline".into())), 2).unwrap();
        assert_eq!(s.state, State::Failed);
        assert_eq!(s.error_code.as_deref(), Some("offline"));
        assert_eq!(s.error_channel, Some(Channel::Drive));
        assert_eq!(s.last_ok_ms, None);
    }

    #[test]
    fn a_stopped_run_cannot_write_afterwards() {
        let a = SyncActivity::default();
        let (g, _) = a.begin(vec![Phase::Merge], 1).unwrap();
        let s = a.cancel().unwrap();
        assert_eq!(s.state, State::Idle);
        assert!(a.update(g, |s| s.sent = 5).is_none());
        assert!(a.finish(g, Ok(()), 3).is_none());
        assert_eq!(a.snapshot().sent, 0);
        // And a new run can start.
        assert!(a.begin(vec![Phase::Merge], 4).is_some());
    }

    #[test]
    fn background_results_set_the_state_between_runs() {
        let a = SyncActivity::default();
        let s = a.note_drive(Err("auth".into()), 1);
        assert_eq!(s.state, State::Failed);
        // The folder doing fine does not hide the drive's failure.
        let s = a.note_folder(Ok(()), 2);
        assert_eq!(s.state, State::Failed);
        let s = a.note_drive(Ok((10, 20)), 3);
        assert_eq!(s.state, State::Ok);
        assert_eq!(s.last_ok_ms, Some(3));
        assert_eq!((s.drive.bytes_up, s.drive.bytes_down), (10, 20));
    }

    #[test]
    fn background_results_do_not_end_a_manual_run() {
        let a = SyncActivity::default();
        a.begin(vec![Phase::Collect, Phase::Drive, Phase::Merge], 1).unwrap();
        let s = a.note_drive(Err("offline".into()), 2);
        assert_eq!(s.state, State::Syncing);
        assert_eq!(s.drive.error_code.as_deref(), Some("offline"));
    }
}
