import assert from "node:assert/strict";
import test from "node:test";
import { nextHistory, type StackEntry } from "../src/components/settings/settings-stack-history.ts";

const keys = (history: readonly StackEntry[]) => history.map((entry) => entry.key);
const seed = (...k: string[]): StackEntry[] => k.map((key) => ({ key, snapshot: null }));

test("a deep link lands with its levels above it, and nothing moves", () => {
  const { history, direction } = nextHistory([], "pane:reading:typography", ["root", "list:reading"], false);
  assert.deepEqual(keys(history), ["root", "list:reading", "pane:reading:typography"]);
  assert.equal(direction, null);
});

test("a tap forward pushes; a tap back to a level in the history pops to it", () => {
  const pushed = nextHistory(seed("root"), "list:ai", ["root"], true);
  assert.equal(pushed.direction, "push");
  assert.deepEqual(keys(pushed.history), ["root", "list:ai"]);
  const deeper = nextHistory(pushed.history, "pane:services:models", ["root", "list:ai"], true);
  const sub = nextHistory(deeper.history, "pane:services:models/r1", ["root", "list:ai", "pane:services:models"], true);
  assert.deepEqual(keys(sub.history), ["root", "list:ai", "pane:services:models", "pane:services:models/r1"]);
  const back = nextHistory(sub.history, "list:ai", ["root"], true);
  assert.equal(back.direction, "pop");
  assert.deepEqual(keys(back.history), ["root", "list:ai"]);
});

test("a change nobody tapped still keeps the history, without moving", () => {
  const async = nextHistory(seed("root", "list:ai", "pane:services:models"), "pane:services:models/r2", ["root", "list:ai", "pane:services:models"], false);
  assert.equal(async.direction, null);
  assert.deepEqual(keys(async.history).at(-1), "pane:services:models/r2");
  const backAsync = nextHistory(async.history, "pane:services:models", ["root", "list:ai"], false);
  assert.equal(backAsync.direction, null);
  assert.deepEqual(keys(backAsync.history), ["root", "list:ai", "pane:services:models"]);
});

test("a link into another home starts the history again under that home", () => {
  const { history, direction } = nextHistory(seed("root", "list:reading", "pane:reading:aids"), "pane:services:models", ["root", "list:ai"], true);
  assert.equal(direction, "push");
  assert.deepEqual(keys(history), ["root", "list:ai", "pane:services:models"]);
  const back = nextHistory(history, "list:ai", ["root"], true);
  assert.equal(back.direction, "pop");
});

test("the same level again is no move", () => {
  const { history, direction } = nextHistory(seed("root", "list:ai"), "list:ai", ["root"], true);
  assert.equal(direction, null);
  assert.deepEqual(keys(history), ["root", "list:ai"]);
});
