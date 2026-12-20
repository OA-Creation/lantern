## Design

Repair stays behind `SYNC_REPAIR_ENABLED`. The availability path permits a provisional row to request its known source path through an iCloud placeholder nudge or WebDAV on-demand fetch while keeping the book unavailable. After delivery, guarded repair commits the hash before it schedules text or conversion preparation. Conflicts remain unavailable. OCR selection still requires the active asset resolver's source-hash match.

## Invariants

- With the gate off, existing repair, reader and grounding behavior stays unchanged, and wire versions remain 18/14.
- A delivered source is unavailable until the observed source tuple passes guarded repair and the local hash is committed.
- Preparation jobs cannot claim a keyed row whose source hash is still absent or conflicting.
- Text backup/temp recovery, converted EPUB publication, and OCR asset choice stay tied to their existing source checks.

## Tests

- Added temp-data command-path tests for iCloud placeholder text delivery with backup/temp recovery, simulated WebDAV conversion delivery, and PDF wrong-byte/conflict/OCR source selection.
- `cargo test --offline --lib` and the isolated replay timeout test remain to be rerun after final edits.
- Default clippy completed before the final edits. Default and all-features clippy must be rerun with `-D warnings`.

Docs-Unchanged: sync repair and local source delivery — P10 only gates existing repair and availability paths behind the feature switch.

Audit batch 2 · P10
