import type { PageTurnAnimation } from "./ReaderSettings";

export type PageTurnTransitionAnimation = PageTurnAnimation | "none";

const pageTurnQueues = new WeakMap<HTMLElement, Promise<void>>();

type NativeTurnKind = "text" | "foliate" | null;

function nativeTurnKind(viewport: HTMLElement, animation: PageTurnAnimation): NativeTurnKind {
  if (viewport.querySelector(".text-book-reader")) {
    return animation === "slide" ? "text" : null;
  }
  const view = viewport.querySelector("foliate-view") as (Element & {
    renderer?: Element | null;
  }) | null;
  // Reflowable EPUB (`foliate-paginator`) runs P2 cover, P1 slide, and P3 light
  // natively on the GPU compositor without full-screen View Transition snapshots.
  return view?.renderer?.localName === "foliate-paginator" ? "foliate" : null;
}

export function supportsDocumentViewTransitions(doc: Document = document): boolean {
  return typeof (doc as Document & { startViewTransition?: unknown }).startViewTransition === "function";
}

export function prefersReducedMotion(view: Window | null = window): boolean {
  return view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** A page-turn token (`--page-turn`, `--page-turn-cover`, `--page-turn-light` in index.css) in milliseconds. */
function turnMs(
  viewport: HTMLElement,
  name: "--page-turn" | "--page-turn-cover" | "--page-turn-light",
  fallback: number,
): number {
  const view = viewport.ownerDocument.defaultView;
  const raw = view?.getComputedStyle(viewport.ownerDocument.documentElement).getPropertyValue(name).trim() ?? "";
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? (raw.endsWith("ms") ? value : value * 1000) : fallback;
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

async function runManualSlide(
  viewport: HTMLElement,
  direction: "previous" | "next",
  turn: () => void | Promise<void>,
  style: "slide" | "light" = "slide",
): Promise<void> {
  const outClass = `reader-page-${style}-out-${direction}`;
  const inClass = `reader-page-${style}-in-${direction}`;
  const total = style === "light"
    ? turnMs(viewport, "--page-turn-light", 180)
    : turnMs(viewport, "--page-turn", 300);
  viewport.classList.add(outClass);
  await wait(total / 3);
  await turn();
  viewport.classList.remove(outClass);
  viewport.classList.add(inClass);
  await wait((total * 2) / 3);
}

async function performPageTurnTransition({
  animation,
  direction,
  viewport,
  turn,
}: {
  animation: PageTurnTransitionAnimation;
  direction: "previous" | "next";
  viewport: HTMLElement | null;
  turn: () => void | Promise<void>;
}): Promise<void> {
  const reducedMotion = prefersReducedMotion(viewport?.ownerDocument.defaultView ?? window);
  if (!viewport || reducedMotion || animation === "none") {
    await turn();
    return;
  }

  const nativeTurn = nativeTurnKind(viewport, animation);
  if (nativeTurn) {
    await turn();
    if (nativeTurn === "text") {
      // Text scrollTo() is synchronous, so wait for smooth scrolling before a
      // queued rapid press computes its next spread.
      await wait(turnMs(viewport, "--page-turn", 300));
    }
    return;
  }

  // Fixed-layout PDF and TXT non-slide modes use lightweight CSS transitions
  // without calling `document.startViewTransition` (avoiding 3× full-screen snapshots).
  viewport.dataset.pageTurnActive = "true";
  const clear = () => {
    delete viewport.dataset.pageTurnActive;
    viewport.classList.remove(
      "reader-page-cover-next",
      "reader-page-cover-previous",
      "reader-page-slide-out-next",
      "reader-page-slide-out-previous",
      "reader-page-slide-in-next",
      "reader-page-slide-in-previous",
      "reader-page-light-out-next",
      "reader-page-light-out-previous",
      "reader-page-light-in-next",
      "reader-page-light-in-previous",
    );
  };

  try {
    if (animation === "cover") {
      await turn();
      const cls = direction === "next" ? "reader-page-cover-next" : "reader-page-cover-previous";
      viewport.classList.add(cls);
      await wait(turnMs(viewport, "--page-turn-cover", 280));
      return;
    }
    if (animation === "light") {
      await runManualSlide(viewport, direction, turn, "light");
      return;
    }
    await runManualSlide(viewport, direction, turn, "slide");
  } finally {
    clear();
  }
}

export function runPageTurnTransition(options: {
  animation: PageTurnTransitionAnimation;
  direction: "previous" | "next";
  viewport: HTMLElement | null;
  turn: () => void | Promise<void>;
}): Promise<void> {
  const { viewport } = options;
  if (!viewport) return performPageTurnTransition(options);

  const previous = pageTurnQueues.get(viewport) ?? Promise.resolve();
  const scheduled = previous
    .catch(() => {})
    .then(() => performPageTurnTransition(options));
  pageTurnQueues.set(viewport, scheduled);
  void scheduled.finally(() => {
    if (pageTurnQueues.get(viewport) === scheduled) pageTurnQueues.delete(viewport);
  }).catch(() => {});
  return scheduled;
}
