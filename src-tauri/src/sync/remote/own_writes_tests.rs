//! Own files on the drive that this device wrote itself must not be taken for
//! another install's work; a real other writer must still be noticed.

use std::fs;

use ulid::Ulid;

use super::relay::{write_heartbeat, RelayCandidate};
use super::testing::DavServer;
use super::tests::{remote, store, Device, A, B};
use super::transfer::{PassReport, Transfer};

fn ulid(n: u64) -> Ulid {
    Ulid::from_parts(1_700_000_000_000 + n, 0)
}

fn log(events: &[u64]) -> Vec<u8> {
    events.iter().map(|&n| format!("{{\"id\":\"{}\"}}\n", ulid(n))).collect::<String>().into_bytes()
}

fn snapshot_rel() -> String {
    format!("logs/{A}.snapshot.json")
}

fn snapshot(upto: u64, text: &str) -> Vec<u8> {
    format!("{{\"device\":\"{A}\",\"id\":\"{}\",\"text\":\"{text}\"}}", ulid(upto)).into_bytes()
}

/// The app starts again: same folders, same record.
fn restart(device: &mut Device, server: &DavServer) {
    device.transfer = Transfer::new(store(server), device.transfer.config().clone());
}

/// Sync turned off and on again with the same account: the record goes, and a
/// new snapshot of the library and an empty log are written.
fn reconnect(device: &mut Device, server: &DavServer, upto: u64) {
    fs::remove_file(&device.transfer.config().state_path).unwrap();
    device.write(&snapshot_rel(), &snapshot(upto, "reconnected"));
    device.write(&device.log_rel(), b"");
    restart(device, server);
}

async fn synced(server: &DavServer) -> Device {
    let mut a = Device::new(server, A, true);
    a.write(&snapshot_rel(), &snapshot(1, "first"));
    a.write(&a.log_rel(), &log(&[2, 3]));
    pass(&mut a).await;
    a
}

async fn pass(device: &mut Device) -> PassReport {
    device.transfer.run_pass().await.unwrap()
}

/// Two quiet passes, then a new event that must arrive.
async fn keeps_syncing(a: &mut Device, server: &DavServer) {
    for _ in 0..2 {
        assert_eq!(pass(a).await.own_conflict, None);
    }
    let mut grown = a.read(&a.log_rel()).unwrap();
    grown.extend(log(&[50]));
    a.write(&a.log_rel(), &grown);
    assert_eq!(pass(a).await.own_conflict, None);
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), grown);
    assert_eq!(server.file(&remote(&snapshot_rel())), a.read(&snapshot_rel()));
}

#[tokio::test]
async fn an_emptied_log_does_not_stop_uploads() {
    let server = DavServer::start().await;
    let mut a = synced(&server).await;
    a.write(&snapshot_rel(), &snapshot(3, "compacted"));
    a.write(&a.log_rel(), b"");
    keeps_syncing(&mut a, &server).await;
}

/// The snapshot of a compaction arrived, then the app closed; also how a
/// device that an earlier version left paused looks after the update.
#[tokio::test]
async fn a_compaction_sent_only_in_part_is_finished_after_a_restart() {
    for log_now in [log(&[]), log(&[4])] {
        let server = DavServer::start().await;
        let mut a = synced(&server).await;
        let before = a.read(&a.log_rel()).unwrap();
        let record = fs::read(&a.transfer.config().state_path).unwrap();
        a.write(&snapshot_rel(), &snapshot(3, "compacted"));
        a.write(&a.log_rel(), b"");
        pass(&mut a).await;
        // Put the log's part of the record back to before the compaction.
        let path = a.transfer.config().state_path.clone();
        let old: serde_json::Value = serde_json::from_slice(&record).unwrap();
        let mut now: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        now["synced"][a.log_rel()] = old["synced"][a.log_rel()].clone();
        fs::write(&path, serde_json::to_vec(&now).unwrap()).unwrap();
        fs::remove_file(super::own_writes::path(path.parent().unwrap())).unwrap();
        assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), before);
        a.write(&a.log_rel(), &log_now);
        restart(&mut a, &server);
        keeps_syncing(&mut a, &server).await;
    }
}

#[tokio::test]
async fn reconnecting_the_same_account_does_not_stop_uploads() {
    let server = DavServer::start().await;
    let mut a = synced(&server).await;
    reconnect(&mut a, &server, 10);
    keeps_syncing(&mut a, &server).await;
}

/// Uploaded by a version that did not note what it wrote: noted from the
/// record by the first pass after the update.
#[tokio::test]
async fn copies_from_before_the_note_are_known_after_one_pass() {
    let server = DavServer::start().await;
    let mut a = synced(&server).await;
    fs::remove_file(super::own_writes::path(a.transfer.config().state_path.parent().unwrap())).unwrap();
    restart(&mut a, &server);
    pass(&mut a).await;
    reconnect(&mut a, &server, 10);
    keeps_syncing(&mut a, &server).await;
}

/// The upload arrived but was never recorded, and the file changed since.
#[tokio::test]
async fn an_upload_that_was_not_recorded_is_recognised() {
    let server = DavServer::start().await;
    let mut a = synced(&server).await;
    let manifest = format!("devices/{A}.json");
    a.write(&manifest, b"{\"last_seen\":1}");
    restart(&mut a, &server);
    pass(&mut a).await;
    let record = fs::read(&a.transfer.config().state_path).unwrap();
    a.write(&snapshot_rel(), &snapshot(4, "sent"));
    a.write(&manifest, b"{\"last_seen\":2}");
    restart(&mut a, &server);
    pass(&mut a).await;
    assert_eq!(server.file(&remote(&manifest)).unwrap(), b"{\"last_seen\":2}");

    fs::write(&a.transfer.config().state_path, record).unwrap();
    a.write(&snapshot_rel(), &snapshot(5, "changed since"));
    a.write(&manifest, b"{\"last_seen\":3}");
    restart(&mut a, &server);
    keeps_syncing(&mut a, &server).await;
    assert_eq!(server.file(&remote(&manifest)).unwrap(), b"{\"last_seen\":3}");
}

/// A channel switch: what is on the drive was written by a relay. The app
/// closes before the first pass gets through.
#[tokio::test]
async fn a_take_over_survives_a_restart() {
    let server = DavServer::start().await;
    server.put_file(&remote(&snapshot_rel()), &snapshot(1, "relayed"));
    server.put_file(&remote(&format!("logs/{A}.jsonl")), &log(&[2]));
    let mut a = Device::new(&server, A, true);
    a.write(&snapshot_rel(), &snapshot(5, "switched"));
    a.write(&a.log_rel(), b"");
    a.transfer.take_over_on_first_pass();
    restart(&mut a, &server);
    keeps_syncing(&mut a, &server).await;

    // Once done it is over: a later stranger is noticed.
    server.put_file(&remote(&a.log_rel()), &log(&[60]));
    restart(&mut a, &server);
    assert!(pass(&mut a).await.own_conflict.is_some());
}

#[tokio::test]
async fn this_devices_copy_holds_while_the_log_is_empty() {
    let server = DavServer::start().await;
    let mut a = synced(&server).await;
    server.put_file(&remote(&a.log_rel()), &log(&[2, 9]));
    a.write(&snapshot_rel(), &snapshot(3, "compacted"));
    a.write(&a.log_rel(), b"");
    assert!(pass(&mut a).await.own_conflict.is_some());
    a.transfer.take_over_own_files().unwrap();
    keeps_syncing(&mut a, &server).await;
}

/// Another install with the same identity wrote while this one was off; its
/// events may even be older than this device's new snapshot.
#[tokio::test]
async fn another_writer_is_still_noticed_after_reconnecting() {
    for (rel, bytes) in [(snapshot_rel(), snapshot(4, "theirs")), (format!("logs/{A}.jsonl"), log(&[2, 3, 4]))] {
        let server = DavServer::start().await;
        let mut a = synced(&server).await;
        server.put_file(&remote(&rel), &bytes);
        reconnect(&mut a, &server, 10);
        assert_eq!(pass(&mut a).await.own_conflict.as_deref(), Some(rel.as_str()));
        assert_eq!(server.file(&remote(&rel)).unwrap(), bytes, "not overwritten");
    }
}

/// An old copy of the app folder comes back: its note knows only what it had
/// written by then.
#[tokio::test]
async fn an_old_backup_of_the_app_folder_is_noticed() {
    let server = DavServer::start().await;
    let mut a = synced(&server).await;
    let local = a.transfer.config().state_path.parent().unwrap().to_path_buf();
    let note = fs::read(super::own_writes::path(&local)).unwrap();
    let record = fs::read(&a.transfer.config().state_path).unwrap();
    a.write(&snapshot_rel(), &snapshot(20, "newer"));
    a.write(&a.log_rel(), &log(&[21]));
    pass(&mut a).await;

    fs::write(super::own_writes::path(&local), note).unwrap();
    fs::write(&a.transfer.config().state_path, record).unwrap();
    a.write(&snapshot_rel(), &snapshot(1, "first"));
    a.write(&a.log_rel(), &log(&[2, 3]));
    restart(&mut a, &server);
    assert!(pass(&mut a).await.own_conflict.is_some());
    assert_eq!(server.file(&remote(&snapshot_rel())).unwrap(), snapshot(20, "newer"));
}

/// The folder was reset but the note stayed: the history on the drive is this
/// device's own, and the fresh log still must not replace it.
#[tokio::test]
async fn a_reset_folder_does_not_replace_noted_history() {
    let server = DavServer::start().await;
    let mut a = synced(&server).await;
    fs::remove_dir_all(&a.data).unwrap();
    a.write(&a.log_rel(), b"");
    assert!(pass(&mut a).await.own_conflict.is_some());
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), log(&[2, 3]));
}

/// Another install writes between this pass's listing and its upload.
#[tokio::test]
async fn another_writer_during_the_pass_is_noticed() {
    for (rel, bytes) in [(snapshot_rel(), snapshot(4, "theirs")), (format!("logs/{A}.jsonl"), log(&[1, 2]))] {
        let server = DavServer::start().await;
        let mut a = synced(&server).await;
        if rel == snapshot_rel() {
            a.write(&rel, &snapshot(3, "compacted"));
        } else {
            // Their events are older than this device's snapshot.
            a.write(&snapshot_rel(), &snapshot(3, "compacted"));
            a.write(&rel, b"");
            pass(&mut a).await;
            a.write(&rel, &log(&[5]));
        }
        server.write_before_next_put(&remote(&rel), &bytes);
        assert_eq!(pass(&mut a).await.own_conflict.as_deref(), Some(rel.as_str()));
        assert_eq!(server.file(&remote(&rel)).unwrap(), bytes, "not overwritten");
    }
}

/// A take-over ends with each own file, not with the pass: books that keep
/// failing do not leave it open for a later stranger.
#[tokio::test]
async fn a_take_over_ends_once_the_own_files_are_sent() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    server.put_file(&remote(&a.log_rel()), &log(&[2]));
    a.write(&snapshot_rel(), &snapshot(5, "switched"));
    a.write(&a.log_rel(), &log(&[6]));
    a.write("books/b_00000000.epub", b"book");
    a.transfer.take_over_on_first_pass();
    server.reject_puts("b_00000000", Some(507));
    a.transfer.run_pass().await.unwrap_err();
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), log(&[6]));

    server.put_file(&remote(&a.log_rel()), &log(&[2, 9]));
    restart(&mut a, &server);
    a.transfer.run_pass().await.unwrap_err();
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), log(&[2, 9]), "not overwritten");
}

/// A file the server would not take stays in the take-over.
#[tokio::test]
async fn a_take_over_waits_for_a_file_that_failed() {
    let server = DavServer::start().await;
    server.put_file(&remote(&snapshot_rel()), &snapshot(1, "relayed"));
    server.put_file(&remote(&format!("logs/{A}.jsonl")), &log(&[2]));
    let mut a = Device::new(&server, A, true);
    a.write(&snapshot_rel(), &snapshot(5, "switched"));
    a.write(&a.log_rel(), b"");
    a.transfer.take_over_on_first_pass();
    server.reject_puts("snapshot", Some(500));
    assert_eq!(pass(&mut a).await.failed.len(), 1);
    server.reject_puts("snapshot", None);
    restart(&mut a, &server);
    a.transfer.retry_failed().unwrap();
    keeps_syncing(&mut a, &server).await;
}

/// A channel switch onto a drive without a log of this device, while the own
/// log is empty: there is nothing to replace, so that is over at once.
#[tokio::test]
async fn a_take_over_with_no_log_on_either_side_is_over() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(&snapshot_rel(), &snapshot(5, "switched"));
    a.write(&a.log_rel(), b"");
    a.transfer.take_over_on_first_pass();
    pass(&mut a).await;

    let theirs = log(&[9]);
    server.put_file(&remote(&a.log_rel()), &theirs);
    a.write(&a.log_rel(), &log(&[10]));
    restart(&mut a, &server);
    assert!(pass(&mut a).await.own_conflict.is_some());
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), theirs, "not overwritten");
}

/// The same on a device that stands by while another relays: one pass for its
/// own files, then it leaves the drive alone.
#[tokio::test]
async fn a_standby_device_with_an_empty_log_goes_quiet_after_one_pass() {
    let server = DavServer::start().await;
    let mut a = Device::relay(&server, A, "ios");
    let other = RelayCandidate {
        device_uuid: B.into(),
        name: "Mac".into(),
        platform: "macos".into(),
        last_seen: crate::time::now_ms(),
        active: true,
    };
    write_heartbeat(&a.data, &other).unwrap();
    a.write(&snapshot_rel(), &snapshot(5, "switched"));
    a.write(&a.log_rel(), b"");
    a.transfer.take_over_on_first_pass();
    assert_eq!(pass(&mut a).await.uploaded, vec![snapshot_rel()]);
    server.clear_requests();
    pass(&mut a).await;
    assert!(server.requests().is_empty(), "{:?}", server.requests());
}
