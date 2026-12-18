/**
 * Native iOS / iPadOS system share sheet (`UIActivityViewController`) bridge
 * for sharing selected text from the reader selection menu.
 *
 * Non-iOS platforms (macOS, Windows, Linux, Android) currently have no native
 * text-share bridge and hide the menu item via `supportsNativeTextShare`.
 */

import { platform, type PlatformCapabilities } from "../platform.ts";
import { invokeNativeChrome, isNativeChromeActive, type ChromeRect } from "./core.ts";

export interface PresentShareSheetOptions {
  text: string;
  anchorRect?: ChromeRect | null;
}

/**
 * Whether this platform supports native text sharing from the reader selection
 * menu. Exported with an optional capabilities parameter for unit tests.
 */
export function supportsNativeTextShare(
  capabilities: Pick<PlatformCapabilities, "hasNativeChrome"> = platform,
): boolean {
  return capabilities.hasNativeChrome;
}

/**
 * Presents the native iOS / iPadOS `UIActivityViewController` for `text`.
 * On iPad, `anchorRect` (in WebView CSS pixels) anchors the popover to the
 * selected text so presentation never crashes.
 */
export async function presentNativeShareSheet(
  options: PresentShareSheetOptions,
): Promise<boolean> {
  const text = options.text.trim();
  if (!text || !isNativeChromeActive()) return false;
  await invokeNativeChrome("present_share_sheet", {
    text,
    anchorRect: options.anchorRect ?? null,
  });
  return true;
}
