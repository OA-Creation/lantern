import { createContext } from "react";
import type { ConnectStep } from "./ConnectServiceFlow";
import type { NewServiceKind } from "./ai-add-target";

export type { ScreenSnapshot, StackDirection, StackEntry } from "./settings-stack-history.ts";
export { nextHistory } from "./settings-stack-history.ts";

/**
 * The phone's settings are a stack of pages pushed one over another
 * (docs/impls/settings-push-layers.md): 设置 › a home's list › a page › a
 * sub-page (生词辅助, AI service / model / connect, 自定义语音). Every level —
 * including sub-pages — is lifted to `SettingsModal` and stays genuinely
 * live-mounted as sibling frames with zero `cloneNode` snapshots.
 */
export type SettingsSubPageRoute =
  | { readonly kind: "passiveVocab" }
  | { readonly kind: "speechCustom" }
  | {
      readonly kind: "aiService";
      readonly serviceKey: string;
      readonly title?: string;
      readonly focusKey?: boolean;
    }
  | {
      readonly kind: "aiModel";
      readonly serviceKey: string;
      readonly serviceTitle?: string;
      readonly profileId: string;
      readonly title?: string;
    }
  | {
      readonly kind: "aiConnect";
      readonly serviceKind?: NewServiceKind;
      readonly query?: string;
      readonly nonce: number;
      readonly step: ConnectStep;
    };

export interface SettingsSubPageEntry {
  /** Which page, for the stack's history; the title can change under it. */
  readonly id: string;
  readonly title: string;
  readonly onBack: () => void;
}

export interface SettingsStackApi {
  /** False on an inactive standby/leaving sibling frame. */
  readonly isActive: boolean;
  /** The lifted sub-page route this frame renders (`null` = pane root). */
  readonly subPageRoute: SettingsSubPageRoute | null;
  /** Push or pop a lifted sub-page on the phone stack (with live-frame spring). */
  readonly navigateSubPage: (next: SettingsSubPageRoute | null, options?: { animate?: boolean }) => void;
  /** Update the current sub-page route in-place without triggering a frame push/pop. */
  readonly replaceSubPage: (next: SettingsSubPageRoute | null) => void;
  /** A sub-page is on screen (or `null`: it has gone); called by `SettingsSubPageHeader`. */
  readonly setSubPage: (entry: SettingsSubPageEntry | null) => void;
}

/** Present only on the phone layout; the desktop dialog draws its sub-page headers itself. */
export const SettingsStackContext = createContext<SettingsStackApi | null>(null);

const NOOP = () => {};

/**
 * Stack context given to an inactive live frame (underneath for a push/swipe,
 * or sliding away on a pop): non-null so `SettingsSubPageHeader` stays hidden,
 * no-op so the leaving frame cannot overwrite the active frame's state.
 */
export function createInactiveStackApi(
  subPageRoute: SettingsSubPageRoute | null,
): SettingsStackApi {
  return {
    isActive: false,
    subPageRoute,
    navigateSubPage: NOOP,
    replaceSubPage: NOOP,
    setSubPage: NOOP,
  };
}

export const INACTIVE_STACK_API: SettingsStackApi = createInactiveStackApi(null);

/** Stable frame key for a pane (or a lifted sub-page inside it). */
export function subPageFrameKey(
  paneKey: string,
  route: SettingsSubPageRoute | null,
): string {
  if (!route) return paneKey;
  switch (route.kind) {
    case "passiveVocab":
      return `${paneKey}/passiveVocab`;
    case "speechCustom":
      return `${paneKey}/custom`;
    case "aiService":
      return `${paneKey}/service:${route.serviceKey}`;
    case "aiModel":
      return `${paneKey}/model:${route.profileId}`;
    case "aiConnect":
      return `${paneKey}/connect:${route.nonce}`;
  }
}

/**
 * Unique stack-history level key for a pane or lifted sub-page.
 * Distinct from `subPageFrameKey` only for multi-step `aiConnect`, which keeps
 * one mounted `ConnectServiceFlow` instance while advancing `kind -> key -> models`.
 */
export function subPageLevelKey(
  paneKey: string,
  route: SettingsSubPageRoute | null,
): string {
  if (!route) return paneKey;
  if (route.kind === "aiConnect") {
    return `${paneKey}/connect:${route.nonce}:${route.step}`;
  }
  return subPageFrameKey(paneKey, route);
}

/** Ancestor level keys between `paneKey` (inclusive) and the active sub-page (exclusive). */
export function subPageExtraAncestors(
  paneKey: string,
  route: SettingsSubPageRoute | null,
): string[] {
  if (!route) return [];
  switch (route.kind) {
    case "passiveVocab":
    case "speechCustom":
    case "aiService":
      return [paneKey];
    case "aiModel":
      return [paneKey, `${paneKey}/service:${route.serviceKey}`];
    case "aiConnect": {
      if (route.step === "kind") return [paneKey];
      const kindKey = `${paneKey}/connect:${route.nonce}:kind`;
      if (route.step === "key") return [paneKey, kindKey];
      const keyless = route.serviceKind === "ollama" || route.serviceKind === "lmstudio";
      if (keyless) return [paneKey, kindKey];
      return [paneKey, kindKey, `${paneKey}/connect:${route.nonce}:key`];
    }
  }
}

/**
 * The standby sub-page route to live-mount underneath `route` for swipe-back:
 * - `null` means mount the parent pane root (`subPageRoute = null`)
 * - a `SettingsSubPageRoute` means mount that sibling sub-page live underneath
 * - `"same-frame"` means `ConnectServiceFlow` owns the previous step in the same
 *   mounted instance (preserving form inputs) so no duplicate frame is mounted.
 */
export function standbySubPageRoute(
  route: SettingsSubPageRoute | null,
): SettingsSubPageRoute | null | "same-frame" {
  if (!route) return null;
  switch (route.kind) {
    case "passiveVocab":
    case "speechCustom":
    case "aiService":
      return null;
    case "aiModel":
      return {
        kind: "aiService",
        serviceKey: route.serviceKey,
        title: route.serviceTitle,
      };
    case "aiConnect": {
      if (route.step === "kind") return null;
      if (route.step === "key") {
        return { kind: "aiConnect", nonce: 0, step: "kind" };
      }
      const keyless = route.serviceKind === "ollama" || route.serviceKind === "lmstudio";
      if (keyless) {
        return { kind: "aiConnect", nonce: 0, step: "kind" };
      }
      return "same-frame";
    }
  }
}

/**
 * The base pane/list/root key for a level key (`root`, `list:<home>`, or
 * `pane:<section>:<view>`).
 */
export function frameKeyOf(levelKey: string): string {
  const slash = levelKey.indexOf("/");
  return slash >= 0 ? levelKey.slice(0, slash) : levelKey;
}

/** Marks the scroller inside the screen, so a live frame can restore scroll. */
export const STACK_SCROLLER_ATTR = "data-settings-scroller";

/** How far the page underneath moves left as a new one covers it, and how much it dims. */
export const UNDER_SHIFT = 0.28;
export const UNDER_DIM = 0.92;
