import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import ts from "typescript";

import {
  paintScrubberFrame,
  scrubberOffsetTransform,
  scrubberPercent,
  type ScrubberPaintTargets,
} from "../src/components/progress-scrubber-paint.ts";

const SCRUBBER_FILE = "src/components/ProgressScrubber.tsx";

function parseScrubber(): { source: string; tree: ts.SourceFile } {
  const source = readFileSync(SCRUBBER_FILE, "utf8");
  const tree = ts.createSourceFile(SCRUBBER_FILE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  return { source, tree };
}

function findConstInitializer(tree: ts.SourceFile, name: string): ts.Expression {
  let found: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer
    ) {
      found = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.ok(found, `expected const ${name} in ${SCRUBBER_FILE}`);
  return found;
}

describe("scrubberOffsetTransform", () => {
  it("maps [0, 1] fractions onto leftward percentage shifts [-100%, 0%]", () => {
    assert.equal(scrubberOffsetTransform(0), "translateX(-100%)");
    assert.equal(scrubberOffsetTransform(0.5), "translateX(-50%)");
    assert.equal(scrubberOffsetTransform(1), "translateX(0%)");
  });

  it("clamps out-of-range and non-finite inputs", () => {
    assert.equal(scrubberOffsetTransform(-0.25), "translateX(-100%)");
    assert.equal(scrubberOffsetTransform(1.75), "translateX(0%)");
    assert.equal(scrubberOffsetTransform(Number.NaN), "translateX(-100%)");
    assert.equal(scrubberOffsetTransform(Number.POSITIVE_INFINITY), "translateX(-100%)");
    assert.equal(scrubberOffsetTransform(Number.NEGATIVE_INFINITY), "translateX(-100%)");
  });
});

describe("scrubberPercent", () => {
  it("rounds clamped fractions to integer percentages", () => {
    assert.equal(scrubberPercent(0), 0);
    assert.equal(scrubberPercent(0.424), 42);
    assert.equal(scrubberPercent(0.426), 43);
    assert.equal(scrubberPercent(1), 100);
    assert.equal(scrubberPercent(-1), 0);
    assert.equal(scrubberPercent(2), 100);
    assert.equal(scrubberPercent(Number.NaN), 0);
  });
});

describe("paintScrubberFrame", () => {
  function makeTargets() {
    const attrs = new Map<string, string>();
    let labelText: string | null = "";
    let labelWrites = 0;

    const fill = { style: { transform: "" } };
    const knob = { style: { transform: "" } };
    const tooltip = { style: { transform: "" } };
    const tooltipLabel = {
      get textContent() {
        return labelText;
      },
      set textContent(next: string | null) {
        labelWrites += 1;
        labelText = next;
      },
    };
    const slider = {
      setAttribute(name: string, value: string) {
        attrs.set(name, value);
      },
    };

    const targets: ScrubberPaintTargets = { slider, fill, knob, tooltip, tooltipLabel };
    return {
      targets,
      fill,
      knob,
      tooltip,
      attrs,
      getLabelText: () => labelText,
      getLabelWrites: () => labelWrites,
    };
  }

  it("writes transform, ARIA value attributes, and tooltip text in one frame", () => {
    const mock = makeTargets();
    paintScrubberFrame(mock.targets, 0.5, "Chapter 3 · 50%");

    assert.equal(mock.fill.style.transform, "translateX(-50%)");
    assert.equal(mock.knob.style.transform, "translateX(-50%)");
    assert.equal(mock.tooltip.style.transform, "translateX(-50%)");
    assert.equal(mock.getLabelText(), "Chapter 3 · 50%");
    assert.equal(mock.getLabelWrites(), 1);
    assert.equal(mock.attrs.get("aria-valuenow"), "50");
    assert.equal(mock.attrs.get("aria-valuetext"), "50%");
  });

  it("skips redundant tooltip textContent writes when the label is unchanged", () => {
    const mock = makeTargets();
    paintScrubberFrame(mock.targets, 0.251, "Chapter 2 · 25%");
    paintScrubberFrame(mock.targets, 0.254, "Chapter 2 · 25%");
    assert.equal(mock.getLabelWrites(), 1);
    assert.equal(mock.fill.style.transform, "translateX(-74.6%)");

    paintScrubberFrame(mock.targets, 0.26, "Chapter 2 · 26%");
    assert.equal(mock.getLabelWrites(), 2);
    assert.equal(mock.getLabelText(), "Chapter 2 · 26%");
  });

  it("tolerates missing or null targets without throwing", () => {
    const fill = { style: { transform: "" } };
    paintScrubberFrame({ fill, knob: null, tooltip: undefined, tooltipLabel: null, slider: null }, 1.5, "100%");
    assert.equal(fill.style.transform, "translateX(0%)");
  });
});

describe("ProgressScrubber A-12 source invariants", () => {
  it("caches track rect on pointerdown and never calls getBoundingClientRect inside handlePointerMove", () => {
    const { source, tree } = parseScrubber();
    const downInit = findConstInitializer(tree, "handlePointerDown");
    const moveInit = findConstInitializer(tree, "handlePointerMove");

    const downText = source.slice(downInit.getStart(), downInit.getEnd());
    const moveText = source.slice(moveInit.getStart(), moveInit.getEnd());

    assert.match(downText, /dragRectRef\.current\s*=\s*trackRef\.current\?\.getBoundingClientRect\(\)/);
    assert.match(downText, /isCoarsePointer\(\)/);
    assert.doesNotMatch(moveText, /getBoundingClientRect/);
    assert.match(moveText, /paintScrubberFrame\(/);

    // Coarse drag branch (`if (live) { ... }`) must paint DOM directly without calling React setState.
    let coarseMoveBranch = "";
    const findLiveIf = (node: ts.Node) => {
      if (coarseMoveBranch) return;
      if (
        ts.isIfStatement(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "live"
      ) {
        coarseMoveBranch = source.slice(node.thenStatement.getStart(), node.thenStatement.getEnd());
        return;
      }
      ts.forEachChild(node, findLiveIf);
    };
    findLiveIf(moveInit);
    assert.ok(coarseMoveBranch, "expected `if (live)` coarse drag branch inside handlePointerMove");
    assert.match(coarseMoveBranch, /paintScrubberFrame\(/);
    assert.doesNotMatch(coarseMoveBranch, /\bset[A-Z]\w*\(/);
  });

  it("keeps the tooltip label as a single string child so direct textContent updates match React", () => {
    const { source, tree } = parseScrubber();
    let tooltipLabelNode: ts.JsxElement | undefined;

    const visit = (node: ts.Node) => {
      if (tooltipLabelNode) return;
      if (ts.isJsxElement(node)) {
        for (const prop of node.openingElement.attributes.properties) {
          if (
            ts.isJsxAttribute(prop) &&
            prop.name.getText() === "ref" &&
            prop.initializer &&
            source.slice(prop.initializer.getStart(), prop.initializer.getEnd()) === "{tooltipLabelRef}"
          ) {
            tooltipLabelNode = node;
            return;
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);

    assert.ok(tooltipLabelNode, "expected tooltip label JSX element with ref={tooltipLabelRef}");
    const meaningfulChildren = tooltipLabelNode.children.filter(
      (child) => !(ts.isJsxText(child) && child.text.trim() === ""),
    );
    assert.equal(meaningfulChildren.length, 1);
    assert.ok(ts.isJsxExpression(meaningfulChildren[0]));
  });

  it("moves fill, knob, and tooltip via transform instead of inline width or left", () => {
    const { source, tree } = parseScrubber();
    const styleProps: Array<{ propName: string; snippet: string }> = [];

    const visit = (node: ts.Node) => {
      if (
        ts.isJsxAttribute(node) &&
        node.name.getText() === "style" &&
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression &&
        ts.isObjectLiteralExpression(node.initializer.expression)
      ) {
        for (const prop of node.initializer.expression.properties) {
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
            styleProps.push({
              propName: prop.name.text,
              snippet: source.slice(prop.getStart(), prop.getEnd()),
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);

    const widthProps = styleProps.filter((p) => p.propName === "width");
    assert.deepEqual(widthProps, [], "ProgressScrubber must not use inline width styling");

    const leftProps = styleProps.filter((p) => p.propName === "left");
    assert.equal(leftProps.length, 1, "only static chapter ticks may use inline left positioning");
    assert.match(leftProps[0].snippet, /tick\.fraction/);

    const transformProps = styleProps.filter((p) => p.propName === "transform");
    assert.equal(transformProps.length, 3, "fill, knob, and tooltip must position via inline transform");
  });
});
