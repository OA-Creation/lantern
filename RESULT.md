# P10 review follow-up status

Implemented the provisional-source availability path so the probe can request the known iCloud source path or WebDAV on-demand fetch while the book stays unavailable. Once bytes are readable, it runs the guarded source repair synchronously before scheduling pending text or conversion work. The preparation workers now reject a pending claim without a committed source hash, conflicting identities remain blocked in reader and grounding paths, and the PDF resolver remains tied to verified OCR assets.

Added temporary-data command-path tests for a placeholder arriving before text backup/temp recovery, simulated WebDAV delivery before conversion, and PDF source/OCR choice after repair including wrong-byte and conflict cases. A stale source repair compare-and-set now returns eligible preparation rows to pending.

Validation before the restart stop: the earlier full offline lib run had 2,956 pass, 57 ignored, and the known `sync::replay::tests::tick_releases_permit_between_outbox_batches_and_finishes_after_resume` timeout. Its isolated rerun and another full run were not completed. The converted-source focused regression passed. Default clippy completed before the last edits, so it must be rerun. All-features clippy, formatting of only changed lines, and validation of the newly added tests remain outstanding. No cargo, npm, build, or test processes are left running. The copied local PDFium dylibs were removed and the existing target directory restored.

Next steps after restart are to compile the new tests, fix any fixture or type errors, rerun the isolated replay test, run the full offline lib suite and default/all-features clippy through `mac-ci-turn`, update the PR description, then amend/push this WIP commit while keeping PR #643 draft.
