import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { scanFile } from "../scripts/check-design.mjs";

const READER_FILE = "src/pages/Reader.tsx";
const SCRUBBER_FILE = "src/components/ProgressScrubber.tsx";
const BASELINE_FILE = "scripts/design-baseline.json";

function parseTsx(file: string): { source: string; tree: ts.SourceFile } {
  const source = readFileSync(file, "utf8");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  return { source, tree };
}

function getJsxOpening(node: ts.JsxElement | ts.JsxSelfClosingElement): ts.JsxOpeningLikeElement {
  return ts.isJsxElement(node) ? node.openingElement : node;
}

function getAttr(opening: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  for (const prop of opening.attributes.properties) {
    if (ts.isJsxAttribute(prop) && prop.name.getText() === name) return prop;
  }
  return undefined;
}

function getAttrText(opening: ts.JsxOpeningLikeElement, name: string, source: string): string {
  const attr = getAttr(opening, name);
  if (!attr?.initializer) return "";
  return source.slice(attr.initializer.getStart(), attr.initializer.getEnd());
}

function findNarrowChromeRoot(tree: ts.SourceFile, source: string): ts.JsxElement {
  let found: ts.JsxElement | undefined;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isJsxElement(node)) {
      const marker = getAttrText(node.openingElement, "data-reader-chrome", source);
      if (marker === '"narrow"') {
        found = node;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.ok(found, 'Expected narrow chrome root with data-reader-chrome="narrow" in Reader.tsx');
  return found;
}

test("Item 115: narrow reader chrome puts opacity/translate directly on .glass-bar nodes with no opacity<1 ancestor", () => {
  const { source, tree } = parseTsx(READER_FILE);
  const chromeRoot = findNarrowChromeRoot(tree, source);
  const rootClass = getAttrText(chromeRoot.openingElement, "className", source);

  assert.match(rootClass, /\bpointer-events-none\b/);
  assert.match(rootClass, /\babsolute\b/);
  assert.match(rootClass, /\binset-0\b/);
  assert.match(rootClass, /\bz-30\b/);
  assert.doesNotMatch(rootClass, /\bopacity-/, "outer chrome wrapper must not set opacity (breaks WebKit backdrop-filter)");
  assert.doesNotMatch(rootClass, /\btransition-/, "outer chrome wrapper must not carry transitions");
  assert.doesNotMatch(rootClass, /\b-?translate-y-/, "outer chrome wrapper must not translate");

  const glassBars: Array<{ node: ts.JsxElement; classText: string; isTray: boolean }> = [];
  const collectGlassBars = (node: ts.Node) => {
    if (ts.isJsxElement(node)) {
      const classText = getAttrText(node.openingElement, "className", source);
      if (/\bglass-bar\b/.test(classText)) {
        glassBars.push({
          node,
          classText,
          isTray: Boolean(getAttr(node.openingElement, "data-reader-chrome-tray")),
        });
      }
    }
    ts.forEachChild(node, collectGlassBars);
  };
  collectGlassBars(chromeRoot);

  assert.equal(glassBars.length, 4, "narrow chrome should contain 3 top capsules and 1 bottom tray .glass-bar");

  for (const bar of glassBars) {
    // Each .glass-bar itself owns opacity + translate transition.
    assert.match(bar.classText, /transition-\[opacity,translate\]/);
    assert.match(bar.classText, /duration-\[var\(--motion-base\)\]/);
    assert.match(bar.classText, /ease-\[var\(--ease-out-soft\)\]/);
    assert.match(bar.classText, /motion-reduce:transition-none/);
    assert.match(bar.classText, /\bopacity-100\b/);
    assert.match(bar.classText, /\bopacity-0\b/);
    assert.match(bar.classText, /\btranslate-y-0\b/);
    assert.match(bar.classText, /-?translate-y-2\b/);

    // Walk every JSX ancestor up to the top of Reader and verify none sets opacity < 1 or transitions.
    let cursor: ts.Node | undefined = bar.node.parent;
    while (cursor) {
      if (ts.isJsxElement(cursor)) {
        const ancestorClass = getAttrText(cursor.openingElement, "className", source);
        const opacityMatches = ancestorClass.match(/\bopacity-(\d+)\b/g) ?? [];
        for (const match of opacityMatches) {
          assert.equal(
            match,
            "opacity-100",
            `ancestor of .glass-bar must not have opacity < 1 (found ${match} in ${ancestorClass})`,
          );
        }
        if (cursor === chromeRoot || cursor.parent === chromeRoot) {
          assert.doesNotMatch(
            ancestorClass,
            /\btransition-/,
            `chrome wrapper ancestor of .glass-bar must not carry transition (${ancestorClass})`,
          );
          assert.doesNotMatch(
            ancestorClass,
            /\b-?translate-y-/,
            `chrome wrapper ancestor of .glass-bar must not translate (${ancestorClass})`,
          );
        }
      }
      cursor = cursor.parent;
    }
  }

  const tray = glassBars.find((bar) => bar.isTray);
  assert.ok(tray, "expected bottom tray with data-reader-chrome-tray");
  const surfaceAlphaMatch = tray.classText.match(/\bbg-bg-surface\/(\d+)\b/);
  assert.ok(surfaceAlphaMatch, "bottom tray must layer a readable paper tint (bg-bg-surface/88) over .glass-bar");
  assert.ok(Number(surfaceAlphaMatch[1]) >= 80, "bottom tray surface tint alpha must be >= 80 to prevent text bleed-through");
});

test("Item 115: mobile chrome mounts ProgressScrubber with raised and renders frame-0 track + knob without lag", () => {
  const { source: readerSource, tree: readerTree } = parseTsx(READER_FILE);
  const chromeRoot = findNarrowChromeRoot(readerTree, readerSource);

  let scrubberMount: ts.JsxOpeningLikeElement | undefined;
  const visitReader = (node: ts.Node) => {
    if (scrubberMount) return;
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxElement(node)) {
      const opening = getJsxOpening(node);
      if (opening.tagName.getText() === "ProgressScrubber") {
        scrubberMount = opening;
        return;
      }
    }
    ts.forEachChild(node, visitReader);
  };
  visitReader(chromeRoot);

  assert.ok(scrubberMount, "expected <ProgressScrubber /> inside narrow chrome");
  const raisedAttr = getAttr(scrubberMount, "raised");
  assert.ok(raisedAttr, "mobile chrome ProgressScrubber must pass raised prop");
  if (raisedAttr.initializer) {
    assert.equal(
      readerSource.slice(raisedAttr.initializer.getStart(), raisedAttr.initializer.getEnd()),
      "{true}",
    );
  }

  const { source: scrubberSource, tree: scrubberTree } = parseTsx(SCRUBBER_FILE);
  let trackClass = "";
  let knobClass = "";
  let fillFound = false;
  let tickClass = "";

  const visitScrubber = (node: ts.Node) => {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = getJsxOpening(node);
      const classText = getAttrText(opening, "className", scrubberSource);
      if (classText.includes("bg-progress-track")) {
        trackClass = classText;
      } else if (classText.includes("size-2.5") && classText.includes("rounded-full")) {
        knobClass = classText;
      } else if (classText.includes("bg-progress-fill") && classText.includes("inset-y-0")) {
        fillFound = true;
      } else if (classText.includes("bg-progress-fill") && classText.includes("w-px")) {
        tickClass = classText;
      }
    }
    ts.forEachChild(node, visitScrubber);
  };
  visitScrubber(scrubberTree);

  assert.ok(trackClass, "expected track element with bg-progress-track");
  assert.ok(knobClass, "expected knob element with size-2.5 rounded-full");
  assert.ok(fillFound, "expected unconditional progress fill bar");
  assert.ok(tickClass, "expected tick mark element");
  assert.match(tickClass, /\babsolute\b/, "ticks must be absolutely positioned so async tick population never jumps height");

  // In raised mode, track must immediately render h-1.5 without transition-[height]
  assert.match(trackClass, /raised\s*\?\s*"h-1\.5"/);
  // In raised mode, knob must immediately render opacity-100 without conflicting opacity-0 or transition-opacity
  assert.match(knobClass, /raised\s*\?\s*"opacity-100"/);
  const staticKnobPrefix = knobClass.split("${")[0] ?? "";
  assert.doesNotMatch(
    staticKnobPrefix,
    /\bopacity-0\b/,
    "knob static class list must not hardcode opacity-0 alongside conditional opacity-100",
  );
  assert.doesNotMatch(
    staticKnobPrefix,
    /\btransition-opacity\b/,
    "knob static class list must not force transition-opacity in raised mode",
  );
});

test("Item 115: touched files stay 100% compliant with scripts/check-design.mjs baseline", () => {
  const baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8")) as {
    rules: Record<string, Record<string, number>>;
  };

  for (const file of [READER_FILE, SCRUBBER_FILE]) {
    const hits = scanFile(file, readFileSync(file, "utf8"));
    const rulesToCheck = new Set([
      ...Object.keys(hits),
      ...Object.entries(baseline.rules)
        .filter(([, files]) => file in files)
        .map(([rule]) => rule),
    ]);
    for (const rule of rulesToCheck) {
      const actual = hits[rule]?.length ?? 0;
      const expected = baseline.rules[rule]?.[file] ?? 0;
      assert.equal(
        actual,
        expected,
        `check-design [${rule}] for ${file}: expected ${expected}, got ${actual}`,
      );
    }
  }
});
