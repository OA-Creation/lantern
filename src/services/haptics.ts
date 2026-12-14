import { invoke } from "@tauri-apps/api/core";
import { platform } from "./platform.ts";
import { listenForSettingsChanged } from "../components/settings-events.ts";

/**
 * Taptic feedback (H1 「克制纸感 · 关键节点轻触」):
 * - Markup opt-in via `data-haptic="light" | "medium" | "select" | "success" | "warning" | "error"`
 *   fires on the primary `click`, i.e. when the tap commits. WebKit sends `click` only
 *   after it has decided the touch was a tap, so a finger that lands on a book cover and
 *   then scrolls the shelf, or a press that becomes a long-press, never buzzes. Never
 *   fire on `pointerdown`: at that moment the touch may still turn into a scroll.
 * - Programmatic state crossings (sheet detent crossing, scrubber chapter ticks,
 *   500 ms long-press menu, vocab save & highlight toggle)
 *   call `triggerHaptic(kind)` directly.
 * - Inert off mobile platforms or when 通用 → 触感反馈 is turned off.
 */

export type HapticKind = "light" | "medium" | "select" | "success" | "warning" | "error";

/** The settings key behind 通用 → 触感反馈. Unset means on. */
export const HAPTIC_FEEDBACK_SETTING_KEY = "haptic_feedback";

export function hapticsEnabledFrom(value: string | null | undefined): boolean {
  return value !== "false";
}

/** The plugin command (and its arguments) a kind maps to; null for anything unknown. */
export function hapticCommand(kind: string | null | undefined): { cmd: string; args?: Record<string, unknown> } | null {
  switch (kind) {
    case "light":
      return { cmd: "plugin:haptics|impact_feedback", args: { style: "light" } };
    case "medium":
      return { cmd: "plugin:haptics|impact_feedback", args: { style: "medium" } };
    case "select":
      return { cmd: "plugin:haptics|selection_feedback" };
    case "success":
      return { cmd: "plugin:haptics|notification_feedback", args: { type: "success" } };
    case "warning":
      return { cmd: "plugin:haptics|notification_feedback", args: { type: "warning" } };
    case "error":
      return { cmd: "plugin:haptics|notification_feedback", args: { type: "error" } };
    default:
      return null;
  }
}

/** Only a committed primary-button, primary-pointer tap should fire a haptic pulse. */
export function shouldFireHapticOnCommit(event: {
  isPrimary?: boolean;
  button?: number;
}): boolean {
  return event.isPrimary !== false && (event.button === undefined || event.button === 0);
}

/** The opted-in element a press landed on, unless it is disabled. */
function hapticTarget(event: Event): HTMLElement | null {
  const start = event.target instanceof Element ? event.target : null;
  const el = start?.closest<HTMLElement>("[data-haptic]") ?? null;
  if (!el) return null;
  if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true") return null;
  return el;
}

let installed = false;
let hapticsEnabled = true;

/** Fire a haptic pulse programmatically (no-op off mobile or when disabled). */
export function triggerHaptic(kind: HapticKind): void {
  if (!platform.hasHaptics || !hapticsEnabled) return;
  const command = hapticCommand(kind);
  if (command) invoke(command.cmd, command.args).catch(() => {});
}

/** Call once at startup. A no-op where the platform has no Taptic engine. */
export function installHaptics(): void {
  if (installed || !platform.hasHaptics || typeof document === "undefined") return;
  installed = true;

  invoke<Record<string, string>>("get_all_settings")
    .then((settings) => {
      hapticsEnabled = hapticsEnabledFrom(settings[HAPTIC_FEEDBACK_SETTING_KEY]);
    })
    .catch(() => {});
  listenForSettingsChanged((values) => {
    if (HAPTIC_FEEDBACK_SETTING_KEY in values) {
      hapticsEnabled = hapticsEnabledFrom(values[HAPTIC_FEEDBACK_SETTING_KEY]);
    }
  }).catch(() => {});

  document.addEventListener(
    "click",
    (event) => {
      if (!hapticsEnabled || !shouldFireHapticOnCommit(event)) return;
      const command = hapticCommand(hapticTarget(event)?.dataset.haptic);
      // Feedback is garnish: a failed call must never surface or block the tap.
      if (command) invoke(command.cmd, command.args).catch(() => {});
    },
    { capture: true, passive: true },
  );
}
