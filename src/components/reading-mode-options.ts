import type { PageTurnAnimation } from "./ReaderSettings";
import { PAGE_TURN_ANIMATIONS } from "../pages/reader/useReaderSettingsSync.ts";

type Translate = (key: string) => string;

/** The page-turn effects, in the order both pickers list them (P2 覆盖 / P1 滑动 / 2B 仿真 / P3 轻滑). */
export function pageTurnAnimationOptions(t: Translate) {
  const labels: Record<PageTurnAnimation, string> = {
    cover: t("readerSettings.animationCover"),
    slide: t("readerSettings.animationSlide"),
    curl: t("readerSettings.animationCurl"),
    light: t("readerSettings.animationLight"),
  };
  return PAGE_TURN_ANIMATIONS.map((value) => ({ value, label: labels[value] }));
}

export function scrollChapterJoinOptions(t: Translate) {
  return [
    { value: "continuous", label: t("readerSettings.chapterJoinContinuous") },
    { value: "pause", label: t("readerSettings.chapterJoinPause") },
  ];
}
