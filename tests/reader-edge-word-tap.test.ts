import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  CENTER_DOUBLE_TAP_WINDOW_MS,
  classifyEdgePageTurnZone,
  classifyReaderTapInBox,
  createMobileTapGestureController,
  type MobileTapTimerHost,
  type TapZone,
} from "../src/pages/reader/tap-zones.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function readRepo(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function createFakeTimers(): MobileTapTimerHost & {
  advanceBy(ms: number): void;
  now(): number;
} {
  let clock = 10_000;
  let nextId = 1;
  const tasks = new Map<number, { runAt: number; fn: () => void }>();

  return {
    setTimeout(fn: () => void, ms: number): number {
      const id = nextId++;
      tasks.set(id, { runAt: clock + ms, fn });
      return id;
    },
    clearTimeout(id: number): void {
      tasks.delete(id);
    },
    advanceBy(ms: number): void {
      const target = clock + ms;
      while (true) {
        let nextEntry: [number, { runAt: number; fn: () => void }] | null = null;
        for (const entry of tasks.entries()) {
          if (entry[1].runAt <= target) {
            if (!nextEntry || entry[1].runAt < nextEntry[1].runAt) {
              nextEntry = entry;
            }
          }
        }
        if (!nextEntry) break;
        const [id, task] = nextEntry;
        tasks.delete(id);
        clock = task.runAt;
        task.fn();
      }
      clock = target;
    },
    now: () => clock,
  };
}

describe("Reader edge word tap vs blank-space page turn", () => {
  it("looks up words tapped in the left or right outer edge strips without turning the page", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    const box = { left: 0, width: 390 };

    for (const [x, oneHand] of [
      [24, false],
      [24, true],
      [366, false],
      [366, true],
    ] as const) {
      const zoneCalls: TapZone[] = [];
      let wordLookups = 0;
      const zone = classifyReaderTapInBox(x, box, oneHand);
      const edgeZone = classifyEdgePageTurnZone(x, box, oneHand);
      assert.notEqual(edgeZone, null, `x=${x} must be inside outer 18% edge strip`);

      const outcome = controller.handleContentTap({
        x,
        y: 300,
        now: timers.now(),
        zone,
        edgeZone,
        hasWordTarget: true,
        onTapZone: (z) => zoneCalls.push(z),
        onWordLookup: () => { wordLookups += 1; },
      });

      assert.equal(outcome, "word-lookup-immediate", `word tap at x=${x} (oneHand=${oneHand}) must look up`);
      assert.equal(wordLookups, 1);
      assert.deepEqual(zoneCalls, []);
      timers.advanceBy(50);
    }
  });

  it("turns pages when tapping blank space in the left or right edge strips", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    const box = { left: 0, width: 390 };

    const cases: Array<{ x: number; oneHand: boolean; expected: TapZone }> = [
      { x: 10, oneHand: false, expected: "previous" },
      { x: 10, oneHand: true, expected: "next" },
      { x: 380, oneHand: false, expected: "next" },
      { x: 380, oneHand: true, expected: "next" },
    ];

    for (const { x, oneHand, expected } of cases) {
      const zoneCalls: TapZone[] = [];
      let wordLookups = 0;
      const zone = classifyReaderTapInBox(x, box, oneHand);
      const edgeZone = classifyEdgePageTurnZone(x, box, oneHand);
      assert.equal(edgeZone, expected);

      const outcome = controller.handleContentTap({
        x,
        y: 300,
        now: timers.now(),
        zone,
        edgeZone,
        hasWordTarget: false,
        onTapZone: (z) => zoneCalls.push(z),
        onWordLookup: () => { wordLookups += 1; },
      });

      assert.equal(outcome, "edge-turn");
      assert.deepEqual(zoneCalls, [expected]);
      assert.equal(wordLookups, 0);
      timers.advanceBy(50);
    }
  });

  it("keeps center double-tap menu intact while still turning on inner-third blank space", () => {
    const timers = createFakeTimers();
    const controller = createMobileTapGestureController(timers);
    const box = { left: 0, width: 390 };
    const zoneCalls: TapZone[] = [];
    let wordLookups = 0;

    // Inner-left third (outside 18% strip, inside 33% third) blank space -> zone-turn
    const innerBlankX = 100;
    assert.equal(classifyEdgePageTurnZone(innerBlankX, box, false), null);
    assert.equal(classifyReaderTapInBox(innerBlankX, box, false), "previous");
    const blankOutcome = controller.handleContentTap({
      x: innerBlankX,
      y: 300,
      now: timers.now(),
      zone: "previous",
      edgeZone: null,
      hasWordTarget: false,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => { wordLookups += 1; },
    });
    assert.equal(blankOutcome, "zone-turn");
    assert.deepEqual(zoneCalls, ["previous"]);
    assert.equal(wordLookups, 0);

    // Center double-tap over words -> summons menu with zero word-card flash
    timers.advanceBy(100);
    const centerX = 195;
    assert.equal(classifyEdgePageTurnZone(centerX, box, false), null);
    assert.equal(classifyReaderTapInBox(centerX, box, false), "menu");
    const tap1 = controller.handleContentTap({
      x: centerX,
      y: 300,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => { wordLookups += 1; },
    });
    assert.equal(tap1, "word-lookup-deferred");
    timers.advanceBy(CENTER_DOUBLE_TAP_WINDOW_MS - 60);
    const tap2 = controller.handleContentTap({
      x: centerX + 4,
      y: 302,
      now: timers.now(),
      zone: "menu",
      edgeZone: null,
      hasWordTarget: true,
      onTapZone: (z) => zoneCalls.push(z),
      onWordLookup: () => { wordLookups += 1; },
    });
    assert.equal(tap2, "center-double-tap-menu");
    assert.deepEqual(zoneCalls, ["previous", "menu"]);
    timers.advanceBy(500);
    assert.equal(wordLookups, 0);
  });

  it("never skips word hit-testing behind an edgeZone === null guard in EPUB or TXT readers", () => {
    const epubSrc = readRepo("src/pages/reader/useReaderInteractions.ts");
    const txtSrc = readRepo("src/components/TextBookReader.tsx");
    assert.doesNotMatch(epubSrc, /if\s*\(\s*edgeZone\s*===\s*null\s*\)/);
    assert.doesNotMatch(txtSrc, /if\s*\(\s*edgeZone\s*===\s*null\s*\)/);
  });
});
