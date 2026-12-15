import { UNSAFE_createBrowserHistory as createBrowserHistory } from "react-router";
import { routeMotion, runRouteTransition, shouldSkipRouteTransition, viewTransitionsAvailable, waitForRouteCommit } from "../components/route-motion";
import { getCachedBook } from "../hooks/useBooks";
import { bookCoverSrc } from "./book-cover";
import { cancelBookOpenMorph, isBookOpenMorphActive, runBookOpenMorph } from "./book-open-morph";
import { acquireBookMorphIsolation, cancelBookReturnMorph, runBookReturnMorph } from "./book-return-morph";
import { nameBookCover, type BookCoverSnapshot } from "./book-transition";

type BrowserHistory = ReturnType<typeof createBrowserHistory>;
type Listener = Parameters<BrowserHistory["listen"]>[0];

function fallbackCoverSnapshot(bookId: string): BookCoverSnapshot | null {
  const book = getCachedBook(bookId);
  if (!book) return null;
  return {
    coverSrc: bookCoverSrc(book),
    title: book.title,
    borderRadius: "",
  };
}

/**
 * The router's history, with every location change played as a page
 * transition.
 *
 * Wrapping `listen` is the one place every navigation passes through — a
 * `navigate()` anywhere in the app, `navigate(-1)`, the mouse's back button —
 * and it runs before the router has re-rendered anything, which is what a
 * view transition or pure-GPU cover return morph needs.
 *
 * Under a finger, push and pop stay the touch slide `App` plays with
 * `element.animate` (unchanged from before this file existed); `book-open`
 * is the compositor cover flight of `book-open-morph.ts` (desktop keeps the O3
 * View Transition with frozen glass backdrop), and `book-close` runs
 * the pure-GPU compositor cover-return flight (`book-return-morph.ts`) without
 * `startViewTransition` full-screen snapshot stalls.
 */
export function createTransitionHistory({ standalone }: { standalone: boolean }): BrowserHistory {
  const history = createBrowserHistory({ window, v5Compat: true });
  const listen = history.listen.bind(history);
  let lastPath = history.location.pathname;
  let lastHref = `${history.location.pathname}${history.location.search}${history.location.hash}`;

  history.listen = (listener: Listener) => listen((update) => {
    const from = lastPath;
    const to = update.location.pathname;
    const toHref = `${to}${update.location.search}${update.location.hash}`;
    // A rapid second tap on the same cover while its open flight is already
    // running must not cancel the in-flight animation into a hard flash.
    if (toHref === lastHref && isBookOpenMorphActive()) {
      return;
    }
    // Applies a route change a running open flight still held back, before this one.
    cancelBookOpenMorph();
    cancelBookReturnMorph();
    lastPath = to;
    lastHref = toHref;
    const kind = routeMotion(update.action, from, to, { standalone });
    const coarse = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    if (!kind || (coarse && (kind === "push" || kind === "pop"))) {
      listener(update);
      return;
    }
    // Book open/close under reduced motion cuts immediately with zero animation.
    if (shouldSkipRouteTransition(kind)) {
      nameBookCover(null);
      listener(update);
      return;
    }
    // Book close runs as a pure-GPU cached cover flight (works even without
    // View Transitions and avoids full-page iframe snapshot freezes).
    if (kind === "book-close") {
      const bookId = decodeURIComponent(from.split("/")[2] ?? "");
      runBookReturnMorph({
        bookId,
        fallbackCover: fallbackCoverSnapshot(bookId),
        updateRoute: async () => {
          const committed = waitForRouteCommit();
          listener(update);
          await committed;
        },
        onFinish: () => nameBookCover(null),
      });
      return;
    }
    // Book open under a finger: the reverse cover flight, pure WAAPI on the
    // compositor. No full-page snapshot and nothing frozen while the reader
    // route commits; works on WebKit builds without view transitions too.
    if (kind === "book-open" && coarse) {
      const bookId = decodeURIComponent(to.split("/")[2] ?? "");
      runBookOpenMorph({
        bookId,
        fallbackCover: fallbackCoverSnapshot(bookId),
        updateRoute: async () => {
          const committed = waitForRouteCommit();
          listener(update);
          await committed;
        },
        onFinish: () => nameBookCover(null),
      });
      return;
    }
    // No view transitions (macOS 12): cut immediately for non-book-close routes.
    if (!viewTransitionsAvailable()) {
      nameBookCover(null);
      listener(update);
      return;
    }
    const releaseMorphIsolation = kind === "book-open" ? acquireBookMorphIsolation() : null;
    runRouteTransition(
      kind,
      async () => {
        const committed = waitForRouteCommit();
        listener(update);
        await committed;
      },
      {
        onFinish: () => {
          releaseMorphIsolation?.();
          nameBookCover(null);
        },
      },
    );
  });
  return history;
}
