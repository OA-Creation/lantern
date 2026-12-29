use super::*;
use crate::sync::remote::testing::{DavServer, PASSWORD, USER};

fn account(url: &str) -> DriveAccount {
    DriveAccount { server_url: url.into(), username: USER.into(), plain_http_accepted: true }
}

fn said(result: AppResult<impl Sized>) -> String {
    result.err().expect("an error").to_string()
}

fn typed(url: &str, password: &str) -> Stored {
    Stored { account: account(url), password: password.into() }
}

fn saved(secrets: &Secrets) -> Option<(String, String)> {
    stored(secrets).unwrap().map(|s| (s.account.server_url, s.password))
}

#[tokio::test]
async fn connecting_looks_first_and_keeps_the_old_account_if_it_fails() {
    let (server, state) = (DavServer::start().await, LibraryDriveState::default());
    let secrets = Secrets::init_in_memory().unwrap();
    assert_eq!(said(connected(&secrets)), "LIBRARY_DRIVE_NOT_CONNECTED");
    connect(typed(&server.url(), PASSWORD), &secrets, &state).await.unwrap();
    let first = Some((server.url(), PASSWORD.to_string()));
    assert_eq!(saved(&secrets), first);
    assert!(server.requests().iter().all(|r| r.method == "PROPFIND"));

    let wrong = connect(typed(&server.url(), "wrong"), &secrets, &state).await;
    assert_eq!(said(wrong), "LIBRARY_DRIVE_AUTH");
    server.set_offline(true);
    let offline = connect(typed(&server.url(), "new"), &secrets, &state).await;
    assert_eq!(said(offline), "LIBRARY_DRIVE_OFFLINE");
    assert_eq!(saved(&secrets), first);

    // Not gone as long as the password may still be there.
    secrets.fail_next_delete_for_test();
    assert!(disconnect(&secrets, &state).is_err());
    assert_eq!(saved(&secrets), first);
    disconnect(&secrets, &state).unwrap();
    assert!(!secrets.has_stored_secret_metadata(ACCOUNT_KEY));
}

#[tokio::test]
async fn a_late_connection_does_not_undo_a_later_choice() {
    let (server, state) = (DavServer::start().await, LibraryDriveState::default());
    let secrets = Secrets::init_in_memory().unwrap();
    // On one thread the attempt runs up to its first wait, then the rest.
    let late = connect(typed(&server.url(), PASSWORD), &secrets, &state);
    let (late, gone) = tokio::join!(late, async { disconnect(&secrets, &state) });
    gone.unwrap();
    assert_eq!(said(late), "LIBRARY_DRIVE_SUPERSEDED");
    assert_eq!(saved(&secrets), None);

    let slow = state.begin_change();
    connect(typed(&server.url(), PASSWORD), &secrets, &state).await.unwrap();
    assert!(state.finish_change(slow, || panic!("saved a stale account")).is_err());
}

#[test]
fn the_account_is_in_the_secrets_file_only_and_a_reset_takes_it() {
    let root = tempfile::TempDir::new().unwrap();
    let dir = root.path().join("com.klaragraff.lantern-test");
    std::fs::create_dir_all(&dir).unwrap();
    let secrets = Secrets::init(&dir).unwrap();
    let value = serde_json::to_string(&typed("https://nas.example", "hidden")).unwrap();
    secrets.set(ACCOUNT_KEY, &value).unwrap();
    for entry in std::fs::read_dir(&dir).unwrap() {
        let name = entry.unwrap().file_name().into_string().unwrap();
        assert!(name.starts_with("secrets.db"), "{name}");
    }
    drop(secrets);
    crate::reset::request(&dir).unwrap();
    assert!(crate::reset::apply_pending(&dir).unwrap());
    assert_eq!(saved(&Secrets::init(&dir).unwrap()), None);
}

#[tokio::test]
async fn errors_are_codes_without_details() {
    let mut typed = account("http://nas.example/dav");
    typed.plain_http_accepted = false;
    assert_eq!(said(open_drive(&typed, "x")), "LIBRARY_DRIVE_PLAIN_HTTP");
    assert_eq!(said(open_drive(&account("nas"), "x")), "LIBRARY_DRIVE_CONFIG");
    assert_eq!(error_code(RemoteError::Auth).to_string(), "LIBRARY_DRIVE_AUTH");
    assert_eq!(error_code(RemoteError::Forbidden).to_string(), "LIBRARY_DRIVE_FORBIDDEN");
    let secret = RemoteError::Offline("https://cdn.example/x?sign=abc".into());
    assert_eq!(error_code(secret).to_string(), "LIBRARY_DRIVE_OFFLINE");
}

#[tokio::test]
async fn lists_folders_and_the_books_lantern_can_open() {
    let server = DavServer::start().await;
    for path in ["书/a.txt", "书/film.mkv", "书/深/b.EPUB"] {
        server.put_file(path, b"x");
    }
    let drive = open_drive(&account(&server.url()), PASSWORD).unwrap();
    for (folder, expected) in [
        ("", vec![("书", "书", true)]),
        ("书", vec![("a.txt", "书/a.txt", false), ("深", "书/深", true)]),
        ("书/深", vec![("b.EPUB", "书/深/b.EPUB", false)]),
    ] {
        let items = list_folder(&drive, folder).await.unwrap();
        let items = items.iter().map(|i| (i.name.as_str(), i.path.as_str(), i.is_dir));
        assert_eq!(items.collect::<Vec<_>>(), expected);
    }
    assert_eq!(said(list_folder(&drive, "gone").await), "LIBRARY_DRIVE_NOT_FOUND");
    assert_eq!(said(list_folder(&drive, "../x").await), "LIBRARY_DRIVE_PROTOCOL");
    let wrong = open_drive(&account(&server.url()), "wrong").unwrap();
    assert_eq!(said(list_folder(&wrong, "").await), "LIBRARY_DRIVE_AUTH");
}
