import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_CARD_DESIGN_CONFIG,
  LEARNING_CARD_SOURCE_LEVEL,
  LEARNING_CARD_SOURCE_MANUAL,
  MENU_ACTION_DEFINITIONS,
  createDefaultCardDesignConfig,
  nextCardDesign,
  parseCardDesignConfig,
  removeMenuAction,
  serializeCardDesignConfig,
} from "../src/components/learning-card/config.ts";
import { readerMenuRows, wordMenuLayout } from "../src/components/reader-bindings.ts";
import { capabilitiesFor, type PlatformId } from "../src/services/platform.ts";
import { supportsNativeTextShare } from "../src/services/native-ios-chrome/share.ts";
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

test("every selection menu offers share, enabled by default right after translate", () => {
  for (const config of [createDefaultCardDesignConfig(), DEFAULT_CARD_DESIGN_CONFIG]) {
    for (const kind of KINDS) {
      const items = config.selectionMenus[kind];
      const translateIdx = items.findIndex((entry) => entry.id === "translate");
      const shareIdx = items.findIndex((entry) => entry.id === "share");
      assert.ok(translateIdx >= 0, `${kind} menu is missing translate`);
      assert.equal(shareIdx, translateIdx + 1, `${kind} share must come immediately after translate`);
      assert.equal(items[shareIdx]?.enabled, true, `${kind} share must be enabled by default`);
    }
  }
});

test("stored config missing share enables it for source=level and keeps it off for manual/no-source", () => {
  const preShareStored = {
    version: 2,
    cards: {},
    selectionMenus: {
      word: [
        { id: "define", enabled: true },
        { id: "copy", enabled: true },
        { id: "translate", enabled: true },
      ],
      phrase: [
        { id: "define", enabled: true },
        { id: "copy", enabled: true },
        { id: "translate", enabled: true },
      ],
      passage: [
        { id: "explain", enabled: true },
        { id: "copy", enabled: true },
        { id: "translate", enabled: true },
      ],
    },
  };

  const fromLevel = parseCardDesignConfig(preShareStored, { source: LEARNING_CARD_SOURCE_LEVEL });
  for (const kind of KINDS) {
    const share = fromLevel.selectionMenus[kind].find((entry) => entry.id === "share");
    assert.ok(share, `${kind} level config must backfill share`);
    assert.equal(share.enabled, true, `${kind} level config must enable share`);
  }

  for (const options of [{ source: LEARNING_CARD_SOURCE_MANUAL }, undefined]) {
    const parsed = parseCardDesignConfig(preShareStored, options);
    for (const kind of KINDS) {
      const share = parsed.selectionMenus[kind].find((entry) => entry.id === "share");
      assert.ok(share, `${kind} manual/legacy config must still expose share in settings`);
      assert.equal(
        share.enabled,
        false,
        `${kind} manual/legacy config must keep backfilled share disabled so the visible menu is unchanged`,
      );
    }
  }
});

test("explicitly enabled or tombstoned share survives manual saves and round trips", () => {
  const manualOn = parseCardDesignConfig(
    {
      version: 2,
      cards: {},
      selectionMenus: {
        word: [
          { id: "define", enabled: true },
          { id: "share", enabled: true },
        ],
      },
    },
    { source: LEARNING_CARD_SOURCE_MANUAL },
  );
  assert.equal(manualOn.selectionMenus.word.find((entry) => entry.id === "share")?.enabled, true);

  const factory = createDefaultCardDesignConfig();
  const { items, removed } = removeMenuAction(factory.selectionMenus.passage, [], "share");
  const deleted = {
    ...factory,
    selectionMenus: { ...factory.selectionMenus, passage: items },
    removedMenuActions: { ...factory.removedMenuActions!, passage: removed },
  };
  const reloaded = parseCardDesignConfig(serializeCardDesignConfig(deleted), {
    source: LEARNING_CARD_SOURCE_LEVEL,
  });
  assert.equal(reloaded.selectionMenus.passage.some((entry) => entry.id === "share"), false);
  assert.deepEqual(reloaded.removedMenuActions?.passage, ["share"]);
});

test("nextCardDesign respects learning_card_source when backfilling share", () => {
  const raw = JSON.stringify({
    version: 2,
    cards: {},
    selectionMenus: {
      word: [{ id: "define", enabled: true }, { id: "translate", enabled: true }],
      phrase: [{ id: "define", enabled: true }, { id: "translate", enabled: true }],
      passage: [{ id: "explain", enabled: true }, { id: "translate", enabled: true }],
    },
  });
  const current = createDefaultCardDesignConfig();
  const fromLevel = nextCardDesign(current, raw, { source: LEARNING_CARD_SOURCE_LEVEL });
  assert.equal(fromLevel.selectionMenus.passage.find((entry) => entry.id === "share")?.enabled, true);

  const fromManual = nextCardDesign(current, raw, { source: LEARNING_CARD_SOURCE_MANUAL });
  assert.equal(fromManual.selectionMenus.passage.find((entry) => entry.id === "share")?.enabled, false);
});

test("share menu row is shown only on supported platforms and stays after translate in word more menu", () => {
  assert.equal(supportsNativeTextShare(capabilitiesFor("ios")), true);
  for (const id of ["macos", "windows", "linux", "android", "unknown"] as PlatformId[]) {
    assert.equal(supportsNativeTextShare(capabilitiesFor(id)), false, `share must be hidden on ${id}`);
  }

  assert.deepEqual(
    readerMenuRows(["primary", "copy", "translate", "share"], { canShare: true }),
    ["primary", "copy", "translate", "share"],
  );
  assert.deepEqual(
    readerMenuRows(["primary", "copy", "translate", "share"], { canShare: false }),
    ["primary", "copy", "translate"],
  );
  assert.deepEqual(readerMenuRows(["share"], { canShare: false }), []);

  const layout = wordMenuLayout(
    readerMenuRows(["primary", "speak", "ask-ai", "save", "highlight", "copy", "translate", "share"], {
      canShare: true,
    }),
  );
  assert.deepEqual(layout.more, ["speak", "copy", "translate", "share"]);
});

test("iOS native share bridge configures UIActivityViewController and iPad popover anchor", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const swift = readFileSync(
    path.join(root, "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeShareModule.swift"),
    "utf8",
  );
  assert.match(swift, /UIActivityViewController\(activityItems:/);
  assert.match(swift, /popoverPresentationController/);
  assert.match(swift, /popover\.sourceView\s*=/);
  assert.match(swift, /popover\.sourceRect\s*=/);
  assert.doesNotMatch(swift, /isReaderMode/);
});
