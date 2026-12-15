import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { PresenceLayer, usePresence } from "../presence";
import { useTranslation } from "react-i18next";
import {
  ArrowRight,
  BookA,
  BookOpen,
  Download,
  GraduationCap,
  Moon,
  Search,
  Settings,
  StickyNote,
  Sun,
} from "../icons.ts";
import { saveSetting } from "../../hooks/useSettings";
import { openSettings } from "../settings-open";
import { applyThemePreference } from "../settings/theme-preference";
import type { SettingsSection } from "../settings-destination";
import { platform } from "../../services/platform";
import { isNativeChromeActive, setOverlaySuppression } from "../../services/native-ios-chrome/core.ts";
import {
  activateNativeSearchTab,
  buildNativeSearchResultsPayload,
  clearNativeSearchResultsCache,
  subscribeNativeSearchRowSelect,
  subscribeNativeSearchState,
  syncNativeSearchResults,
} from "../../services/native-ios-chrome/search-tab.ts";
import { wantsNewWindow } from "../../utils/reader-open-mode";
import { OPEN_PALETTE_EVENT, requestLibraryAction } from "../library-actions";
import { isPaletteRowActivation, splitMatch, wrapIndex, type CommandSpec } from "./palette-model";
import {
  GROUP_LABEL_KEYS,
  useCommandPaletteEngine,
  type PaletteEngineRow,
  type PaletteRowIcon,
} from "./useCommandPaletteEngine";

function renderRowIcon(icon: PaletteRowIcon): ReactNode {
  switch (icon) {
    case "word":
      return <BookA size={16} />;
    case "book":
      return <BookOpen size={16} />;
    case "note":
      return <StickyNote size={16} />;
    case "import":
      return <Download size={16} />;
    case "review":
      return <GraduationCap size={16} />;
    case "workspace":
      return <ArrowRight size={16} />;
    case "theme-dark":
      return <Moon size={16} />;
    case "theme-light":
      return <Sun size={16} />;
    case "settings":
      return <Settings size={16} />;
  }
}

/**
 * ⌘K: one box that reaches books, saved words, notes and commands
 * (design v2 §5, the 「全局层」 row; canvas board 「v2 全局搜索与命令面板」).
 *
 * Mounted once per library window. Everything it finds comes from the local
 * database — nothing typed here goes to a model. Every action goes through
 * the same door its click would: the open-book gate, `useOpenBook`,
 * `openSettings`, and the library page's own action events.
 *
 * On iOS with native chrome (`isNativeChromeActive()`), runs headlessly and
 * streams all 4 sections to `NativeSearchResultsModule.swift` inside the
 * system `UISearchTab`; desktop and Android render the Web modal dialog.
 */
export default function CommandPalette() {
  const { t, i18n } = useTranslation();
  const nativeChrome = isNativeChromeActive();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const ownedSuppressionRef = useRef(false);

  const runCommand = useCallback((spec: CommandSpec) => {
    switch (spec.kind) {
      case "import": requestLibraryAction({ type: "import" }); break;
      case "review": requestLibraryAction({ type: "review" }); break;
      case "workspace": requestLibraryAction({ type: "filter", filter: spec.filter }); break;
      case "theme":
        // Same three steps as the 通用 → 主题 row: the setting, the local
        // mirror App.tsx boots from, and the document class.
        void saveSetting("theme", spec.to).catch(() => {});
        localStorage.setItem("lantern-theme", spec.to);
        applyThemePreference(spec.to);
        break;
      case "settings": openSettings(spec.section as SettingsSection); break;
    }
  }, []);

  const engine = useCommandPaletteEngine({ active: open, query, runCommand });
  const { rows, sections, rowsById, queryTrimmed } = engine;

  // Keep the most recent active row map across `searchStateChange(false) ->
  // searchRowSelect(id)` so dismissing native search before dispatching the
  // row action never loses the selected handler.
  const lastActiveRowsRef = useRef<Map<string, PaletteEngineRow>>(new Map());
  useEffect(() => {
    if (open && rowsById.size > 0) {
      lastActiveRowsRef.current = new Map(rowsById);
    }
  }, [open, rowsById]);

  const releaseNativeSearchSuppression = useCallback(() => {
    if (!ownedSuppressionRef.current) return;
    ownedSuppressionRef.current = false;
    void setOverlaySuppression({
      suppressedTop: false,
      suppressedBottom: false,
      suppressedTabs: false,
      reason: null,
    });
  }, []);

  const close = useCallback(() => setOpen(false), []);

  // ⌘K / Ctrl+K anywhere in the window toggles; the rail button and the home
  // search field ask through the event. On iOS native chrome, forward directly
  // to the native `UISearchTab`.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Either modifier, the same as ⌘, for settings in `SettingsHost`.
      if (event.key.toLowerCase() !== "k" || event.shiftKey || event.altKey) return;
      if (!event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      if (nativeChrome) {
        void activateNativeSearchTab();
      } else {
        setOpen((current) => !current);
      }
    };
    const onOpen = () => {
      if (nativeChrome) {
        void activateNativeSearchTab();
      } else {
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(OPEN_PALETTE_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(OPEN_PALETTE_EVENT, onOpen);
    };
  }, [nativeChrome]);

  // Native iOS `UISearchTab` event bridge (inert outside iOS Tauri WebView).
  useEffect(() => {
    if (!nativeChrome) return;
    let mounted = true;
    let unsubState: (() => void) | null = null;
    let unsubRow: (() => void) | null = null;

    void subscribeNativeSearchState(({ active, query: nextQuery }) => {
      if (!mounted) return;
      if (active) {
        if (!ownedSuppressionRef.current) {
          ownedSuppressionRef.current = true;
          void setOverlaySuppression({
            suppressedTop: true,
            suppressedBottom: true,
            suppressedTabs: false,
            reason: "native-search",
          });
        }
        setQuery(nextQuery);
        setOpen(true);
      } else {
        clearNativeSearchResultsCache();
        releaseNativeSearchSuppression();
        setOpen(false);
        setQuery("");
      }
    }).then((stop) => {
      if (mounted) unsubState = stop;
      else stop();
    });

    void subscribeNativeSearchRowSelect((rowId) => {
      if (!mounted) return;
      const row = lastActiveRowsRef.current.get(rowId);
      clearNativeSearchResultsCache();
      releaseNativeSearchSuppression();
      setOpen(false);
      setQuery("");
      row?.run();
    }).then((stop) => {
      if (mounted) unsubRow = stop;
      else stop();
    });

    return () => {
      mounted = false;
      unsubState?.();
      unsubRow?.();
      clearNativeSearchResultsCache();
      releaseNativeSearchSuppression();
    };
  }, [nativeChrome, releaseNativeSearchSuppression]);

  // Stream grouped 4-section results to Swift while native `UISearchTab` is active.
  useEffect(() => {
    if (!nativeChrome || !open) return;
    const payload = buildNativeSearchResultsPayload({
      query: queryTrimmed,
      sections,
      emptyText: t("palette.empty"),
      footerText: t("palette.localOnly"),
    });
    void syncNativeSearchResults(payload);
  }, [nativeChrome, open, queryTrimmed, sections, t, i18n.language]);

  // Web modal opening focus lifecycle (skipped on iOS native search).
  useEffect(() => {
    if (nativeChrome || !open) return;
    returnFocusRef.current = document.activeElement as HTMLElement | null;
    setQuery("");
    setSelected(0);
    window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      returnFocusRef.current?.focus?.({ preventScroll: true });
    };
  }, [nativeChrome, open]);

  useEffect(() => {
    if (nativeChrome) return;
    setSelected((index) => Math.min(index, Math.max(rows.length - 1, 0)));
  }, [nativeChrome, rows.length]);

  useEffect(() => {
    if (nativeChrome) return;
    listRef.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [nativeChrome, selected]);

  const runRow = (row: PaletteEngineRow | undefined, newWindow = false) => {
    if (!row) return;
    close();
    engine.runRow(row, newWindow);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setSelected((index) => wrapIndex(index, event.key === "ArrowDown" ? 1 : -1, rows.length));
    } else if (event.key === "Enter") {
      // Leave the IME's own Enter (accepting a candidate) untouched.
      if (!isPaletteRowActivation({
        key: event.key,
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.nativeEvent.keyCode,
      })) return;
      event.preventDefault();
      runRow(rows[selected], event.metaKey || event.ctrlKey);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Tab") {
      // One field, one list: focus has nowhere else to go inside the dialog.
      event.preventDefault();
    }
  };

  const presence = usePresence(!nativeChrome && open);
  if (nativeChrome || !presence.mounted) return null;

  const activeId = rows[selected] ? `palette-row-${selected}` : undefined;

  return (
    <PresenceLayer presence={presence}>
      <div
        className="motion-scrim fixed inset-0 z-(--layer-sheet) flex justify-center bg-overlay px-4 pt-[12vh]"
        onPointerDown={(event) => { if (event.target === event.currentTarget) close(); }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t("palette.label")}
          onKeyDown={onKeyDown}
          className="motion-palette surface-palette flex h-fit max-h-[min(76vh,calc(var(--app-viewport-height,100dvh)-12vh-16px))] w-full max-w-[640px] flex-col overflow-hidden"
        >
          <label className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-border-light px-4">
            <Search size={16} className="shrink-0 text-text-muted" />
            <input
              ref={inputRef}
              role="combobox"
              aria-expanded="true"
              aria-controls="palette-list"
              aria-activedescendant={activeId}
              aria-autocomplete="list"
              value={query}
              onChange={(event) => { setQuery(event.target.value); setSelected(0); }}
              placeholder={t("palette.placeholder")}
              className="min-w-0 flex-1 bg-transparent text-subhead text-text-primary outline-none placeholder:text-text-placeholder"
            />
            <kbd className="shrink-0 touch:hidden rounded border border-border bg-bg-page px-1.5 py-px font-sans text-micro text-text-muted">esc</kbd>
          </label>

          <div ref={listRef} id="palette-list" role="listbox" aria-label={t("palette.label")} className="min-h-0 overflow-y-auto px-1.5 pb-2 pt-1.5">
            {rows.length === 0 ? (
              <p className="px-3 py-6 text-center text-body text-text-muted">{t("palette.empty")}</p>
            ) : (
              rows.map((row, index) => {
                const groupStart = index === 0 || rows[index - 1].group !== row.group;
                const isSelected = index === selected;
                const [before, match, after] = row.highlight ? splitMatch(row.title, queryTrimmed) : [row.title, "", ""];
                return (
                  <div key={row.id}>
                    {groupStart && (
                      <div role="presentation" className="px-2.5 pb-0.5 pt-2.5 text-micro font-semibold tracking-[0.08em] text-text-muted">
                        {t(GROUP_LABEL_KEYS[row.group])}
                      </div>
                    )}
                    <div
                      id={`palette-row-${index}`}
                      data-index={index}
                      role="option"
                      aria-selected={isSelected}
                      onPointerMove={() => { if (!isSelected) setSelected(index); }}
                      onClick={(event) => runRow(row, wantsNewWindow(event, platform.id === "macos"))}
                      className={`flex cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 ${isSelected ? "bg-accent-bg" : ""}`}
                    >
                      <span className={`flex size-7 shrink-0 items-center justify-center rounded-[7px] ${isSelected ? "bg-bg-surface text-accent-text" : "bg-bg-muted text-text-muted"}`}>
                        {renderRowIcon(row.icon)}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className={`truncate text-text-primary ${row.group === "words" ? "font-serif text-subhead font-semibold" : row.group === "books" ? "font-serif text-body font-semibold" : "text-body"}`}>
                          {before}
                          {match && <mark className="bg-transparent text-accent-text">{match}</mark>}
                          {after}
                        </span>
                        {row.subtitle && <span className="truncate text-caption text-text-muted">{row.subtitle}</span>}
                      </span>
                      {isSelected && <span aria-hidden="true" className="shrink-0 text-caption text-text-muted touch:hidden">↵</span>}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border-light bg-bg-page px-3.5 py-2 text-caption text-text-muted">
            {/* Keys a phone does not have; the footer keeps only the promise. */}
            <span className="flex gap-3 touch:hidden">
              <span>↑ ↓ {t("palette.hint.move")}</span>
              <span>↵ {t("palette.hint.open")}</span>
              {rows[selected]?.runInNewWindow && (
                <span>{platform.id === "macos" ? "⌘↵" : "Ctrl ↵"} {t("palette.hint.newWindow")}</span>
              )}
            </span>
            <span className="truncate">{t("palette.localOnly")}</span>
          </div>
        </div>
      </div>
    </PresenceLayer>
  );
}
