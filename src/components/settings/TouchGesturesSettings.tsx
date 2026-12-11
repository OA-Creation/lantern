import { useTranslation } from "react-i18next";
import { ChevronRight } from "../icons.ts";
import { openSettings } from "../settings-open";
import { SettingsGroup } from "./SettingsRow";

export type TouchGestureId =
  | "turn-pages"
  | "reader-menu"
  | "lookup-dismiss"
  | "highlight-ask"
  | "zoom-illustrations"
  | "settings-back";

export interface TouchGestureItemCopy {
  readonly id: TouchGestureId;
  readonly title: string;
  readonly hint: string;
  readonly actionLabel?: string;
}

export interface TouchGesturesLocaleCopy {
  readonly groupLabel: string;
  readonly footnote: string;
  readonly items: readonly TouchGestureItemCopy[];
}

/**
 * Bilingual touch-gesture reference for mobile handhelds.
 * Every `hint` stays within <= 18 Chinese chars / <= 42 English chars so
 * `.settings-hint` never overflows.
 */
const TOUCH_GESTURES_COPY: Readonly<Record<"zh" | "en", TouchGesturesLocaleCopy>> = {
  zh: {
    groupLabel: "触控与手势",
    footnote: "手势在竖屏与横屏下均可使用，无需外接键盘。",
    items: [
      {
        id: "turn-pages",
        title: "左右翻页",
        hint: "轻点两侧或左右横滑，横竖屏一致",
        actionLabel: "单手翻页区",
      },
      {
        id: "reader-menu",
        title: "唤起与收起菜单",
        hint: "在屏幕中间双击，不误触查词",
      },
      {
        id: "lookup-dismiss",
        title: "点词查词与收起卡片",
        hint: "轻点单词查词，轻点正文收起浮层",
      },
      {
        id: "highlight-ask",
        title: "划线、批注与提问",
        hint: "长按文字并拖动选区",
      },
      {
        id: "zoom-illustrations",
        title: "插图全屏缩放",
        hint: "双击插图全屏，双指缩放可切原图",
      },
      {
        id: "settings-back",
        title: "打开设置与返回",
        hint: "在首页或设置子页向右滑动",
      },
    ],
  },
  en: {
    groupLabel: "Touch & gestures",
    footnote: "Gestures work in both portrait and landscape without a keyboard.",
    items: [
      {
        id: "turn-pages",
        title: "Turn pages",
        hint: "Tap left or right side, or swipe across",
        actionLabel: "One-hand zones",
      },
      {
        id: "reader-menu",
        title: "Reader menu",
        hint: "Double-tap center; won't trigger lookup",
      },
      {
        id: "lookup-dismiss",
        title: "Look up & dismiss",
        hint: "Tap word to look up; tap prose to dismiss",
      },
      {
        id: "highlight-ask",
        title: "Highlight & ask",
        hint: "Long-press and drag across words",
      },
      {
        id: "zoom-illustrations",
        title: "Zoom illustrations",
        hint: "Double-tap illustration to zoom & pan",
      },
      {
        id: "settings-back",
        title: "Settings & back",
        hint: "Swipe right to open settings or go back",
      },
    ],
  },
};

function GestureDiagram({ kind }: { kind: TouchGestureId }) {
  const common = {
    width: 24,
    height: 24,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.4,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };

  switch (kind) {
    case "turn-pages":
      return (
        <svg {...common}>
          <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
          <rect x="3.8" y="5.3" width="4.2" height="13.4" rx="1.5" fill="currentColor" fillOpacity="0.14" stroke="none" />
          <rect x="16" y="5.3" width="4.2" height="13.4" rx="1.5" fill="currentColor" fillOpacity="0.14" stroke="none" />
          <path d="M9 12h6" />
          <path d="M11 10l-2 2 2 2" />
          <path d="M13 10l2 2-2 2" />
        </svg>
      );
    case "reader-menu":
      return (
        <svg {...common}>
          <rect x="4" y="3.5" width="16" height="17" rx="2.5" />
          <path d="M7.5 6.5h9" strokeOpacity="0.55" />
          <path d="M7.5 17.5h9" strokeOpacity="0.55" />
          <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="3.4" strokeOpacity="0.6" />
        </svg>
      );
    case "lookup-dismiss":
      return (
        <svg {...common}>
          <path d="M4.5 7h15" strokeOpacity="0.45" />
          <rect x="4.5" y="10" width="7.5" height="3.6" rx="1.4" fill="currentColor" fillOpacity="0.18" stroke="none" />
          <path d="M5.5 11.8h5.5" />
          <path d="M14.5 11.8h5" strokeOpacity="0.45" />
          <circle cx="10.5" cy="15.8" r="2.2" />
          <path d="M4.5 18.5h3.5" strokeOpacity="0.45" />
          <path d="M14.8 18.5h4.7" strokeOpacity="0.45" />
        </svg>
      );
    case "highlight-ask":
      return (
        <svg {...common}>
          <rect x="5" y="8.5" width="14" height="5" rx="1.5" fill="currentColor" fillOpacity="0.16" stroke="none" />
          <path d="M5 7v8" />
          <circle cx="5" cy="6.2" r="1.2" fill="currentColor" stroke="none" />
          <path d="M19 8v8" />
          <circle cx="19" cy="16.8" r="1.2" fill="currentColor" stroke="none" />
          <path d="M7.5 11h9" />
          <path d="M7.5 17.5h6.5" strokeOpacity="0.5" />
        </svg>
      );
    case "zoom-illustrations":
      return (
        <svg {...common}>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
          <circle cx="8.2" cy="9.2" r="1.3" fill="currentColor" fillOpacity="0.35" stroke="none" />
          <path d="M5 17.2l4.2-4.2 2.8 2.6 2.2-2 4.8 3.6" strokeOpacity="0.55" />
          <path d="M14.5 7.5h3v3" />
          <path d="M17.5 7.5l-3.6 3.6" />
        </svg>
      );
    case "settings-back":
      return (
        <svg {...common}>
          <path d="M5.5 4.5v15" strokeOpacity="0.5" />
          <rect x="4" y="5.5" width="3" height="13" rx="1.2" fill="currentColor" fillOpacity="0.14" stroke="none" />
          <path d="M8 12h10.5" />
          <path d="M14.8 8.5L18.5 12l-3.7 3.5" />
        </svg>
      );
  }
}

interface TouchGesturesSettingsProps {
  onOpenPagingSettings?: () => void;
}

export default function TouchGesturesSettings({
  onOpenPagingSettings,
}: TouchGesturesSettingsProps = {}) {
  const { i18n } = useTranslation();
  const isZh = (i18n.language || "").toLowerCase().startsWith("zh");
  const copy = isZh ? TOUCH_GESTURES_COPY.zh : TOUCH_GESTURES_COPY.en;
  const openPaging = onOpenPagingSettings ?? (() => openSettings({ section: "reading", view: "paging" }));

  return (
    <div data-touch-gestures-settings="true">
      <SettingsGroup label={copy.groupLabel} footnote={copy.footnote}>
        {copy.items.map((item) => (
          <div
            key={item.id}
            data-touch-gesture={item.id}
            className="settings-row flex items-start gap-3 py-3"
          >
            <div
              aria-hidden="true"
              className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-item bg-bg-input text-accent-text"
            >
              <GestureDiagram kind={item.id} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="settings-title">{item.title}</p>
                {item.actionLabel && (
                  <button
                    type="button"
                    data-touch-gesture-action="one-hand-zones"
                    data-haptic="light"
                    onClick={openPaging}
                    className="pressable inline-flex items-center gap-0.5 rounded-full bg-bg-input px-2.5 py-1 text-caption font-medium text-accent-text hover:bg-accent-bg touch:min-h-8"
                  >
                    <span>{item.actionLabel}</span>
                    <ChevronRight size={12} />
                  </button>
                )}
              </div>
              <p className="settings-hint mt-0.5">{item.hint}</p>
            </div>
          </div>
        ))}
      </SettingsGroup>
    </div>
  );
}
