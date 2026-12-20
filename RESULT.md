# P8 result

Implemented P8 behind `SYNC_REPAIR_ENABLED`.

- Repair-mode book deletion emits `note.preserve` rows with the original content clock, blank markers, and `book.delete.policy`.
- Repair-mode edits retain `retained_from` and emit `note.preserve`.
- Repair-mode publication preflights serialized event size. Oversize preserved notes remain in the outbox rather than being retired.
- Gate-off behavior remains legacy `note.upsert` plus `book.delete`, covered by `passage_note_is_detached_exactly_as_before` and its event assertion.

Existing tests updated because they inspect the legacy detach payload shape. `bookmark_with_text_survives_book_delete_as_a_detached_note` checks the detached bookmark payload and validation. `passage_note_is_detached_exactly_as_before` checks the detached passage payload and validation. `empty_bookmark_is_deleted_with_its_book` checks that blank legacy detach emits no note payload. `delete_book_can_preserve_book_notes_as_detached_material` checks the legacy local detached row.

`cargo check --lib --offline` and the focused `commands::books::tests` suite pass.
