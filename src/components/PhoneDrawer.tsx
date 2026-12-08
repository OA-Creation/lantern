import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, CheckCircle2, FolderOpen, type IconComponent } from "./icons.ts";
import Block from "./ui/Block";
import LanternLogo from "./LanternLogo";
import { WORKSPACES } from "./workspaces";
import { memoRowBadgeCount } from "./sidebar-badges";
import { pushKeyLayer } from "./layer-stack";
import { focusFirstElement, trapTabKey } from "./focus-trap";
import { avatarInitials } from "../utils/avatar-initials";
import type { Collection } from "../hooks/useCollections";
import {
  useDrawerGesture,
  DRAWER_EDGE_ZONE_PX,
  DRAWER_SETTLE_MS,
  type DrawerGestureState,
} from "../hooks/useDrawerGesture";

interface PhoneDrawerProps {
  activeFilter: string;
  onFilterChange: (filter: string) => void;
  bookCounts: { reading: number; finished: number };
  collections: readonly Collection[];
  dueForReviewCount: number;
  userName: string;
  onOpenSettings: () => void;
}

/** Only the fallback for a panel that has not been measured yet. */
const DRAWER_WIDTH_PX = 300;

/**
 * Set once from JSX and never written again, so React's diff never fights the
 * imperative writes below. The drawer starts closed, one panel-width to the left.
 */
const CLOSED_PANEL_STYLE = { transform: "translate3d(-100%, 0, 0)" } as const;
const CLOSED_SCRIM_STYLE = { opacity: 0, pointerEvents: "none" } as const;
const EDGE_ZONE_STYLE = { width: DRAWER_EDGE_ZONE_PX } as const;

/**
 * The phone's side drawer on the home screen: pulled out from the left edge
 * (or by nothing else — the tab bar stays the everyday way around), it lists
 * the five workspaces, the shelf's filters and collections, and settings. The
 * gesture is the one the drawer had before #158 (`useDrawerGesture`): opening
 * starts only in the 20px edge strip, closing from anywhere on the drawer or
 * its scrim; the direction lock gives vertical scrolls back to the page.
 *
 * Only pointers that start on the edge strip, the scrim or the panel are the
 * drawer's: a full-screen layer over the home screen (settings, with its own
 * edge swipe back) sits above the strip and never reaches it.
 */
export default function PhoneDrawer({
  activeFilter,
  onFilterChange,
  bookCounts,
  collections,
  dueForReviewCount,
  userName,
  onOpenSettings,
}: PhoneDrawerProps) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const edgeRef = useRef<HTMLDivElement>(null);
  // The gesture never measures the DOM; reading `offsetWidth` inside a
  // pointermove would force a layout on every frame of the drag.
  const travelRef = useRef(DRAWER_WIDTH_PX);
  const drawer = useDrawerGesture({ width: () => travelRef.current });
  const { open, setOpen } = drawer;

  // Every frame of a drag is written straight to the panel's and the scrim's
  // style; React only hears when the drawer settles open or closed.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const scrim = scrimRef.current;
    if (!panel || !scrim) return;
    const measure = () => {
      travelRef.current = panel.offsetWidth || DRAWER_WIDTH_PX;
    };
    const paint = (state: DrawerGestureState) => {
      const settle = state.dragging ? "none" : `${DRAWER_SETTLE_MS}ms var(--ease-out-soft)`;
      panel.style.transition = state.dragging ? "none" : `transform ${settle}`;
      panel.style.transform = `translate3d(${(state.fraction - 1) * travelRef.current}px, 0, 0)`;
      scrim.style.transition = state.dragging ? "none" : `opacity ${settle}`;
      scrim.style.opacity = String(state.fraction);
      // A transparent scrim would still swallow every tap on the page.
      scrim.style.pointerEvents = state.fraction > 0 ? "auto" : "none";
    };
    measure();
    paint(drawer.getState());
    const unsubscribe = drawer.subscribe(paint);
    window.addEventListener("resize", measure);
    return () => {
      unsubscribe();
      window.removeEventListener("resize", measure);
    };
  }, [drawer]);

  // Pointers are followed on the window, because a drag that starts at the edge
  // crosses the whole page. Nothing is captured or prevented until the
  // controller claims one; a claimed drag swallows the click that ends it, so
  // releasing over a row does not also pick that row.
  useEffect(() => {
    let swallowClick = false;
    const ours = (target: EventTarget | null) =>
      target instanceof Node &&
      [edgeRef.current, scrimRef.current, panelRef.current].some((el) => el?.contains(target));
    const input = (event: PointerEvent) => ({ pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY });
    const down = (event: PointerEvent) => {
      swallowClick = false;
      if (!ours(event.target)) return;
      drawer.onPointerDown(input(event));
    };
    const move = (event: PointerEvent) => {
      drawer.onPointerMove(input(event));
      if (drawer.getState().dragging) swallowClick = true;
    };
    const up = (event: PointerEvent) => drawer.onPointerUp(input(event));
    const cancel = (event: PointerEvent) => drawer.onPointerCancel(input(event));
    const click = (event: MouseEvent) => {
      if (!swallowClick) return;
      swallowClick = false;
      event.stopPropagation();
      event.preventDefault();
    };
    window.addEventListener("pointerdown", down);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("click", click, true);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("click", click, true);
    };
  }, [drawer]);

  // Open, the drawer is a layer: Escape closes it, Tab stays inside, focus goes
  // in and comes back to where it was.
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusFirstElement(panel);
    const pop = pushKeyLayer({
      onEscape: () => setOpen(false),
      onTab: (event) => trapTabKey(event, panel),
    });
    return () => {
      pop();
      if (panel?.contains(document.activeElement)) opener?.focus({ preventScroll: true });
    };
  }, [open, setOpen]);

  const pick = (filter: string) => {
    setOpen(false);
    onFilterChange(filter);
  };

  // 全部 is the first workspace row already; the shelf list starts after it.
  const shelves: { id: string; label: string; icon: IconComponent; count: number }[] = [
    { id: "reading", label: t("shelf.reading"), icon: BookOpen, count: bookCounts.reading },
    { id: "finished", label: t("shelf.finished"), icon: CheckCircle2, count: bookCounts.finished },
    ...collections.map((c) => ({ id: `collection:${c.id}`, label: c.name, icon: FolderOpen, count: c.book_count })),
  ];
  const name = userName || t("settings.general.displayNameDefault");

  return (
    <>
      {/* The only place a closed drawer is pulled from. `pan-y` leaves vertical
          scrolling to the browser and keeps the sideways drag for the drawer. */}
      <div ref={edgeRef} aria-hidden="true" style={EDGE_ZONE_STYLE} className="fixed inset-y-0 left-0 z-40 touch-pan-y" />
      <div
        ref={scrimRef}
        aria-hidden="true"
        onClick={() => setOpen(false)}
        style={CLOSED_SCRIM_STYLE}
        // design-exempt: the drawer's scrim follows the finger; not a dialog
        className="fixed inset-0 z-(--layer-screen) touch-none bg-overlay"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("drawer.label")}
        // Closed, it is off-screen rather than gone; `inert` keeps it out of the
        // tab order and the accessibility tree meanwhile.
        inert={!open}
        style={CLOSED_PANEL_STYLE}
        className="fixed inset-y-0 left-0 z-(--layer-screen) flex w-[300px] max-w-[85%] touch-pan-y flex-col overflow-y-auto overscroll-contain bg-bg-page pl-[max(12px,var(--spacing-safe-left))] pr-3 pt-[calc(var(--spacing-safe-top)+12px)] pb-[calc(var(--spacing-safe-bottom)+12px)] shadow-popover outline-none"
      >
        <div className="mb-4 flex items-center gap-2.5 px-2">
          <div className="size-7 shrink-0 overflow-hidden rounded-item">
            {/* design-exempt: the app's logo, not an icon */}
            <LanternLogo size={28} className="block object-cover" />
          </div>
          {/* design-exempt: the app's name, the same in every language */}
          <span className="font-serif text-title font-semibold text-text-primary">Lantern</span>
        </div>

        <Block as="ul" divided>
          {WORKSPACES.map(({ filter, labelKey, icon, owns }) => {
            const badge = filter === "vocab" ? memoRowBadgeCount("vocab", dueForReviewCount) : null;
            const current = filter === "all" ? activeFilter === "all" : owns(activeFilter);
            return (
              <li key={filter}>
                <DrawerRow icon={icon} current={current} onClick={() => pick(filter)} label={t(labelKey)}>
                  {badge !== null && (
                    <span className="ml-auto text-caption text-accent-text">{t("sidebar.dueForReviewBadge", { count: badge })}</span>
                  )}
                </DrawerRow>
              </li>
            );
          })}
        </Block>

        <h2 className="mb-1.5 mt-5 px-4 text-caption font-semibold text-text-muted">{t("drawer.shelves")}</h2>
        <Block as="ul" divided>
          {shelves.map(({ id, label, icon, count }) => (
            <li key={id}>
              <DrawerRow icon={icon} current={activeFilter === id} onClick={() => pick(id)} label={label}>
                <span className="ml-auto shrink-0 text-caption tabular-nums text-text-muted">{count}</span>
              </DrawerRow>
            </li>
          ))}
        </Block>

        <div className="flex-1" />

        <Block className="mt-5">
          <button
            type="button"
            data-haptic="select"
            onClick={() => {
              setOpen(false);
              onOpenSettings();
            }}
            className="flex h-14 w-full cursor-pointer items-center gap-3 px-4 text-left"
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-text-primary font-serif text-caption font-semibold text-bg-page">
              {avatarInitials(name)}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-callout font-medium text-text-primary">{name}</span>
              <span className="block text-caption text-text-muted">{t("settings.title")}</span>
            </span>
          </button>
        </Block>
      </div>
    </>
  );
}

function DrawerRow({
  icon: Icon,
  label,
  current,
  onClick,
  children,
}: {
  icon: IconComponent;
  label: string;
  current: boolean;
  onClick: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      data-haptic="select"
      aria-current={current ? "page" : undefined}
      onClick={onClick}
      className={`flex h-11 w-full cursor-pointer items-center gap-3 px-4 text-left text-callout transition-colors duration-[var(--motion-instant)] ${
        current ? "bg-text-primary/[0.07] font-semibold text-accent-text" : "text-text-primary"
      }`}
    >
      <Icon size={20} aria-hidden="true" />
      <span className="min-w-0 truncate">{label}</span>
      {children}
    </button>
  );
}
