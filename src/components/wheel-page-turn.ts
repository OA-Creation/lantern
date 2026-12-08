export type WheelTurnDirection = "previous" | "next";

export interface WheelPageTurnOptions {
  turn(direction: WheelTurnDirection): void;
  /** Return false to leave the event untouched, such as in scrolling mode. */
  isEnabled?(): boolean;
  /** Travel a gesture must cover before it turns, so jitter never pages. */
  triggerDistance?: number;
  /**
   * Silence that ends a gesture. Measured on a 120Hz trackpad: events inside a
   * gesture arrive 8–9ms apart and never gapped past 20ms even when a frame was
   * dropped, while putting fingers back down cancels the momentum and leaves a
   * 43–79ms hole before the new push. The threshold sits between those two.
   */
  quietMs?: number;
  /**
   * Floor on the interval between two turns. Silence is inferred from a clock,
   * and any clock can be misread; this bounds the damage when it is, so a
   * misread gap costs one extra page rather than a cascade of them.
   */
  minTurnGapMs?: number;
  /**
   * Clock for gap measurement. Must be one clock for every event the handler
   * sees — see the note on event.timeStamp in handleWheel.
   */
  now?(): number;
  /**
   * Whether the content under the wheel can still scroll natively in this
   * direction. A PDF page zoomed past the window is taller than the viewport:
   * the wheel scrolls through it first, and only a fresh gesture made at the
   * edge turns the page — the way Preview and PDF.js page mode do it.
   */
  canScroll?(axis: "x" | "y", sign: 1 | -1): boolean;
  /**
   * Whether a pixel-mode delta of a round 100/120px can be a mouse-wheel notch.
   * True only on Windows (WebView2); a fast macOS trackpad flick produces such
   * deltas too and must stay inside the gesture latch.
   */
  pixelNotches?: boolean;
  /** Heartbeat timer, injectable for tests. */
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export interface WheelPageTurnHandler {
  handleWheel(event: WheelEvent): void;
  reset(): void;
}

const LINE_DELTA_PX = 16;
/** Heartbeat period while a gesture is live. */
const HEARTBEAT_MS = 8;
/** A heartbeat this late means the main thread was blocked, not the hand idle. */
const HEARTBEAT_LATE_MS = 25;
/**
 * A gap this long ends a gesture even when no heartbeat could confirm it, so a
 * machine too busy to run timers on time can still start a new gesture.
 */
const MAX_UNCONFIRMED_GAP_MS = 700;

const PAGE_DELTA_PX = 360;

function normalizedDelta(event: WheelEvent): number {
  const dominant = Math.abs(event.deltaX) > Math.abs(event.deltaY)
    ? event.deltaX
    : event.deltaY;
  if (event.deltaMode === 1) return dominant * LINE_DELTA_PX;
  if (event.deltaMode === 2) return dominant * PAGE_DELTA_PX;
  return dominant;
}

function dominantAxis(event: WheelEvent): "x" | "y" {
  return Math.abs(event.deltaX) > Math.abs(event.deltaY) ? "x" : "y";
}

function isDiscreteWheelEvent(event: WheelEvent, delta: number, pixelNotches: boolean): boolean {
  // Touchpads report pixel travel so their momentum arrives as a continuous
  // stream. Line and page deltas represent physical wheel notches instead.
  if (event.deltaMode === 1 || event.deltaMode === 2) return true;

  // Chromium-based Windows webviews may normalize a physical wheel notch to
  // DOM_DELTA_PIXEL. Its 100/120px-sized, integer steps remain distinct from
  // the small pixel deltas emitted by a continuous touchpad stream.
  if (!pixelNotches) return false;
  const magnitude = Math.abs(delta);
  return event.deltaMode === 0
    && Number.isInteger(delta)
    && magnitude >= 100
    && magnitude % 20 === 0;
}

/**
 * One page per wheel gesture, where a gesture ends only when the event stream
 * falls silent.
 *
 * Reading the delta curve to tell a push apart from its momentum tail does not
 * work: macOS momentum decays far too slowly to separate from a steady hand
 * over any short window, so a decay test tuned to accept real scrolling also
 * accepts most of the tail, and one flick cascades into several pages. Silence
 * is the one signal that is not a judgement call — momentum keeps firing at the
 * display refresh rate right up until it stops, so it can never manufacture a
 * quiet gap, and it can never reverse either.
 *
 * So the latch is absolute: after a turn nothing else in the same gesture can
 * page, whatever the deltas do. The cost is that a second flick launched before
 * the previous tail dies is swallowed rather than risking a double turn.
 */
export function createWheelPageTurnHandler({
  turn,
  isEnabled,
  triggerDistance = 50,
  quietMs = 35,
  minTurnGapMs = 300,
  now = () => performance.now(),
  canScroll,
  pixelNotches = false,
  setTimer = (callback, ms) => setTimeout(callback, ms),
  clearTimer = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}: WheelPageTurnOptions): WheelPageTurnHandler {
  let lastEventAt = Number.NEGATIVE_INFINITY;
  let lastTurnAt = Number.NEGATIVE_INFINITY;
  let accumulated = 0;
  let fired = false;
  // This gesture already scrolled the content natively; it never turns.
  let scrolling = false;
  // A heartbeat ran on time after the stream fell quiet for `quietMs`.
  let quietConfirmed = true;
  let timer: unknown = null;

  const stopHeartbeat = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  // Silence is only real if the main thread was free to notice it. A PDF page
  // renders on the main thread a moment after it turns, and while it does the
  // momentum events queue up and then arrive all at once — a gap on the clock
  // that the hand never made. Each queued event used to read as a new gesture
  // and turn another page, every few hundred milliseconds, for as long as the
  // tail lasted. A heartbeat that fires on time inside the gap is the proof the
  // gap was real; one that fires late says the thread was stalled.
  const beat = (scheduledAt: number) => {
    timer = null;
    const at = now();
    if (at - scheduledAt - HEARTBEAT_MS > HEARTBEAT_LATE_MS) {
      timer = setTimer(() => beat(now()), HEARTBEAT_MS);
      return;
    }
    if (at - lastEventAt > quietMs) {
      quietConfirmed = true;
      return;
    }
    timer = setTimer(() => beat(at), HEARTBEAT_MS);
  };

  const reset = () => {
    stopHeartbeat();
    lastEventAt = Number.NEGATIVE_INFINITY;
    lastTurnAt = Number.NEGATIVE_INFINITY;
    accumulated = 0;
    fired = false;
    scrolling = false;
    quietConfirmed = true;
  };

  const handleWheel = (event: WheelEvent) => {
    if (event.ctrlKey) return;
    if (isEnabled && !isEnabled()) return;

    const delta = normalizedDelta(event);
    if (delta === 0) {
      event.preventDefault();
      return;
    }
    const axis = dominantAxis(event);
    const sign: 1 | -1 = delta > 0 ? 1 : -1;

    if (isDiscreteWheelEvent(event, delta, pixelNotches)) {
      // A wheel notch is already a complete page-turn command. Do not feed it
      // through the touchpad latch: Windows commonly sends several notches
      // inside its 300ms cooldown window. Over a page taller than the window
      // the notch scrolls it first, as it would in any PDF viewer.
      reset();
      if (canScroll?.(axis, sign)) return;
      event.preventDefault();
      turn(sign > 0 ? "next" : "previous");
      return;
    }

    // One clock for every event, never event.timeStamp. That timestamp is
    // relative to the time origin of the window the event was created in, and
    // this handler is fed by two listeners on two documents — the reader
    // viewport and foliate's iframe, which gets a fresh origin on every section
    // load. Subtracting across them compares two different zero points, which
    // reads as a multi-second gap one way and a negative one the other.
    const timestamp = now();
    const gap = timestamp - lastEventAt;
    const idle = gap > quietMs && (quietConfirmed || gap > MAX_UNCONFIRMED_GAP_MS);
    lastEventAt = timestamp;
    quietConfirmed = false;
    if (timer === null) timer = setTimer(() => beat(timestamp), HEARTBEAT_MS);
    if (idle) {
      accumulated = 0;
      fired = false;
      scrolling = false;
    }

    if (scrolling) return;
    if (!fired && accumulated === 0 && canScroll?.(axis, sign)) {
      // Let the browser scroll. The rest of this gesture, momentum included,
      // belongs to that scroll: reaching the edge mid-flick does not turn.
      scrolling = true;
      return;
    }
    event.preventDefault();
    if (fired) return;

    // Within a live gesture a sign flip is the hand changing its mind before
    // the page turned, not a new gesture — momentum cannot reverse.
    if (accumulated !== 0 && Math.sign(delta) !== Math.sign(accumulated)) accumulated = 0;
    accumulated += delta;
    if (Math.abs(accumulated) < triggerDistance) return;

    // Latch either way: a gesture that reached the trigger distance is spent,
    // whether or not it was allowed to turn.
    fired = true;
    if (timestamp - lastTurnAt < minTurnGapMs) return;
    lastTurnAt = timestamp;
    turn(accumulated > 0 ? "next" : "previous");
  };

  return { handleWheel, reset };
}
