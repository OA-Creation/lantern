import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_CARD_DESIGN_CONFIG,
  LEARNING_CARD_SOURCE_LEVEL,
  LEARNING_CARD_SOURCE_MANUAL,
  MENU_ACTION_DEFINITIONS,
  createDefaultCardDesignConfig,
  nextCardDesign,
  parseCardDesignConfig,
} from "../src/components/learning-card/config.ts";
import type { SelectionMenuKind } from "../src/components/learning-card/types.ts";

const KINDS: SelectionMenuKind[] = ["word", "phrase", "passage"];

test("every selection menu offers read-aloud, enabled by default", () => {
  const config = createDefaultCardDesignConfig();
  for (const kind of KINDS) {
    assert.ok(
      MENU_ACTION_DEFINITIONS[kind].some((action) => action.id === "speak"),
      `${kind} menu is missing the speak action`,
    );
    const item = config.selectionMenus[kind].find((entry) => entry.id === "speak");
    assert.ok(item, `${kind} default config is missing the speak action`);
    assert.equal(item.enabled, true);
  }
});

// A config saved before the action existed must still surface it, or the
// feature would be invisible to anyone who had already touched these settings.
test("read-aloud appears in a menu config saved before it existed", () => {
  const legacy = {
    version: 2,
    cards: {},
    selectionMenus: {
      word: [
        { id: "define", enabled: true },
        { id: "ask_ai", enabled: true },
        { id: "copy", enabled: true },
      ],
    },
  };

  const parsed = parseCardDesignConfig(legacy);
  const word = parsed.selectionMenus.word;
  const speak = word.find((entry) => entry.id === "speak");

  assert.ok(speak, "speak must be added to a menu that predates it");
  assert.equal(speak.enabled, true);
  // Appended rather than injected, so the user's own ordering is preserved.
  assert.deepEqual(word.slice(0, 3).map((entry) => entry.id), ["define", "ask_ai", "copy"]);
});

test("an explicitly disabled action stays disabled", () => {
  const parsed = parseCardDesignConfig({
    version: 2,
    cards: {},
    selectionMenus: { word: [{ id: "speak", enabled: false }] },
  });
  assert.equal(parsed.selectionMenus.word.find((entry) => entry.id === "speak")?.enabled, false);
});

test("every selection menu offers translate, enabled by default in its existing order", () => {
  for (const config of [createDefaultCardDesignConfig(), DEFAULT_CARD_DESIGN_CONFIG]) {
    for (const kind of KINDS) {
      const items = config.selectionMenus[kind];
      assert.deepEqual(
        items.map((entry) => entry.id),
        MENU_ACTION_DEFINITIONS[kind].map((action) => action.id),
        `${kind} menu order must match MENU_ACTION_DEFINITIONS`,
      );
      const item = items.find((entry) => entry.id === "translate");
      assert.ok(item, `${kind} default config is missing the translate action`);
      assert.equal(item.enabled, true);
    }
  }
});

test("stored config with source=level turns on translate without altering order, other items, or cards", () => {
  const stored = {
    version: 2,
    cards: {
      word: {
        defaultDensity: "detailed",
        modules: [
          { id: "context_meaning", enabled: true, defaultExpanded: true, density: "detailed" },
          { id: "sentence_gist", enabled: true, defaultExpanded: true, density: "inherit" },
        ],
      },
    },
    selectionMenus: {
      word: [
        { id: "copy", enabled: true },
        { id: "define", enabled: true },
        { id: "speak", enabled: false },
        { id: "translate", enabled: false },
      ],
      phrase: [
        { id: "define", enabled: true },
        { id: "translate", enabled: false },
        { id: "copy", enabled: false },
      ],
      passage: [
        { id: "explain", enabled: true },
        { id: "translate", enabled: false },
      ],
    },
  };

  const parsed = parseCardDesignConfig(stored, { source: LEARNING_CARD_SOURCE_LEVEL });
  for (const kind of KINDS) {
    assert.equal(
      parsed.selectionMenus[kind].find((entry) => entry.id === "translate")?.enabled,
      true,
      `${kind} translate should adopt the new default when source=level`,
    );
  }
  assert.deepEqual(
    parsed.selectionMenus.word.slice(0, 4).map((entry) => entry.id),
    ["copy", "define", "speak", "translate"],
    "stored menu order must be preserved",
  );
  assert.equal(parsed.selectionMenus.word.find((entry) => entry.id === "speak")?.enabled, false);
  assert.equal(parsed.selectionMenus.phrase.find((entry) => entry.id === "copy")?.enabled, false);
  assert.equal(parsed.cards.word.defaultDensity, "detailed");
  assert.equal(parsed.cards.word.modules.find((m) => m.id === "sentence_gist")?.enabled, true);
});

test("stored config with source=manual keeps translate disabled", () => {
  const stored = {
    version: 2,
    cards: {},
    selectionMenus: {
      word: [{ id: "translate", enabled: false }],
      phrase: [{ id: "translate", enabled: false }],
      passage: [{ id: "translate", enabled: false }],
    },
  };

  const parsed = parseCardDesignConfig(stored, { source: LEARNING_CARD_SOURCE_MANUAL });
  for (const kind of KINDS) {
    assert.equal(parsed.selectionMenus[kind].find((entry) => entry.id === "translate")?.enabled, false);
  }
});

test("stored config with no source keeps translate disabled", () => {
  const stored = {
    version: 2,
    cards: {},
    selectionMenus: {
      word: [{ id: "translate", enabled: false }],
      phrase: [{ id: "translate", enabled: false }],
      passage: [{ id: "translate", enabled: false }],
    },
  };

  const parsed = parseCardDesignConfig(stored);
  for (const kind of KINDS) {
    assert.equal(parsed.selectionMenus[kind].find((entry) => entry.id === "translate")?.enabled, false);
  }
});

test("nextCardDesign respects learning_card_source when deciding translate state", () => {
  const raw = JSON.stringify({
    version: 2,
    cards: {},
    selectionMenus: {
      word: [{ id: "translate", enabled: false }],
      phrase: [{ id: "translate", enabled: false }],
      passage: [{ id: "translate", enabled: false }],
    },
  });
  const current = createDefaultCardDesignConfig();
  const fromLevel = nextCardDesign(current, raw, { source: LEARNING_CARD_SOURCE_LEVEL });
  assert.equal(fromLevel.selectionMenus.passage.find((entry) => entry.id === "translate")?.enabled, true);

  const fromManual = nextCardDesign(current, raw, { source: LEARNING_CARD_SOURCE_MANUAL });
  assert.equal(fromManual.selectionMenus.passage.find((entry) => entry.id === "translate")?.enabled, false);
});
