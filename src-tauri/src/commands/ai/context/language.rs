//! The reader's language, read the same way by every AI entry.

/// The `language` setting as the prompts use it: `"zh"` for any Chinese
/// locale tag (`zh`, `zh-CN`, `zh_Hans`, …), otherwise `"en"`. Entries used
/// to compare the raw setting with `"zh"`, so a `zh-CN` value answered in
/// English.
pub(in crate::commands::ai) fn normalize_language(setting: &str) -> &'static str {
    let tag = setting.trim().to_ascii_lowercase();
    if tag == "zh" || tag.starts_with("zh-") || tag.starts_with("zh_") {
        "zh"
    } else {
        "en"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn any_chinese_tag_is_chinese() {
        for tag in ["zh", "zh-CN", "zh_Hans", " ZH-tw "] {
            assert_eq!(normalize_language(tag), "zh", "{tag}");
        }
        for tag in ["en", "en-US", "", "fr", "zhx"] {
            assert_eq!(normalize_language(tag), "en", "{tag}");
        }
    }
}
