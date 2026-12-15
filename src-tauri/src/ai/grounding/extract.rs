use std::path::Path;

use epub::doc::{EpubDoc, NavPoint};
use scraper::{Html, Selector};

use crate::commands::books::load_prepared_document_for_grounding;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::pdfium;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockText {
    pub text: String,
    pub char_start: Option<i64>,
    pub char_end: Option<i64>,
}

/// Running character start offset of each block in a section's
/// whitespace-normalized plain-text stream (blocks separated by one char).
///
/// Formats that already carry book-wide offsets (`BlockText::char_start`, e.g.
/// plain-text books) keep them verbatim. EPUB and PDF leave
/// `BlockText::char_start` as `None` so `book_chunks` and chat citations keep
/// distinguishing plain-text `textloc:` jumps from EPUB `section_href` jumps,
/// while pregloss/weave chunking gets stable section-relative offsets here.
pub fn block_stream_starts(blocks: &[BlockText]) -> Vec<Option<i64>> {
    let mut offset = 0_i64;
    blocks
        .iter()
        .map(|block| {
            let trimmed = block.text.trim();
            if trimmed.is_empty() {
                return block.char_start;
            }
            let start = block.char_start.unwrap_or(offset);
            offset = offset
                .saturating_add(trimmed.chars().count() as i64)
                .saturating_add(1);
            Some(start)
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SectionText {
    pub section_index: i64,
    pub section_href: Option<String>,
    pub section_title: Option<String>,
    pub blocks: Vec<BlockText>,
}

fn normalize_whitespace(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn href_key(value: &str) -> String {
    value
        .split('#')
        .next()
        .unwrap_or(value)
        .trim_start_matches("./")
        .to_string()
}

fn find_toc_title(toc: &[NavPoint], href: &str) -> Option<String> {
    for item in toc {
        if href_key(&item.content.to_string_lossy()) == href_key(href) {
            return (!item.label.trim().is_empty()).then(|| item.label.trim().to_string());
        }
        if let Some(title) = find_toc_title(&item.children, href) {
            return Some(title);
        }
    }
    None
}

/// The block-level elements whose text becomes one indexed block each.
const BLOCK_SELECTOR: &str =
    "p, h1, h2, h3, h4, h5, h6, li, blockquote, dd, dt, td, th, figcaption, pre";

/// Elements that carry no text of their own and may legitimately be written
/// `<br/>` — everything else written self-closing has to be expanded before an
/// HTML parser sees it (see [`expand_self_closing_tags`]).
const VOID_ELEMENTS: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr",
];

/// Inline elements: text inside them belongs to the nearest enclosing
/// element that is *not* one of these, when [`fallback_blocks`] groups a
/// chapter's loose text into blocks.
const INLINE_ELEMENTS: &[&str] = &[
    "a", "abbr", "b", "bdi", "bdo", "big", "cite", "code", "del", "dfn", "em", "font", "i", "ins",
    "kbd", "mark", "q", "rb", "rp", "rt", "ruby", "s", "samp", "small", "span", "strike", "strong",
    "sub", "sup", "time", "tt", "u", "var",
];

/// Turn `<title/>` into `<title></title>` (and likewise for every other
/// non-void element written self-closing).
///
/// EPUB chapters are XHTML, where `<title/>` is an ordinary empty element,
/// but `scraper` parses them with an HTML5 parser, where the slash means
/// nothing: `<title/>` opens a raw-text element that swallows the rest of the
/// file, and `<div/>` opens a div that never closes. A whole commercial novel
/// can come out of extraction with zero words because of one empty `<title/>`
/// in each chapter's head — while the reader, which parses XHTML as XML,
/// shows every page normally.
pub(crate) fn expand_self_closing_tags(markup: &str) -> String {
    let bytes = markup.as_bytes();
    let mut out = String::with_capacity(markup.len() + 64);
    let mut copied = 0;
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != b'<' || !bytes.get(index + 1).is_some_and(u8::is_ascii_alphabetic) {
            index += 1;
            continue;
        }
        let name_start = index + 1;
        let mut name_end = name_start;
        while name_end < bytes.len()
            && !bytes[name_end].is_ascii_whitespace()
            && bytes[name_end] != b'/'
            && bytes[name_end] != b'>'
        {
            name_end += 1;
        }
        // Find the tag's closing `>`, stepping over quoted attribute values.
        let mut end = name_end;
        let mut quote: Option<u8> = None;
        while end < bytes.len() {
            match (quote, bytes[end]) {
                (Some(q), byte) if byte == q => quote = None,
                (None, b'"' | b'\'') => quote = Some(bytes[end]),
                (None, b'>') => break,
                _ => {}
            }
            end += 1;
        }
        if end >= bytes.len() {
            break;
        }
        let mut before = end;
        while before > name_end && bytes[before - 1].is_ascii_whitespace() {
            before -= 1;
        }
        let self_closing = before > name_start && bytes[before - 1] == b'/';
        let name = &markup[name_start..name_end];
        let local = name.rsplit(':').next().unwrap_or(name).to_ascii_lowercase();
        if self_closing && !VOID_ELEMENTS.contains(&local.as_str()) {
            out.push_str(&markup[copied..before - 1]);
            out.push('>');
            out.push_str("</");
            out.push_str(name);
            out.push('>');
            copied = end + 1;
        }
        index = end + 1;
    }
    out.push_str(&markup[copied..]);
    out
}

/// Decode a chapter's bytes. EPUB requires UTF-8 or UTF-16, but files in the
/// wild also arrive in whatever legacy encoding their XML declaration or meta
/// tag names — and, failing that, in Windows-1252. Strict UTF-8 here used to
/// mean such a chapter was silently dropped from the count.
pub(crate) fn decode_markup(bytes: &[u8]) -> String {
    if let Some((encoding, bom_len)) = encoding_rs::Encoding::for_bom(bytes) {
        return encoding
            .decode_without_bom_handling(&bytes[bom_len..])
            .0
            .into_owned();
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(1024)]).to_ascii_lowercase();
    let declared = ["encoding=", "charset="].iter().find_map(|marker| {
        let start = head.find(marker)? + marker.len();
        let label: String = head[start..]
            .trim_start_matches(['"', '\''])
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
            .collect();
        encoding_rs::Encoding::for_label(label.as_bytes())
    });
    declared
        .unwrap_or(encoding_rs::WINDOWS_1252)
        .decode_without_bom_handling(bytes)
        .0
        .into_owned()
}

/// Resolve `.` and `..` in a path inside the archive. The `epub` crate joins
/// a manifest href onto the package directory as-is, so `../Text/ch1.xhtml`
/// never matches a zip entry and the chapter used to be skipped.
fn normalize_archive_path(path: &Path) -> String {
    let mut parts: Vec<String> = Vec::new();
    for component in path.to_string_lossy().replace('\\', "/").split('/') {
        match component {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part.to_string()),
        }
    }
    parts.join("/")
}

/// The current spine item's raw bytes, trying the normalized path first and
/// the crate's own lookup (which also tries percent-decoding) second.
fn current_chapter_bytes<R: std::io::Read + std::io::Seek>(
    doc: &mut EpubDoc<R>,
) -> Option<Vec<u8>> {
    if let Some(path) = doc.get_current_path() {
        if let Some(bytes) = doc.get_resource_by_path(normalize_archive_path(&path)) {
            return Some(bytes);
        }
    }
    doc.get_current().map(|(bytes, _mime)| bytes)
}

/// An element's text as a reader sees it. Inline markup joins its text to
/// its neighbours with nothing in between — a drop cap such as
/// `<span class="letra">I</span>T is a truth` reads "IT", not "I T" — and
/// only the edges of a block element (or a `<br>`) stand for a space. The
/// source's own whitespace between words is kept and then collapsed.
fn element_text(element: scraper::ElementRef<'_>) -> String {
    let mut text = String::new();
    for edge in element.traverse() {
        let node = match edge {
            ego_tree::iter::Edge::Open(node) | ego_tree::iter::Edge::Close(node) => node,
        };
        if let (ego_tree::iter::Edge::Open(_), Some(fragment)) = (&edge, node.value().as_text()) {
            text.push_str(fragment);
        } else if let Some(child) = node.value().as_element() {
            if !INLINE_ELEMENTS.contains(&child.name()) {
                text.push(' ');
            }
        }
    }
    normalize_whitespace(&text)
}

/// The chapter's text grouped by its nearest non-inline element, for the
/// chapters whose paragraphs are not marked up as paragraphs — `<div>` per
/// paragraph, or bare text in `<body>`. Only used when the block selector
/// found nothing at all, so well-formed books are indexed exactly as before.
fn fallback_blocks(html: &Html) -> Vec<String> {
    let body_selector = Selector::parse("body").expect("valid static selector");
    let Some(body) = html.select(&body_selector).next() else {
        return Vec::new();
    };
    let mut order: Vec<ego_tree::NodeId> = Vec::new();
    let mut texts: std::collections::HashMap<ego_tree::NodeId, String> =
        std::collections::HashMap::new();
    for node in body.descendants() {
        let Some(text) = node.value().as_text() else {
            continue;
        };
        let mut owner = None;
        let mut skip = false;
        for ancestor in node.ancestors() {
            let Some(element) = ancestor.value().as_element() else {
                continue;
            };
            let name = element.name();
            if matches!(name, "script" | "style" | "template" | "noscript") {
                skip = true;
                break;
            }
            if !INLINE_ELEMENTS.contains(&name) {
                owner = Some(ancestor.id());
                break;
            }
        }
        let Some(owner) = owner.filter(|_| !skip) else {
            continue;
        };
        let entry = texts.entry(owner).or_insert_with(|| {
            order.push(owner);
            String::new()
        });
        entry.push(' ');
        entry.push_str(text);
    }
    order
        .into_iter()
        .filter_map(|id| texts.remove(&id))
        .map(|text| normalize_whitespace(&text))
        .filter(|text| !text.is_empty())
        .collect()
}

/// One chapter's markup to indexed blocks.
pub(crate) fn chapter_blocks(markup: &str) -> (Vec<BlockText>, Option<String>) {
    let selector = Selector::parse(BLOCK_SELECTOR).expect("valid static selector");
    let heading_selector = Selector::parse("h1, h2, h3").expect("valid static selector");
    let html = Html::parse_document(&expand_self_closing_tags(markup));
    let mut texts = html
        .select(&selector)
        // A `p` inside a `blockquote`/`li`/`td` matches the selector as
        // its container does, and an element's text already includes its
        // descendants — indexing both levels stores the paragraph twice.
        .filter(|element| {
            !element
                .ancestors()
                .filter_map(scraper::ElementRef::wrap)
                .any(|ancestor| selector.matches(&ancestor))
        })
        .map(element_text)
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>();
    if texts.is_empty() {
        texts = fallback_blocks(&html);
    }
    let heading = html
        .select(&heading_selector)
        .map(element_text)
        .find(|text| !text.is_empty());
    let blocks = texts
        .into_iter()
        .map(|text| BlockText {
            text,
            char_start: None,
            char_end: None,
        })
        .collect();
    (blocks, heading)
}

/// Is any spine document listed in `META-INF/encryption.xml` under a real
/// cipher? Font obfuscation (IDPF and Adobe) is not DRM and is ignored.
fn has_encrypted_content<R: std::io::Read + std::io::Seek>(doc: &mut EpubDoc<R>) -> bool {
    let Some(bytes) = doc.get_resource_by_path("META-INF/encryption.xml") else {
        return false;
    };
    let xml = String::from_utf8_lossy(&bytes);
    let mut encrypted_uris = Vec::new();
    for data in xml.split("EncryptedData").skip(1) {
        let font_obfuscation = data.contains("http://www.idpf.org/2008/embedding")
            || data.contains("http://ns.adobe.com/pdf/enc#RC");
        if font_obfuscation {
            continue;
        }
        if let Some(start) = data.find("URI=\"") {
            let rest = &data[start + 5..];
            if let Some(end) = rest.find('"') {
                encrypted_uris.push(rest[..end].to_string());
            }
        }
    }
    if encrypted_uris.is_empty() {
        return false;
    }
    let spine_paths: Vec<String> = (0..doc.spine.len())
        .filter_map(|index| {
            doc.set_current_chapter(index);
            doc.get_current_path()
                .map(|path| normalize_archive_path(&path))
        })
        .collect();
    doc.set_current_chapter(0);
    encrypted_uris.iter().any(|uri| {
        let uri = percent_encoding::percent_decode_str(uri).decode_utf8_lossy();
        spine_paths
            .iter()
            .any(|path| path == uri.trim_start_matches('/'))
    })
}

/// The error an EPUB whose chapters are encrypted (store DRM) yields. Such a
/// file opens and has a cover, and every chapter is ciphertext.
pub const EPUB_DRM_PROTECTED: &str = "EPUB_DRM_PROTECTED";

pub fn extract_epub(path: &Path) -> AppResult<Vec<SectionText>> {
    let mut doc = EpubDoc::new(path).map_err(|error| AppError::Epub(error.to_string()))?;
    if has_encrypted_content(&mut doc) {
        return Err(AppError::Other(EPUB_DRM_PROTECTED.to_string()));
    }
    let mut sections = Vec::new();

    for section_index in 0..doc.spine.len() {
        if !doc.set_current_chapter(section_index) {
            continue;
        }
        let href = doc
            .get_current_path()
            .map(|path| path.to_string_lossy().to_string());
        let Some(bytes) = current_chapter_bytes(&mut doc) else {
            log::warn!("epub extract: spine item {section_index} ({href:?}) is not in the archive");
            continue;
        };
        let (blocks, heading) = chapter_blocks(&decode_markup(&bytes));
        if blocks.is_empty() {
            continue;
        }
        let section_title = href
            .as_deref()
            .and_then(|value| find_toc_title(&doc.toc, value))
            .or(heading);
        sections.push(SectionText {
            section_index: section_index as i64,
            section_href: href,
            section_title,
            blocks,
        });
    }
    Ok(sections)
}

pub fn extract_text_book(
    db: &Db,
    book_id: &str,
    expected_source_sha256: Option<&str>,
) -> AppResult<Vec<SectionText>> {
    let document = load_prepared_document_for_grounding(db, book_id, expected_source_sha256)?;
    let mut sections: Vec<SectionText> = Vec::new();
    let mut toc_index = 0usize;

    for chunk in document.chunks {
        for block in chunk.blocks {
            while toc_index + 1 < document.toc.len()
                && document.toc[toc_index + 1].source_offset <= block.source_start
            {
                toc_index += 1;
            }
            let (section_index, section_title) = if document.toc.is_empty() {
                (0_i64, None)
            } else {
                (
                    toc_index as i64,
                    Some(document.toc[toc_index].title.clone()),
                )
            };
            if sections.last().map(|section| section.section_index) != Some(section_index) {
                sections.push(SectionText {
                    section_index,
                    section_href: None,
                    section_title,
                    blocks: Vec::new(),
                });
            }
            let text = normalize_whitespace(&block.text);
            if !text.is_empty() {
                sections
                    .last_mut()
                    .expect("section just created")
                    .blocks
                    .push(BlockText {
                        text,
                        char_start: i64::try_from(block.source_start).ok(),
                        char_end: i64::try_from(block.source_end).ok(),
                    });
            }
        }
    }
    Ok(sections
        .into_iter()
        .filter(|section| !section.blocks.is_empty())
        .collect())
}

fn pdf_page_blocks(text: &str) -> Vec<BlockText> {
    let mut blocks = Vec::new();
    let mut current = Vec::new();
    for line in text.lines() {
        let line = normalize_whitespace(line);
        if line.is_empty() {
            if !current.is_empty() {
                blocks.push(BlockText {
                    text: current.join(" "),
                    char_start: None,
                    char_end: None,
                });
                current.clear();
            }
        } else {
            current.push(line);
        }
    }
    if !current.is_empty() {
        blocks.push(BlockText {
            text: current.join(" "),
            char_start: None,
            char_end: None,
        });
    }
    blocks
}

fn is_scanned_pdf(page_count: i32, total_chars: usize) -> bool {
    page_count > 5 && total_chars < 500
}

/// Extract text-layer PDF content into page-sized sections. PDFs with more
/// than five pages but almost no text are treated as scans so grounding keeps
/// its existing metadata-only fallback rather than indexing meaningless data.
pub fn extract_pdf(path: &Path) -> AppResult<Vec<SectionText>> {
    let pdfium = pdfium::pdfium().map_err(|error| AppError::Other(error.to_string()))?;
    let document = pdfium
        .load_pdf_from_file(path, None)
        .map_err(|error| AppError::Other(error.to_string()))?;
    let page_count = document.pages().len();
    let mut total_chars = 0usize;
    let mut sections = Vec::new();

    for page_index in 0..page_count {
        let page = document
            .pages()
            .get(page_index)
            .map_err(|error| AppError::Other(error.to_string()))?;
        let text = page
            .text()
            .map_err(|error| AppError::Other(error.to_string()))?
            .all();
        total_chars += text.chars().count();
        let blocks = pdf_page_blocks(&text);
        if !blocks.is_empty() {
            sections.push(SectionText {
                section_index: page_index as i64,
                section_href: None,
                section_title: Some(format!("Page {}", page_index + 1)),
                blocks,
            });
        }
    }

    if is_scanned_pdf(page_count, total_chars) {
        return Err(AppError::Other("PDF_TEXT_LAYER_UNAVAILABLE".to_string()));
    }
    Ok(sections)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::{dictionary, Document, Object, Stream};
    use std::fs;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn write_searchable_pdf(path: &Path) {
        let mut document = Document::with_version("1.5");
        let pages_id = document.new_object_id();
        let font_id = document.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        let content_id = document.add_object(Stream::new(
            dictionary! {},
            b"BT /F1 18 Tf 72 720 Td (A searchable PDF passage.) Tj ET".to_vec(),
        ));
        let page_id = document.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => content_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => dictionary! {
                "Font" => dictionary! { "F1" => font_id },
            },
        });
        document.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![page_id.into()],
                "Count" => 1,
            }),
        );
        let catalog_id = document.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        document.trailer.set("Root", catalog_id);
        document.save(path).unwrap();
    }

    /// One-chapter EPUB with the OPF at `opf_path` and the chapter stored at
    /// `chapter_zip_path`, referenced from the manifest as `chapter_href`.
    fn write_epub_with(
        path: &Path,
        opf_path: &str,
        chapter_href: &str,
        chapter_zip_path: &str,
        chapter: &[u8],
        extra: &[(&str, &[u8])],
    ) {
        let file = fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = SimpleFileOptions::default();
        let container = format!("<?xml version=\"1.0\"?><container xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" version=\"1.0\"><rootfiles><rootfile full-path=\"{opf_path}\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>");
        let opf = format!("<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" version=\"2.0\" unique-identifier=\"id\"><metadata><dc:identifier id=\"id\">test</dc:identifier><dc:title>Test</dc:title></metadata><manifest><item id=\"c1\" href=\"{chapter_href}\" media-type=\"application/xhtml+xml\"/></manifest><spine><itemref idref=\"c1\"/></spine></package>");
        let mut files: Vec<(&str, Vec<u8>)> = vec![
            ("mimetype", b"application/epub+zip".to_vec()),
            ("META-INF/container.xml", container.into_bytes()),
            (opf_path, opf.into_bytes()),
            (chapter_zip_path, chapter.to_vec()),
        ];
        for (name, bytes) in extra {
            files.push((name, bytes.to_vec()));
        }
        for (name, contents) in files {
            zip.start_file(name, options).unwrap();
            zip.write_all(&contents).unwrap();
        }
        zip.finish().unwrap();
    }

    fn words_in(sections: &[SectionText]) -> usize {
        sections
            .iter()
            .flat_map(|section| section.blocks.iter())
            .map(|block| block.text.split_whitespace().count())
            .sum()
    }

    fn extract_one(opf: &str, href: &str, zip_path: &str, chapter: &[u8]) -> usize {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("book.epub");
        write_epub_with(&path, opf, href, zip_path, chapter, &[]);
        words_in(&extract_epub(&path).unwrap())
    }

    const BODY: &str = "<p>It was a bright cold day in April and the clocks were striking.</p>";

    #[test]
    fn a_self_closing_title_does_not_swallow_the_chapter() {
        let xhtml = format!("<?xml version=\"1.0\" encoding=\"utf-8\"?><html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title/><link rel=\"stylesheet\" href=\"a.css\"/></head><body>{BODY}</body></html>");
        assert!(
            extract_one(
                "OEBPS/content.opf",
                "one.xhtml",
                "OEBPS/one.xhtml",
                xhtml.as_bytes()
            ) > 5
        );
    }
    #[test]
    fn a_self_closing_script_does_not_swallow_the_chapter() {
        let xhtml = format!("<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>x</title><script src=\"a.js\"/></head><body>{BODY}</body></html>");
        assert!(
            extract_one(
                "OEBPS/content.opf",
                "one.xhtml",
                "OEBPS/one.xhtml",
                xhtml.as_bytes()
            ) > 5
        );
    }
    #[test]
    fn paragraphs_marked_up_as_divs_are_still_read() {
        let xhtml = "<html><body><div class=\"para\">It was a bright cold day in April.</div><div>And the clocks were striking thirteen.</div></body></html>";
        assert!(
            extract_one(
                "OEBPS/content.opf",
                "one.xhtml",
                "OEBPS/one.xhtml",
                xhtml.as_bytes()
            ) > 5
        );
    }
    #[test]
    fn a_parent_directory_href_finds_its_chapter() {
        let xhtml = format!("<html><body>{BODY}</body></html>");
        assert!(
            extract_one(
                "OEBPS/opf/content.opf",
                "../Text/one.xhtml",
                "OEBPS/Text/one.xhtml",
                xhtml.as_bytes()
            ) > 5
        );
    }
    #[test]
    fn a_windows_1252_chapter_is_read() {
        let mut bytes = b"<html><body><p>It was a bright cold day \x96 in April, the clocks were striking.</p></body></html>".to_vec();
        bytes.push(b' ');
        assert!(extract_one("OEBPS/content.opf", "one.xhtml", "OEBPS/one.xhtml", &bytes) > 5);
    }
    #[test]
    fn a_utf16_chapter_is_read() {
        let text = format!("<html><body>{BODY}</body></html>");
        let mut bytes = vec![0xFF, 0xFE];
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        assert!(extract_one("OEBPS/content.opf", "one.xhtml", "OEBPS/one.xhtml", &bytes) > 5);
    }
    #[test]
    fn a_package_at_the_archive_root_is_read() {
        let xhtml = format!("<html><body>{BODY}</body></html>");
        assert!(
            extract_one(
                "content.opf",
                "Text/one.xhtml",
                "Text/one.xhtml",
                xhtml.as_bytes()
            ) > 5
        );
    }

    #[test]
    fn encrypted_chapters_are_reported_as_drm_and_obfuscated_fonts_are_not() {
        let dir = tempfile::TempDir::new().unwrap();
        let xhtml = format!("<html><body>{BODY}</body></html>");
        let drm = dir.path().join("drm.epub");
        let encryption = b"<encryption xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" xmlns:enc=\"http://www.w3.org/2001/04/xmlenc#\"><enc:EncryptedData><enc:EncryptionMethod Algorithm=\"http://www.w3.org/2001/04/xmlenc#aes128-cbc\"/><enc:CipherData><enc:CipherReference URI=\"OEBPS/one.xhtml\"/></enc:CipherData></enc:EncryptedData></encryption>";
        write_epub_with(
            &drm,
            "OEBPS/content.opf",
            "one.xhtml",
            "OEBPS/one.xhtml",
            xhtml.as_bytes(),
            &[("META-INF/encryption.xml", encryption)],
        );
        let error = extract_epub(&drm).unwrap_err().to_string();
        assert_eq!(error, EPUB_DRM_PROTECTED);

        let fonts = dir.path().join("fonts.epub");
        let obfuscation = b"<encryption xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" xmlns:enc=\"http://www.w3.org/2001/04/xmlenc#\"><enc:EncryptedData><enc:EncryptionMethod Algorithm=\"http://www.idpf.org/2008/embedding\"/><enc:CipherData><enc:CipherReference URI=\"OEBPS/font.otf\"/></enc:CipherData></enc:EncryptedData></encryption>";
        write_epub_with(
            &fonts,
            "OEBPS/content.opf",
            "one.xhtml",
            "OEBPS/one.xhtml",
            xhtml.as_bytes(),
            &[("META-INF/encryption.xml", obfuscation)],
        );
        assert!(words_in(&extract_epub(&fonts).unwrap()) > 5);
    }

    #[test]
    fn expanding_self_closing_tags_leaves_void_elements_and_quoted_slashes_alone() {
        assert_eq!(
            expand_self_closing_tags(
                "<head><title/><link href=\"a/b.css\"/></head><br/><a id=\"x\" />"
            ),
            "<head><title></title><link href=\"a/b.css\"/></head><br/><a id=\"x\" ></a>"
        );
    }

    #[test]
    fn a_paragraph_nested_inside_another_block_element_is_indexed_once() {
        // Real EPUBs nest `p` inside `li`/`blockquote` constantly (calibre
        // emits it), and `ElementRef::text()` already includes descendants —
        // so selecting both levels hands the same paragraph to the index
        // twice, doubling its term frequencies and quoting it twice.
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("book.epub");
        let file = fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = SimpleFileOptions::default();
        let files = [
            ("mimetype", "application/epub+zip"),
            ("META-INF/container.xml", "<?xml version=\"1.0\"?><container xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" version=\"1.0\"><rootfiles><rootfile full-path=\"OEBPS/content.opf\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>"),
            ("OEBPS/content.opf", "<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" version=\"2.0\" unique-identifier=\"id\"><metadata><dc:identifier id=\"id\">test</dc:identifier><dc:title>Test</dc:title></metadata><manifest><item id=\"c1\" href=\"one.xhtml\" media-type=\"application/xhtml+xml\"/></manifest><spine><itemref idref=\"c1\"/></spine></package>"),
            ("OEBPS/one.xhtml", "<html><body><p>Opening paragraph.</p><blockquote><p>Quoted passage.</p></blockquote><ul><li><p>Listed passage.</p></li></ul></body></html>"),
        ];
        for (name, contents) in files {
            zip.start_file(name, options).unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
        }
        zip.finish().unwrap();

        let sections = extract_epub(&path).unwrap();
        let texts: Vec<&str> = sections[0]
            .blocks
            .iter()
            .map(|block| block.text.as_str())
            .collect();
        assert_eq!(
            texts,
            ["Opening paragraph.", "Quoted passage.", "Listed passage."],
            "each paragraph must reach the index exactly once"
        );
    }

    #[test]
    fn inline_markup_inside_a_word_does_not_split_it() {
        let (blocks, _) = chapter_blocks(
            "<html><body><p class=\"nind\"><span class=\"letra\">I</span>T is a truth.</p>\
             <p><em>Pride</em> and <b>P</b>rejudice<br/>by her</p>\
             <ul><li>one<ul><li>two</li></ul>three</li></ul></body></html>",
        );
        let texts = blocks
            .iter()
            .map(|block| block.text.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            texts,
            vec![
                "IT is a truth.",
                "Pride and Prejudice by her",
                "one two three"
            ]
        );
    }

    #[test]
    fn inline_markup_with_cjk_and_latin_keeps_word_boundaries() {
        let (blocks, _) = chapter_blocks(
            "<html><body><p>她<span class=\"drop\">轻</span>轻推开门，说<em>hello</em>世界<br/>下一行继续。</p>\
             <blockquote><p>第一段</p><p>第二段</p></blockquote></body></html>",
        );
        let texts = blocks
            .iter()
            .map(|block| block.text.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            texts,
            vec!["她轻轻推开门，说hello世界 下一行继续。", "第一段 第二段"]
        );
    }

    #[test]
    fn extracts_spine_order_and_block_text_from_epub() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("book.epub");
        let file = fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = SimpleFileOptions::default();
        let files = [
            ("mimetype", "application/epub+zip"),
            ("META-INF/container.xml", "<?xml version=\"1.0\"?><container xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" version=\"1.0\"><rootfiles><rootfile full-path=\"OEBPS/content.opf\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>"),
            ("OEBPS/content.opf", "<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" version=\"2.0\" unique-identifier=\"id\"><metadata><dc:identifier id=\"id\">test</dc:identifier><dc:title>Test</dc:title></metadata><manifest><item id=\"c1\" href=\"one.xhtml\" media-type=\"application/xhtml+xml\"/><item id=\"c2\" href=\"two.xhtml\" media-type=\"application/xhtml+xml\"/><item id=\"toc\" href=\"toc.ncx\" media-type=\"application/x-dtbncx+xml\"/></manifest><spine toc=\"toc\"><itemref idref=\"c1\"/><itemref idref=\"c2\"/></spine></package>"),
            ("OEBPS/toc.ncx", "<?xml version=\"1.0\"?><ncx xmlns=\"http://www.daisy.org/z3986/2005/ncx/\" version=\"2005-1\"><navMap><navPoint id=\"n1\" playOrder=\"1\"><navLabel><text>First</text></navLabel><content src=\"one.xhtml\"/></navPoint><navPoint id=\"n2\" playOrder=\"2\"><navLabel><text>Second</text></navLabel><content src=\"two.xhtml\"/></navPoint></navMap></ncx>"),
            ("OEBPS/one.xhtml", "<html><body><h1>First heading</h1><p>One paragraph.</p></body></html>"),
            ("OEBPS/two.xhtml", "<html><body><p>Two paragraph.</p></body></html>"),
        ];
        for (name, contents) in files {
            zip.start_file(name, options).unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        let sections = extract_epub(&path).unwrap();
        assert_eq!(sections.len(), 2);
        assert_eq!(sections[0].section_title.as_deref(), Some("First"));
        assert_eq!(sections[0].blocks[1].text, "One paragraph.");
        assert_eq!(sections[1].blocks[0].text, "Two paragraph.");
    }

    #[test]
    fn pdf_page_blocks_keep_blank_line_paragraph_boundaries() {
        let blocks = pdf_page_blocks("First line\nsecond line\n\nThird paragraph");
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].text, "First line second line");
        assert_eq!(blocks[1].text, "Third paragraph");
    }

    #[test]
    fn extracts_text_layer_pdf_as_page_sections() {
        if crate::pdfium::availability().is_err() {
            return;
        }
        let directory = tempfile::TempDir::new().unwrap();
        let path = directory.path().join("searchable.pdf");
        write_searchable_pdf(&path);

        let sections = extract_pdf(&path).unwrap();
        assert_eq!(sections.len(), 1);
        assert_eq!(sections[0].section_index, 0);
        assert_eq!(sections[0].section_title.as_deref(), Some("Page 1"));
        assert!(sections[0].blocks[0]
            .text
            .contains("searchable PDF passage"));
    }

    #[test]
    fn identifies_textless_long_pdfs_as_scanned() {
        assert!(is_scanned_pdf(6, 499));
        assert!(!is_scanned_pdf(5, 0));
        assert!(!is_scanned_pdf(6, 500));
    }

    #[test]
    fn epub_blocks_compute_running_stream_starts_without_touching_explicit_offsets() {
        let (blocks, _) = chapter_blocks(
            "<html><body><h1>Title</h1><p>First   paragraph.</p><p>Second.</p></body></html>",
        );
        assert_eq!(blocks.len(), 3);
        // EPUB BlockText keeps char_start/char_end as None for book_chunks / citation routing.
        assert!(blocks
            .iter()
            .all(|b| b.char_start.is_none() && b.char_end.is_none()));
        // "Title" (5) + 1 = 6; "First paragraph." (16) + 1 = 23.
        assert_eq!(
            block_stream_starts(&blocks),
            vec![Some(0), Some(6), Some(23)]
        );

        let explicit = vec![
            BlockText {
                text: "alpha".into(),
                char_start: Some(100),
                char_end: Some(105),
            },
            BlockText {
                text: "   ".into(),
                char_start: None,
                char_end: None,
            },
            BlockText {
                text: "beta".into(),
                char_start: Some(250),
                char_end: Some(254),
            },
        ];
        assert_eq!(
            block_stream_starts(&explicit),
            vec![Some(100), None, Some(250)]
        );
    }
}
