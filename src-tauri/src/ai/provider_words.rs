//! What a service said when it turned a settings request down, in its own
//! words.
//!
//! The error that travels through the router never carries the provider's
//! free text — a rejected reader request can quote the prompt (a passage of
//! the book, a question) back. Two settings actions are the exception: the
//! connection test sends "Reply with OK." and the model list sends nothing at
//! all, so there is nothing of the reader's in what comes back, and the words
//! are the fastest way for the reader to see what is wrong ("`temperature` is
//! deprecated for this model", "Incorrect API key provided").
//!
//! So the words are caught on the side, only while one of those two actions
//! runs: `capture` opens a task-local slot, `http_status_error_from_body`
//! fills it, and nothing else ever reads it. They are shown in settings and
//! never written to `lantern.db`, the log, or the sync folder.

use std::cell::RefCell;
use std::future::Future;

/// The longest message kept, in characters.
const MAX_MESSAGE_CHARS: usize = 300;

/// One rejection, as the service phrased it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProviderWords {
    pub status: u16,
    /// The service's own message, with anything shaped like a key taken out
    /// and cut to `MAX_MESSAGE_CHARS`. `None` when the body had no text worth
    /// showing (an HTML error page, an empty body).
    pub message: Option<String>,
    /// The request field the service blamed, when it named one: the same
    /// reading as the `param=` on the error (`ai::rejected_field`).
    pub parameter: Option<String>,
}

tokio::task_local! {
    static CAUGHT: RefCell<Option<ProviderWords>>;
}

/// Run `future` and return, beside its output, the last rejection a service
/// sent while it ran. A request retried after a rejection (a refused effort
/// level, say) keeps only the last one, which is the one that decided.
///
/// Scopes nest: what an inner `capture` caught is passed out to the one
/// around it too, so a connection test still hears a refusal that the
/// effort-level retry inside it read first.
pub async fn capture<F: Future>(future: F) -> (F::Output, Option<ProviderWords>) {
    let (output, words) = CAUGHT
        .scope(RefCell::new(None), async move {
            let output = future.await;
            let words = CAUGHT.with(|cell| cell.borrow_mut().take());
            (output, words)
        })
        .await;
    if let Some(words) = words.as_ref() {
        let _ = CAUGHT.try_with(|cell| *cell.borrow_mut() = Some(words.clone()));
    }
    (output, words)
}

/// Called for every failed response. Does nothing outside `capture`.
pub(crate) fn note(status: u16, body: &[u8]) {
    let _ = CAUGHT.try_with(|cell| {
        *cell.borrow_mut() = Some(read(status, body));
    });
}

fn read(status: u16, body: &[u8]) -> ProviderWords {
    let parsed = serde_json::from_slice::<serde_json::Value>(body).ok();
    let (message, parameter) = match parsed.as_ref() {
        Some(value) => {
            // Gemini's OpenAI-compatible endpoint wraps its error in a list.
            let value = value
                .as_array()
                .and_then(|list| list.first())
                .unwrap_or(value);
            let error = value.get("error").unwrap_or(value);
            let message = error
                .get("message")
                .or_else(|| value.get("message"))
                .or_else(|| value.get("detail"))
                .and_then(serde_json::Value::as_str)
                .or_else(|| error.as_str())
                .map(str::to_string);
            let parameter = crate::ai::rejected_field(value);
            (message, parameter)
        }
        None => (plain_text(body), None),
    };
    let message = message
        .map(|text| redact(&text))
        .filter(|text| !text.is_empty());
    ProviderWords {
        status,
        message,
        parameter,
    }
}

/// A body that is not JSON: plain text is kept, an HTML page is not — its
/// first 300 characters are markup, not a reason.
fn plain_text(body: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(body);
    let text = text.trim();
    if text.is_empty() || text.starts_with('<') {
        return None;
    }
    Some(text.to_string())
}

/// Collapse whitespace, take out anything shaped like a key or token, cut to
/// length. A service sometimes echoes the key it refused ("Incorrect API key
/// provided: sk-abc…"); usually masked, not always.
pub fn redact(text: &str) -> String {
    let words: Vec<String> = text
        .split_whitespace()
        .map(|word| {
            if looks_like_secret(word) {
                "[…]".to_string()
            } else {
                word.to_string()
            }
        })
        .collect();
    let joined = words.join(" ");
    if joined.chars().count() <= MAX_MESSAGE_CHARS {
        return joined;
    }
    let mut cut: String = joined.chars().take(MAX_MESSAGE_CHARS - 1).collect();
    cut.push('…');
    cut
}

fn looks_like_secret(word: &str) -> bool {
    let core = word.trim_matches(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    let lower = core.to_ascii_lowercase();
    let key_prefix = ["sk-", "sk_", "ak-", "rk-", "pk-", "key-", "bearer"]
        .iter()
        .any(|prefix| lower.starts_with(prefix));
    if key_prefix && core.len() >= 12 {
        return true;
    }
    // A long run of letters and digits with both in it: a key, a token, a
    // signed id. Model names are long too, but in short pieces
    // (`claude-sonnet-5-5-20261001`), so the test is on one piece.
    core.split(['-', '_', '.']).any(|piece| {
        piece.len() >= 20
            && piece.chars().all(|c| c.is_ascii_alphanumeric())
            && piece.chars().any(|c| c.is_ascii_digit())
            && piece.chars().any(|c| c.is_ascii_alphabetic())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_openai_message_and_param() {
        let body = br#"{"error":{"message":"Unsupported value: 'reasoning_effort' does not support 'minimal' with this model.","type":"invalid_request_error","param":"reasoning_effort","code":"unsupported_value"}}"#;
        let words = read(400, body);
        assert_eq!(words.status, 400);
        assert_eq!(words.parameter.as_deref(), Some("reasoning_effort"));
        assert!(words.message.unwrap().starts_with("Unsupported value"));
    }

    #[test]
    fn reads_the_anthropic_message_and_the_field_it_blames() {
        let body = br#"{"type":"error","error":{"type":"invalid_request_error","message":"`temperature` is deprecated for this model."}}"#;
        let words = read(400, body);
        assert_eq!(words.parameter.as_deref(), Some("temperature"));
        assert_eq!(
            words.message.as_deref(),
            Some("`temperature` is deprecated for this model.")
        );

        let body = br#"{"type":"error","error":{"type":"invalid_request_error","message":"top_p: Input should be less than or equal to 1"}}"#;
        assert_eq!(read(400, body).parameter.as_deref(), Some("top_p"));
    }

    #[test]
    fn names_no_field_when_the_message_blames_none() {
        let body = br#"{"error":{"message":"Your credit balance is too low to access the Anthropic API.","type":"invalid_request_error"}}"#;
        assert_eq!(read(400, body).parameter, None);
        let body = br#"{"error":{"message":"model: claude-nope","type":"not_found_error"}}"#;
        assert_eq!(read(404, body).parameter, None);
    }

    #[test]
    fn takes_keys_out_of_the_message() {
        let body = br#"{"error":{"message":"Incorrect API key provided: sk-proj-abcdefghijklmnop1234. You can find your API key at https://platform.openai.com/account/api-keys.","type":"invalid_request_error","code":"invalid_api_key"}}"#;
        let message = read(401, body).message.unwrap();
        assert!(!message.contains("sk-proj"), "{message}");
        assert!(message.contains("Incorrect API key provided"));
        assert!(message.contains("https://platform.openai.com/account/api-keys."));

        let token = "Authorization failed for token a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
        assert!(!redact(token).contains("a1b2c3d4"));
        // Model names and ordinary words stay.
        assert_eq!(
            redact("model: claude-sonnet-5-5-20261001"),
            "model: claude-sonnet-5-5-20261001"
        );
    }

    #[test]
    fn keeps_plain_text_and_drops_html_pages() {
        assert_eq!(
            read(502, b"Bad gateway").message.as_deref(),
            Some("Bad gateway")
        );
        assert_eq!(
            read(404, b"<!DOCTYPE html><html>Not Found</html>").message,
            None
        );
        assert_eq!(read(500, b"").message, None);
    }

    #[test]
    fn cuts_long_messages() {
        let long = format!("{{\"error\":{{\"message\":\"{}\"}}}}", "word ".repeat(200));
        let message = read(400, long.as_bytes()).message.unwrap();
        assert_eq!(message.chars().count(), MAX_MESSAGE_CHARS);
        assert!(message.ends_with('…'));
    }

    #[tokio::test]
    async fn catches_only_inside_capture() {
        note(400, br#"{"error":{"message":"outside"}}"#);
        let ((), words) = capture(async {
            note(400, br#"{"error":{"message":"first"}}"#);
            note(401, br#"{"error":{"message":"last"}}"#);
        })
        .await;
        let words = words.unwrap();
        assert_eq!(words.status, 401);
        assert_eq!(words.message.as_deref(), Some("last"));
        let ((), none) = capture(async {}).await;
        assert_eq!(none, None);
    }

    #[tokio::test]
    async fn an_inner_capture_passes_its_words_out() {
        let ((inner, ()), outer) = capture(async {
            let caught = capture(async {
                note(400, br#"{"error":{"message":"inner"}}"#);
            })
            .await;
            (caught.1, ())
        })
        .await;
        assert_eq!(inner.unwrap().message.as_deref(), Some("inner"));
        assert_eq!(outer.unwrap().message.as_deref(), Some("inner"));
    }
}
