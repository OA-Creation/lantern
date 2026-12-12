/** A debounced call: runs `run` once a burst of calls goes quiet. */
export interface Debounced {
  (): void;
  /** Drop a pending run (on unmount). */
  cancel(): void;
}

/**
 * Trailing debounce: `run` fires `waitMs` after the last call. With
 * `maxWaitMs`, a burst that never goes quiet still fires at most `maxWaitMs`
 * after its first call, so a long stream of calls cannot hold `run` off
 * indefinitely.
 */
export function debounce(run: () => void, waitMs: number, maxWaitMs = Infinity): Debounced {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let burstStart: number | null = null;
  const fire = () => {
    timer = null;
    burstStart = null;
    run();
  };
  const call = (() => {
    const now = Date.now();
    if (burstStart === null) burstStart = now;
    if (timer !== null) clearTimeout(timer);
    const delay = Math.max(0, Math.min(waitMs, burstStart + maxWaitMs - now));
    timer = setTimeout(fire, delay);
  }) as Debounced;
  call.cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    burstStart = null;
  };
  return call;
}
