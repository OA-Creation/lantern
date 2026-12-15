import type { PageTurnAnimation } from "./ReaderSettings";
import { pageTurnAnimationsFor } from "../pages/reader/useReaderSettingsSync.ts";
import { isIosPhoneFormFactor } from "../services/platform.ts";

type Translate = (key: string) => string;

/**
 * The page-turn effects, in the order both pickers list them:
 * - Desktop / iPad / Android: P2 覆盖 / P1 滑动 / 2B 仿真 / P3 轻滑.
 * - iPhone: 滑动 (default, native scroll-snap) / 仿真 (page curl).
 */
export function pageTurnAnimationOptions(
  t: Translate,
  iosPhone: boolean = isIosPhoneFormFactor(),
) {
  const labels: Record<PageTurnAnimation, string> = {
    cover: t("readerSettings.animationCover"),
    slide: t("readerSettings.animationSlide"),
    curl: t("readerSettings.animationCurl"),
    light: t("readerSettings.animationLight"),
  };
  return pageTurnAnimationsFor(iosPhone).map((value) => ({ value, label: labels[value] }));
}

export function scrollChapterJoinOptions(t: Translate) {
  return [
    { value: "continuous", label: t("readerSettings.chapterJoinContinuous") },
    { value: "pause", label: t("readerSettings.chapterJoinPause") },
  ];
}
