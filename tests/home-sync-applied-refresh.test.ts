import assert from "node:assert/strict";
import { test } from "node:test";

import { debounce } from "../src/utils/debounce.ts";

// Home reloads the shelf on `sync-applied` (one per sync tick that applied
// peer data) through this debounce: 500 ms quiet, 2 s at most.
const WAIT = 500;
const MAX_WAIT = 2_000;

test("a burst of sync-applied events reloads the shelf once, 500 ms after the last", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let runs = 0;
  const refresh = debounce(() => { runs += 1; }, WAIT, MAX_WAIT);
  refresh();
  t.mock.timers.tick(200);
  refresh();
  t.mock.timers.tick(200);
  refresh();
  t.mock.timers.tick(499);
  assert.equal(runs, 0);
  t.mock.timers.tick(1);
  assert.equal(runs, 1);
  t.mock.timers.tick(5_000);
  assert.equal(runs, 1, "no trailing repeat");
});

test("a sync that never goes quiet still reloads every 2 s, not once per tick", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let runs = 0;
  const refresh = debounce(() => { runs += 1; }, WAIT, MAX_WAIT);
  // A tick every 300 ms for 10 s: 34 events.
  for (let at = 0; at <= 10_000; at += 300) {
    refresh();
    t.mock.timers.tick(300);
  }
  t.mock.timers.tick(WAIT);
  assert.ok(runs >= 5 && runs <= 6, `expected 5–6 reloads, got ${runs}`);
});

test("cancel drops the pending reload", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let runs = 0;
  const refresh = debounce(() => { runs += 1; }, WAIT, MAX_WAIT);
  refresh();
  refresh.cancel();
  t.mock.timers.tick(5_000);
  assert.equal(runs, 0);
});
