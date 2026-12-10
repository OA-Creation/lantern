# Implementation Guide

This directory contains implementation guides for the Lantern ebook reader. Completed guides are moved to [`archive/`](archive/). Every file here should appear below — three of them were missing from this list for weeks, which is how the QA they were asking for got forgotten.

## Waiting on a human pass

- [Format normalization pipeline — acceptance brief](format-normalization-acceptance-brief.md) —
  read this one first: what is being tested and why automated tests can't cover it, what the
  tester needs to prepare, a message that can be sent to them as-is, and the judgement calls
  we want their opinion on.
- [Format normalization pipeline — handoff test plan](format-normalization-testing.md) —
  the tick-box checklist behind that brief. **The runtime acceptance is partly done**: a
  real-app run on Linux (2026-12-05) passed T1–T5, T8 and T9 and failed T10 (a broken saved
  reading position leaves the book blank or unopenable); three Mac checks go into the 4.0.0
  final batch (its section 0). Archive it once those are in.
- [macOS 12 reader compatibility — on-device QA](macos-12-reader-qa.md) — status still reads
  "v2.0.3 fix candidate awaiting re-verification" while the app is at 2.6.1. Held open: a
  user on macOS 12 has not yet reported specifics.

## Reference

- [Verification cadence — per-PR checks and batches](verification.md)
- [macOS distribution and signing](macos-distribution.md)
- [iPhone builds on TestFlight](ios-testflight.md)
- [Mac CI & self-hosted runner guide](mac-runner.md) — GitHub Mac CI paused behind `MAC_CI_ENABLED` (legacy `macci` runners decommissioned); local `mac-ci-turn`, Tart VM plan, and cloud release policy
- [Security notes — local credentials](security.md)
- [Product screenshots — shot list and brief](screenshots.md)
- [Checks — what each one holds and how to satisfy it](checks.md)
- [How the reader's side panel width was chosen](side-panel-width.md) — read before changing the three constants in `useSidePanelResize.ts`
