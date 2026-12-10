import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { focusFirstElement } from "../src/components/focus-trap.ts";

interface FakeFocusCall {
  id: string;
  options: FocusOptions | undefined;
}

function makeFakeElement(
  id: string,
  calls: FakeFocusCall[],
  attrs: Record<string, string | null> = {},
  parentElement: object | null = null,
) {
  return {
    parentElement,
    hasAttribute(name: string) {
      return name in attrs && attrs[name] !== null;
    },
    getAttribute(name: string) {
      return attrs[name] ?? null;
    },
    getClientRects() {
      return [{ width: 44, height: 44 }];
    },
    focus(options?: FocusOptions) {
      calls.push({ id, options });
    },
  };
}

describe("focusFirstElement preventScroll guard", () => {
  it("passes preventScroll: true so focusing inside a sliding layer never mutates scrollLeft", () => {
    const calls: FakeFocusCall[] = [];
    const backBtn = makeFakeElement("back", calls);
    const otherBtn = makeFakeElement("other", calls);
    const container = {
      querySelectorAll: () => [backBtn, otherBtn],
    } as unknown as HTMLElement;

    focusFirstElement(container);

    assert.deepEqual(calls, [{ id: "back", options: { preventScroll: true } }]);
  });

  it("still picks the selected option in a single-choice group and passes preventScroll: true", () => {
    const calls: FakeFocusCall[] = [];
    const group = {};
    const first = makeFakeElement("a1", calls, { "aria-pressed": "false" }, group);
    const selected = makeFakeElement("b1", calls, { "aria-pressed": "true" }, group);
    const container = {
      querySelectorAll: () => [first, selected],
    } as unknown as HTMLElement;

    focusFirstElement(container);

    assert.deepEqual(calls, [{ id: "b1", options: { preventScroll: true } }]);
  });
});
