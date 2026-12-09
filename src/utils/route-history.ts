import { UNSAFE_createBrowserHistory as createBrowserHistory } from "react-router";
import { routeMotion, runRouteTransition, setRouteMotion, shouldSkipRouteTransition, viewTransitionsAvailable, waitForRouteCommit } from "../components/route-motion";
import { nameBookCover, nameCoverOf, nameReaderPage } from "./book-transition";

type BrowserHistory = ReturnType<typeof createBrowserHistory>;
type Listener = Parameters<BrowserHistory["listen"]>[0];

/**
 * The router's history, with every location change played as a page
 * transition.
 *
 * Wrapping `listen` is the one place every navigation passes through — a
 * `navigate()` anywhere in the app, `navigate(-1)`, the mouse's back button —
 * and it runs before the router has re-rendered anything, which is what a
 * view transition needs: the old page is snapshotted first, then the router's
 * own listener is called inside the transition's update.
 *
 * Under a finger, push and pop stay the touch slide `App` plays with
 * `element.animate` (unchanged from before this file existed); only the cover
 * transitions go through here.
 */
export function createTransitionHistory({ standalone }: { standalone: boolean }): BrowserHistory {
  const history = createBrowserHistory({ window, v5Compat: true });
  const listen = history.listen.bind(history);
  let lastPath = history.location.pathname;

  history.listen = (listener: Listener) => listen((update) => {
    const from = lastPath;
    const to = update.location.pathname;
    lastPath = to;
    const kind = routeMotion(update.action, from, to, { standalone });
    const coarse = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    if (!kind || (coarse && (kind === "push" || kind === "pop"))) {
      listener(update);
      return;
    }
    // No view transitions (macOS 12), or book open/close under reduced motion:
    // cut immediately with zero animation.
    if (!viewTransitionsAvailable() || shouldSkipRouteTransition(kind)) {
      nameBookCover(null);
      listener(update);
      return;
    }
    if (kind === "book-close") nameReaderPage();
    const bookId = kind === "book-close" ? decodeURIComponent(from.split("/")[2] ?? "") : "";
    runRouteTransition(
      kind,
      async () => {
        const committed = waitForRouteCommit();
        listener(update);
        await committed;
        // Landing on the cover the reader came from. If the origin cover is
        // off-screen (or not mounted on this route), fall back to an in-place
        // centered shrink-and-fade instead of flying to a wrong spot.
        if (kind === "book-close" && !(await coverAppears(bookId))) setRouteMotion("book-close-fallback");
      },
      { onFinish: () => nameBookCover(null) },
    );
  });
  return history;
}

/** Look for the cover for up to a few frames while the transition holds the old page on screen. */
async function coverAppears(bookId: string): Promise<boolean> {
  if (nameCoverOf(bookId)) return true;
  for (let tries = 0; tries < 6; tries += 1) {
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    if (nameCoverOf(bookId)) return true;
  }
  return false;
}
