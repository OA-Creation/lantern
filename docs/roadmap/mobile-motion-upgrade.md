# Mobile motion upgrade (2026-12)

Status: **paused by maple on 2026-12-14** after the first round. Nothing below day 1 has started; resume only when maple says so. This file is the hand-off: it replaces the research notes that lived in the project chat's folder (`mobile-architecture-research-2026-12-14.md`, `mobile-research-external-2026-12-14.md`, `mobile-audit-chrome-2026-12-14.md`), which are being deleted with that chat.

## Where things stand

- **v4.1.7** is tagged (`release-tag.yml` with `publish=false`, `testflight_public=false`). The GitHub release is still a **draft** and has not been published. All four platforms built; the macOS build is notarized and stapled; the seven assets passed `release-assets.mjs`. The iPhone build (CFBundleVersion 1114) went to the TestFlight **Internal** group only — no public link, no Beta App Review.
  - To publish later, after maple confirms in words (`确认发布 v4.1.7`): `gh release edit v4.1.7 --draft=false`, then hand the iPhone build to the public group by running `ios-testflight.yml` (release skill, steps 5–10).
- Merged in this round:
  - **#507** drawer, settings stack and bottom sheet settle on the compositor: new `src/components/compositor-spring.ts` samples the analytic spring (same ω as before) at 1/120 s into ≤ 40 WAAPI keyframes, `linear` between them. The rAF spring loops in PhoneDrawer and SettingsModal are gone; BottomSheet drags with `translateY` and no per-move setState; the Home root's touch listeners are passive and the blocking `touchmove` sits only on the left edge strip.
  - **#508** cover page turn: the under-page dimming is a black `#cover-dim` sheet animated by opacity instead of a per-frame `filter: brightness()` on the whole strip (same pixels); on coarse pointers the moved page keeps `will-change: transform` (as Readest #4768 does) so a drag no longer promotes a layer on its first frame.
  - **#509** shell: `CADisableMinimumFrameDurationOnPhone` in `project.yml` / Info.plist; `keyboard-viewport.ts` writes root variables only when they change; `-webkit-tap-highlight-color: transparent` on `body`.
  - **#510** version 4.1.7 and its bilingual notes.
- **iOS Simulator smoke** (`e2e-ios-sim.yml` on GitHub's `macos-latest`, iPhone 17 Pro, iOS 26.5): 21 of 23 checks pass. The two failures — *tapping a word opens its card* and *the card fits the screen* — fail the same way on `06ae1356`, the commit before this round, so they predate it. Not investigated yet: either the driver's synthetic `click` no longer matches the reader's word-tap path, or word tap is really broken on iPhone. Check on a real phone first.
- **Reported by the Mac verification session on 2026-12-14** (not re-checked by the author of this file): v4.1.7 is installed on maple's Mac; on maple's iPhone an 11-step real-device gesture test passed, with one new bug — **tapping to close the drawer passes through to the page underneath and opens a word card.** Reproduce and fix this first when the work resumes.
- **Waiting for a free Mac screen or a real iPhone** (maple uses the Mac in the daytime; never run screen-taking checks on it then):
  - install the notarized v4.1.7 DMG, open a book, turn pages in cover mode, open settings;
  - a screenshot of the phone-width drawer on the Mac;
  - on the iPhone (TestFlight 4.1.7): cover page drag, quick flick and half-way release; left-edge drawer (a horizontal swipe in the middle of the shelf must not open it); settings push/pop and edge swipe back (the blocking listener is now attached on an edge-zone `touchstart`, which iOS may ignore); bottom sheet drag up/down; pinch in PDF and in the image lightbox; tapping a word.

## Why it was janky

WKWebView has three lanes, and each interaction is capped by the lane it runs in:

| Lane | Driven by | iPhone cap | When the main thread is busy |
|---|---|---|---|
| Native scrolling (`overflow`, scroll-snap) | UI process | 120 Hz | stays smooth |
| Compositor animations (CSS transitions / WAAPI on `transform`, `opacity`) | Core Animation | 60–120 Hz | stays smooth |
| Main-thread JS (`touchmove`, rAF, React renders, per-frame `filter`/`height`) | WebContent main thread | ~60 Hz ([WebKit 294338](https://bugs.webkit.org/show_bug.cgi?id=294338)) | drops frames |

Almost every phone interaction ran in the third lane, so the "120Hz" in older comments never happened on an iPhone. Facts that shaped the fixes:

- `linear()` easing is not accelerated on iOS 18 ([WebKit 281429](https://bugs.webkit.org/show_bug.cgi?id=281429)); use sampled keyframes or a 0–1 cubic-bezier.
- A non-passive `touchmove` on a large ancestor makes WebKit wait for JS before every scroll starts ([Readest #8490 / #8510](https://github.com/readest/readest/pull/8510)).
- iOS applies `:hover` on `touchstart`; WebKit can stop forwarding DOM touches in the middle of an edge gesture it claimed; `touch-action` is ignored when a finger lands on a scroller that is still coasting.
- Unlocking 120 Hz rAF through private WebKit API is not shippable (App Store).
- Simulator touches don't reach UIKit gesture recognizers: **gestures can only be verified on a real device.**

## Was the route wrong?

No. EPUB needs WebKit to lay out, whatever the shell: Apple Books, Readium Swift and Readest (same Tauri 2 + foliate-js stack) all do it. The mistake was where interactions ran.

| Route | Verdict |
|---|---|
| (a) Tauri, interactions rebuilt on the rules below | Do now; desktop benefits too |
| (b) Tauri + our own Swift plugin for a few native pieces | Do next: page-turn snapshot overlay at 120 Hz, `UIMenu`, haptics, status bar, any sheet that can be fully native. Readest ships this (`tauri-plugin-native-bridge`, ~6600 lines of Swift). Desktop unaffected |
| (c) SwiftUI + Rust (UniFFI), WebView only for the page | No: ~126k lines of TS and ~290 commands to redo, then two UIs forever |
| (d) Capacitor / React Native / Flutter | No: Capacitor is the same WKWebView; RN/Flutter rewrite every screen and still need a WebView for the page |

Hard limits of (b): Tauri mobile has **one** WKWebView (no child webviews), so a native sheet cannot hold React content; native controls over web elements need rects reported from JS and re-aligned on rotation and keyboard; the plugin bridge passes JSON only (images as base64).

## Motion and gesture rules

1. **Follow the finger** by writing `style.transform` directly, coalesced per frame; never touch React state during a drag. Accept ~60 Hz here.
2. **Settle on the compositor**: `runCompositorSpring` (WAAPI, `transform`/`opacity` only, carries release velocity, interruptible from the current computed transform). No rAF springs, no CSS `linear()`.
3. **Tap-triggered motion** (push, pop, open, close) uses the same WAAPI spring, no JS frame loop.
4. **One recognizer per gesture**: 8 px slop, axis lock, multi-touch cancels. A non-passive `touchmove` only on the small region that owns the gesture (edge strips), everything else passive with `touch-action` declaring the axis. Touches inside the foliate iframe reach only the iframe document, so listen there too, in the capture phase.
5. **Hand two-stop interactions to native scrolling** (`overflow` + scroll-snap) where they fit.
6. **No per-frame `filter`, `height` or `border-radius`**: an opacity overlay instead of brightness, `transform` instead of height.
7. **Haptics on commit**, not on `pointerdown`. **Measure** with Xcode Instruments → Animation Hitches (target: hitch ratio under 5 ms/s), not by eye.

Pinch (decided by maple, 2026-12-14): **reflowable books (EPUB and other text books) get no whole-page pinch; font size is changed in settings.** Pinch stays for PDF pages and the image lightbox, and the work there is only to make those two smooth (preview with `transform`, commit to real layout size on release — a scaled bitmap blurs). The earlier idea of "pinch changes font size in reflowable books" is dropped.

## The remaining plan (days 2–7, not started)

| Day | Work | Size |
|---|---|---|
| 2 | Pinch per the decision above: turn off whole-page pinch in reflowable books (viewport `maximum-scale=1` or disable the scroll view's pinch recognizer), smooth PDF and lightbox pinch; make the paginator `touchmove` passive with `touch-action`; drop the `*` "freeze" selectors under `data-drawer-dragging` / `data-book-morph` (`index.css` ~2588–2636) | M |
| 3 | Swift plugin skeleton under `src-tauri/plugins/`: haptics on commit (`UIImpactFeedbackGenerator`), status bar / home indicator, `UIMenu` long-press menus | M |
| 4 | Native page-turn overlay prototype: `resizableSnapshotView` freeze + `takeSnapshot` of the next page, 120 Hz drag in UIKit fed by a non-blocking touch observer, hand back to the web view on release; iPhone only, behind a switch | L |
| 5 | In parallel on a branch: a scroll-snap native pagination prototype; compare with day 4 in Instruments and keep the better one | M |
| 6 | Medium items below | M |
| 7 | Android pass with the same rules (Chromium rAF is not capped at 60 Hz, so gains are larger); full Instruments run; next version | M |

Every change stays on the coarse-pointer path, so macOS and Windows behave as before.

## Audit items not yet fixed

- `LargeTitleBar.tsx` observes the whole `body` subtree for `style` mutations: every drag frame creates records. Observe the workspace containers' `hidden` only.
- Haptics fire on `pointerdown` (`haptics.ts`; `tests/haptics.test.ts` asserts it), so starting a scroll on a cover buzzes. Move to commit.
- Global `button:active { scale: .96 }` shrinks book covers when a scroll starts on them.
- Several masked backdrop blurs over the scrolling shelf (edge fades, tab bar, large-title fade); drop the blur on iOS edge fades.
- `ProgressScrubber` sets state and animates `width`/`left`/`height` per move; cache the rect on down and write `transform`.
- `.ai-ink` animates `filter: blur` per character span; use opacity or animate per block.
- Reader re-renders: relocate runs 6–7 setStates per page turn and `chromeOpen` re-renders the whole Reader; move progress into an external store.
- AI streaming reparses the whole markdown every frame and reads layout three times per flush.
- Book-open transition: View Transitions only on iOS 18+, `waitForRouteCommit` can freeze up to 400 ms; use the reverse of `book-return-morph.ts`. Tab switches run a View Transition each time.
- Settings push deep-clones the screen (`settings-stack.ts` `takeSnapshot`); swipe-back reads `offsetWidth` every frame.
- Four timing systems (motion tokens, `COMPOSITOR_TIMING`, spring ω, CSS literals) to merge into one token source.
- Already right, don't redo: drag phases already write style directly; the gesture math is unit-tested; the book-return morph is pure WAAPI; covers use small lazy thumbnails.
