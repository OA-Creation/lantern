//! Adding a book from a WebDAV drive the user keeps books on.
//!
//! Apart from sync in everything but the protocol: its own account
//! ([`ACCOUNT_KEY`]), and it never writes to the drive ([`LibraryDrive`]). The
//! account, address and password together, is one value in `secrets.db`:
//! never synced or backed up, replaced and removed in one step, and wiped by a
//! reset with the rest of the data folder.

use std::path::Path;
use std::sync::{Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use tauri::State;

use super::books::is_importable_book_path;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;
use crate::sync::remote::library::LibraryDrive;
use crate::sync::remote::store::RemoteError;

const ACCOUNT_KEY: &str = "library_drive.account";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DriveAccount {
    pub server_url: String,
    pub username: String,
    /// The user was told that `http://` sends everything unencrypted.
    pub plain_http_accepted: bool,
}

/// What [`ACCOUNT_KEY`] holds. No `Debug`: it has the password.
#[derive(Serialize, Deserialize)]
struct Stored {
    account: DriveAccount,
    password: String,
}

/// Counts changes to the account, so that a connection attempt that comes
/// back after a later one, or after a disconnect, saves nothing.
#[derive(Default)]
pub struct LibraryDriveState(Mutex<u64>);

impl LibraryDriveState {
    fn begin_change(&self) -> u64 {
        let mut changes = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        *changes += 1;
        *changes
    }

    /// Run `save` unless another change began after `change`.
    fn finish_change(&self, change: u64, save: impl FnOnce() -> AppResult<()>) -> AppResult<()> {
        let changes = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if *changes != change {
            return Err(code("superseded"));
        }
        save()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DriveItem {
    pub name: String,
    /// What `library_drive_list` takes.
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: Option<String>,
}

/// `LIBRARY_DRIVE_…`: what the screen turns into a sentence. It never carries
/// an address, a path or the server's words.
fn code(what: &str) -> AppError {
    AppError::Other(format!("LIBRARY_DRIVE_{}", what.to_uppercase()))
}

fn error_code(error: RemoteError) -> AppError {
    match error {
        RemoteError::Forbidden => code("forbidden"),
        error => code(error.code()),
    }
}

fn stored(secrets: &Secrets) -> AppResult<Option<Stored>> {
    Ok(secrets.get(ACCOUNT_KEY)?.and_then(|value| serde_json::from_str(&value).ok()))
}

fn open_drive(account: &DriveAccount, password: &str) -> AppResult<LibraryDrive> {
    let plain = account.server_url.to_ascii_lowercase().starts_with("http://");
    LibraryDrive::new(&account.server_url, &account.username, password, account.plain_http_accepted)
        .map_err(|error| match error {
            // Perhaps only the user's word is missing; the address is looked at
            // again once it is given.
            RemoteError::Config(_) if plain && !account.plain_http_accepted => code("plain_http"),
            error => error_code(error),
        })
}

fn connected(secrets: &Secrets) -> AppResult<(DriveAccount, LibraryDrive)> {
    let Stored { account, password } = stored(secrets)?.ok_or_else(|| code("not_connected"))?;
    let drive = open_drive(&account, &password)?;
    Ok((account, drive))
}

/// The connected drive, without its password.
#[tauri::command]
pub fn library_drive_status(secrets: State<'_, Secrets>) -> AppResult<Option<DriveAccount>> {
    Ok(stored(&secrets)?.map(|stored| stored.account))
}

/// Look at the address and, only if that works, remember the account in place
/// of the one before.
#[tauri::command]
pub async fn library_drive_connect(
    server_url: String,
    username: String,
    password: String,
    plain_http_accepted: bool,
    secrets: State<'_, Secrets>,
    state: State<'_, LibraryDriveState>,
) -> AppResult<()> {
    let account = DriveAccount {
        server_url: server_url.trim().to_string(),
        username: username.trim().to_string(),
        plain_http_accepted,
    };
    connect(Stored { account, password }, &secrets, &state).await
}

async fn connect(new: Stored, secrets: &Secrets, state: &LibraryDriveState) -> AppResult<()> {
    let change = state.begin_change();
    open_drive(&new.account, &new.password)?.list("").await.map_err(error_code)?;
    let value = serde_json::to_string(&new).map_err(|_| code("config"))?;
    state.finish_change(change, || secrets.set(ACCOUNT_KEY, &value))
}

/// Also stops a connection attempt under way from being saved.
#[tauri::command]
pub fn library_drive_disconnect(
    secrets: State<'_, Secrets>,
    state: State<'_, LibraryDriveState>,
) -> AppResult<()> {
    disconnect(&secrets, &state)
}

fn disconnect(secrets: &Secrets, state: &LibraryDriveState) -> AppResult<()> {
    let change = state.begin_change();
    state.finish_change(change, || secrets.delete(ACCOUNT_KEY))
}

/// The folders and the books Lantern can open directly inside `folder`
/// (`""` is the address itself).
#[tauri::command]
pub async fn library_drive_list(
    folder: String,
    secrets: State<'_, Secrets>,
) -> AppResult<Vec<DriveItem>> {
    let (_, drive) = connected(&secrets)?;
    list_folder(&drive, &folder).await
}

async fn list_folder(drive: &LibraryDrive, folder: &str) -> AppResult<Vec<DriveItem>> {
    let entries = drive.list(folder).await.map_err(error_code)?;
    let mut items = Vec::new();
    for entry in entries {
        let file = entry.file;
        if !entry.is_dir && !is_importable_book_path(Path::new(&file.name)) {
            continue;
        }
        let path =
            if folder.is_empty() { file.name.clone() } else { format!("{folder}/{}", file.name) };
        items.push(DriveItem {
            path,
            is_dir: entry.is_dir,
            size: file.size,
            modified: file.modified,
            name: file.name,
        });
    }
    Ok(items)
}

#[cfg(test)]
#[path = "library_drive_tests.rs"]
mod tests;
