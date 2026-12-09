import { invoke } from "@tauri-apps/api/core";
import { platform } from "./platform.ts";
import { listenForSettingsChanged } from "../components/settings-events.ts";

/**
 * Taptic feedback, driven by markup rather than by calls.
 *
 * An element opts in with `data-haptic="light" | "medium" | "select"`; one
 * document-level listener fires the matching feedback on `pointerdown` so the
 * Taptic pulse lands on press rather than after lift + synthetic `click`. Pages
 * never import this module — they only carry the attribute, which is inert
 * where nothing is listening (desktop, a browser, a build without the plugin).
 *
 * Note: `tauri-plugin-haptics` 2.4.2 does not expose a `prepare` command, so
 * firing at `pointerdown` (instead of `click`) is the lowest-latency hook the
 * frontend can reach without a custom native plugin.
 */

export type HapticKind = "light" | "medium" | "select";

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
    default:
      return null;
  }
}

/** Only a primary-button, primary-pointer press should fire a haptic pulse. */
export function shouldFireHapticPointerDown(event: {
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

/** Call once at startup. A no-op where the platform has no Taptic engine. */
export function installHaptics(): void {
  if (installed || !platform.hasHaptics || typeof document === "undefined") return;
  installed = true;

  let enabled = true;
  invoke<Record<string, string>>("get_all_settings")
    .then((settings) => {
      enabled = hapticsEnabledFrom(settings[HAPTIC_FEEDBACK_SETTING_KEY]);
    })
    .catch(() => {});
  listenForSettingsChanged((values) => {
    if (HAPTIC_FEEDBACK_SETTING_KEY in values) {
      enabled = hapticsEnabledFrom(values[HAPTIC_FEEDBACK_SETTING_KEY]);
    }
  }).catch(() => {});

  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!enabled || !shouldFireHapticPointerDown(event)) return;
      const command = hapticCommand(hapticTarget(event)?.dataset.haptic);
      // Feedback is garnish: a failed call must never surface or block the tap.
      if (command) invoke(command.cmd, command.args).catch(() => {});
    },
    { capture: true, passive: true },
  );
}
