import { platform } from "../services/platform.ts";

export interface TopInsetCapabilities {
  readonly hasTitleBarInset: boolean;
  readonly hasNativeChrome: boolean;
}

/**
 * Resolves the top-inset class for full-height screens.
 *
 * - macOS: clears the traffic lights (`pt-titlebar`).
 * - iOS / iPadOS with native chrome: clears whichever is taller between the
 *   system status bar / notch (`--spacing-safe-top`) and iPadOS 26's floating
 *   top capsule tab bar (`--native-ipad-topbar-clearance`, 0px on iPhone,
 *   compact Split View, non-home routes, and `/reader/*`).
 * - Windows / Linux / Android: `pt-safe-top`.
 */
export function resolveTopInsetClass(caps: TopInsetCapabilities): string {
  if (caps.hasTitleBarInset) return "pt-titlebar";
  if (caps.hasNativeChrome) return "pt-[max(var(--spacing-safe-top),var(--native-ipad-topbar-clearance,0px))]";
  return "pt-safe-top";
}

/**
 * Resolves the top-inset class for desktop/tablet `PageHeader` (Dictionary,
 * Notes, QA, ReadingStats, Profile).
 *
 * Keeps macOS (`pt-titlebar`) and Windows/Linux/Android (`pt-4`) untouched,
 * while giving iPadOS 26 regular width measured clearance under the top
 * floating native capsule tab bar so every workspace header clears the bar.
 */
export function resolvePageHeaderTopInsetClass(caps: TopInsetCapabilities): string {
  if (caps.hasTitleBarInset) return "pt-titlebar";
  if (caps.hasNativeChrome) return "pt-[max(1rem,var(--spacing-safe-top),var(--native-ipad-topbar-clearance,0px))]";
  return "pt-4";
}

/**
 * How much room the top of a full-height screen has to leave empty, as a
 * Tailwind class.
 *
 * Two unrelated things want that room and never both at once. On macOS it is
 * the traffic lights, which sit at a fixed 44px inside the window whatever the
 * screen is; on a phone it is the status bar and the notch, which
 * `env(safe-area-inset-top)` reports and which is 59pt on the current iPhones;
 * on iPad regular width it expands automatically to `--native-ipad-topbar-clearance`
 * so scrolled content passes beneath the floating top Liquid Glass tab bar.
 * Everywhere else — Windows, Linux, a browser tab — it is nothing, and both
 * branches resolve to zero.
 *
 * This lived as an identical `const` in four page files, and the three record
 * screens (笔记 / 生词 / 问答) plus the profile and chat headers each hardcoded
 * `pt-titlebar` instead. On iOS that is 44px against the shelf's 59 — the same
 * app with two different top margins depending on which tab you are on, and
 * titles sitting about 15pt higher than they should, close enough to the status
 * bar to read as a mistake. One name so the two cannot drift again.
 *
 * A platform question, not a width one: a macOS window dragged to phone width
 * still has traffic lights.
 */
export const TOP_INSET = resolveTopInsetClass(platform);

/**
 * Top padding for `PageHeader` on wide layouts (macOS title bar, iPadOS 26
 * floating native tab bar clearance, or plain 16px on Windows/Linux/Android).
 */
export const PAGE_HEADER_TOP_INSET = resolvePageHeaderTopInsetClass(platform);

/**
 * The reader's variant. Its toolbar is shorter than a normal page header and
 * tucks under the traffic lights rather than clearing them, so on macOS it
 * reserves 32px instead of 44 — but a notch is a notch, and the phone branch is
 * the same inset as everywhere else.
 */
export const TOP_INSET_SLIM = platform.hasTitleBarInset ? "pt-titlebar-slim" : "pt-safe-top";

/**
 * Resolves the padding/height box classes for the wide (`!isNarrow`) reader
 * `<header>`.
 *
 * - Standalone reader window (desktop multi-window): keeps the slimmer strip
 *   (`pt-titlebar-slim` on macOS, `pt-safe-top` elsewhere) + `pb-2`.
 * - macOS main window (`hasTitleBarInset`): fixed `h-titlebar` row clear of
 *   the traffic lights on the left (`pl-lights-clear`).
 * - Everywhere else (iPadOS full-screen / wide Split View, Android tablets,
 *   Windows / Linux main window): uses `max(0.5rem, var(--spacing-safe-top))`
 *   so the Web toolbar capsules clear the system status bar while resolving to
 *   an identical `8px` (`0.5rem`) on Windows and Linux where `--spacing-safe-top`
 *   is `0px`. Deliberately never reads `--native-ipad-topbar-clearance` so
 *   `/reader/*` stays zero-glass.
 */
export function resolveWideReaderHeaderBoxClass(
  caps: Pick<TopInsetCapabilities, "hasTitleBarInset">,
  isStandaloneWindow: boolean,
): string {
  if (isStandaloneWindow) {
    const slimTop = caps.hasTitleBarInset ? "pt-titlebar-slim" : "pt-safe-top";
    return `px-3 md:gap-0 md:px-section ${slimTop} pb-2`;
  }
  if (caps.hasTitleBarInset) {
    return "h-titlebar pl-lights-clear pr-section";
  }
  return "pl-[max(var(--spacing-section),var(--spacing-safe-left))] pr-[max(var(--spacing-section),var(--spacing-safe-right))] pt-[max(0.5rem,var(--spacing-safe-top))] pb-2";
}

/**
 * The top row of a desktop page with no rail (a book's page, review): on
 * macOS it is the window's own row, as tall as the lights' row and clear of
 * the lights on the left (`--spacing-lights-clear`, from window-chrome.ts);
 * elsewhere a plain padded row, since Windows draws its own title bar above.
 */
export const RAIL_LESS_TOP_ROW = platform.hasTitleBarInset ? "h-titlebar pl-lights-clear pr-page" : "px-page py-2";
