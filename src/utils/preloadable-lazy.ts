import { lazy, type ComponentType } from "react";

/**
 * `lazy`, plus a `preload()` that fetches the chunk ahead of time. Once the
 * chunk is in, the first render of the route gets the module synchronously
 * (a thenable that resolves on the spot), so React never shows the fallback.
 * That matters more than the fetch: a route that suspends at all is held back
 * by React's fallback throttle (~300 ms) before it may paint its content, which
 * was most of the wait between clicking a book and the reader starting to open.
 */
export function preloadableLazy<Props>(load: () => Promise<{ default: ComponentType<Props> }>) {
  type Module = { default: ComponentType<Props> };
  let loaded: Module | null = null;
  let pending: Promise<Module> | null = null;
  const preload = () => {
    pending ??= load().then((module) => (loaded = module), (error: unknown) => {
      pending = null;
      throw error;
    });
    return pending;
  };
  const Component = lazy(() => {
    const module = loaded;
    if (!module) return preload();
    return { then: (resolve: (value: Module) => void) => resolve(module) } as Promise<Module>;
  });
  return Object.assign(Component, { preload });
}

/** Run `task` once the page has had a quiet moment (no `requestIdleCallback` on Safari). */
export function whenIdle(task: () => void): () => void {
  const idle = (window as { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof idle === "function") {
    const id = idle(task, { timeout: 2000 });
    return () => (window as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(id);
  }
  const id = window.setTimeout(task, 1000);
  return () => window.clearTimeout(id);
}
