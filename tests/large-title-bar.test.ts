import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("LargeTitleBar MutationObserver scope (A-04)", () => {
  it("observes document.body only for childList changes, never attributes", () => {
    const src = read("src/components/LargeTitleBar.tsx");
    const bodyObserves = [...src.matchAll(/\.observe\(\s*document\.body\s*,\s*\{([\s\S]*?)\}\s*\)/g)];
    assert.equal(bodyObserves.length, 1, "expected a single MutationObserver on document.body");
    const bodyOpts = bodyObserves[0][1];
    assert.match(bodyOpts, /childList:\s*true/);
    assert.match(bodyOpts, /subtree:\s*true/);
    assert.doesNotMatch(bodyOpts, /\battributes\b/, "document.body observer must not watch attributes");
    assert.doesNotMatch(bodyOpts, /\battributeFilter\b/);
  });

  it("watches style/hidden attributes only on data-workspace-pane boxes without subtree", () => {
    const src = read("src/components/LargeTitleBar.tsx");
    assert.match(src, /WORKSPACE_PANE_ATTR\s*=\s*"data-workspace-pane"/);
    const paneObserves = [...src.matchAll(/panes\.observe\(\s*pane\s*,\s*\{([\s\S]*?)\}\s*\)/g)];
    assert.equal(paneObserves.length, 1, "expected panes observer on each workspace pane");
    const paneOpts = paneObserves[0][1];
    assert.match(paneOpts, /attributes:\s*true/);
    assert.match(paneOpts, /attributeOldValue:\s*true/);
    assert.match(paneOpts, /attributeFilter:\s*\["style",\s*"hidden"\]/);
    assert.doesNotMatch(paneOpts, /\bsubtree\b/, "workspace pane observer must not watch descendants");
    assert.match(src, /structure\.disconnect\(\)/);
    assert.match(src, /panes\.disconnect\(\)/);

    const home = read("src/pages/Home.tsx");
    assert.match(home, /function WorkspacePane[\s\S]*?<div[^>]*\bdata-workspace-pane\b/);
  });
});

describe("Mobile edge-fade blur removal (A-05)", () => {
  it("drops .edge-fade-top/bottom ::before blur on coarse pointer (Android & iOS) while keeping gradients and desktop blur", () => {
    const css = read("src/index.css");
    assert.match(
      css,
      /@media\s*\(pointer:\s*coarse\)\s*\{\s*\.edge-fade-top::before,\s*\.edge-fade-bottom::before\s*\{\s*content:\s*none;\s*\}\s*\}/,
    );
    assert.doesNotMatch(
      css,
      /@supports\s*\(-webkit-touch-callout:\s*none\)\s*\{\s*@media\s*\(pointer:\s*coarse\)\s*\{\s*\.edge-fade-top::before/,
    );
    // Default blur layer and pure gradient ::after layers remain intact for desktop fine pointer.
    assert.match(css, /\.edge-fade-top::before,\s*\.edge-fade-bottom::before\s*\{\s*-webkit-backdrop-filter:\s*blur\(8px\);\s*backdrop-filter:\s*blur\(8px\);\s*\}/);
    assert.match(css, /\.edge-fade-top::after\s*\{\s*background:\s*linear-gradient\(to bottom,/);
    assert.match(css, /\.edge-fade-bottom::after\s*\{\s*background:\s*linear-gradient\(to top,/);
    // Web TabBar `.glass-bar` stays untouched (scheduled for native TabBar N2).
    assert.match(css, /\.glass-bar\s*\{[\s\S]*?backdrop-filter:\s*var\(--glass-filter\);/);
  });
});
