import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import postcss from "postcss";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// DOM-free harness for loading paginator.js exports.
Object.assign(globalThis, {
  NodeFilter: {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    SHOW_CDATA_SECTION: 8,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  },
  HTMLElement: globalThis.HTMLElement ?? class {},
  customElements: globalThis.customElements ?? { define() {} },
});

const paginatorMod = await import("../public/foliate-js/paginator.js") as {
  resolvePaginatorTouchAction: (input?: {
    scrolled?: boolean;
    vertical?: boolean;
    coarsePointer?: boolean;
  }) => string;
  PAGE_TURN_PROFILES: Record<string, unknown>;
  classifyTouchDragAxis: (input: {
    totalPrimary: number;
    totalCross: number;
  }) => "pending" | "page" | "cross";
};

test("resolvePaginatorTouchAction declares pan-y for horizontal paginated, pan-x for vertical paginated, and preserves scrolled pan axes", () => {
  // Horizontal paginated: JS owns horizontal swipe; browser allowed only pan-y (pinch blocked).
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: false, vertical: false, coarsePointer: true }),
    "pan-y",
  );
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: false, vertical: false, coarsePointer: false }),
    "pan-y",
  );

  // Vertical paginated: JS owns vertical swipe; browser allowed only pan-x (pinch blocked).
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: false, vertical: true, coarsePointer: true }),
    "pan-x",
  );
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: false, vertical: true, coarsePointer: false }),
    "pan-x",
  );

  // Scrolled flow: coarse pointer allows pan-x pan-y (vertical scroll + wide tables, no pinch-zoom);
  // fine pointer keeps default empty/auto.
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: true, vertical: false, coarsePointer: true }),
    "pan-x pan-y",
  );
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: true, vertical: true, coarsePointer: true }),
    "pan-x pan-y",
  );
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: true, vertical: false, coarsePointer: false }),
    "",
  );
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: true, vertical: true, coarsePointer: false }),
    "",
  );

  // Default arguments map to horizontal paginated.
  assert.equal(paginatorMod.resolvePaginatorTouchAction(), "pan-y");
});

test("paginator.js binds all touchmove listeners as passive:true with zero preventDefault inside #onTouchMove", () => {
  const paginatorSrc = readFileSync(path.join(REPO_ROOT, "public/foliate-js/paginator.js"), "utf8");

  // Every touchmove addEventListener in paginator.js must explicitly pass { passive: true }.
  const touchMoveRegistrations = [...paginatorSrc.matchAll(/addEventListener\(\s*['"]touchmove['"][^)]*\)/g)];
  assert.equal(touchMoveRegistrations.length, 2, "expected host + chapter-doc touchmove listeners");
  for (const match of touchMoveRegistrations) {
    assert.match(match[0], /\{\s*passive:\s*true\s*\}/, `non-passive touchmove found: ${match[0]}`);
  }

  // No passive toggling machinery left behind.
  assert.doesNotMatch(paginatorSrc, /#touchMovePassive/);
  assert.doesNotMatch(paginatorSrc, /#syncTouchMovePassive/);

  // #onTouchMove must never call preventDefault() (invalid inside passive listeners).
  const touchMoveMatch = paginatorSrc.match(/\n    #onTouchMove\(e\) \{[\s\S]*?\n    \}/);
  assert.ok(touchMoveMatch, "#onTouchMove method not found");
  assert.doesNotMatch(
    touchMoveMatch[0],
    /preventDefault\s*\(/,
    "#onTouchMove must not call preventDefault() once bound passive: true",
  );
  // Multi-touch still marks pinched and cancels any in-flight drag.
  assert.match(touchMoveMatch[0], /touchCount\s*>\s*1[\s\S]*?state\.pinched\s*=\s*true[\s\S]*?#cancelTouchDrag\(\)/);

  // Safari pinch-zoom gesture listeners remain non-passive and untouched.
  assert.match(paginatorSrc, /addEventListener\('gesturestart',\s*this\.#onPinchGestureBound,\s*\{\s*passive:\s*false\s*\}\)/);
  assert.match(paginatorSrc, /addEventListener\('gesturechange',\s*this\.#onPinchGestureBound,\s*\{\s*passive:\s*false\s*\}\)/);

  // Shadow CSS declares pan-y (horizontal paginated), pan-x (vertical paginated), and restores scrolled axes.
  assert.match(paginatorSrc, /#top,\s*#container\s*\{\s*touch-action:\s*pan-y;\s*\}/);
  assert.match(paginatorSrc, /#top\.vertical,\s*#top\.vertical #container\s*\{\s*touch-action:\s*pan-x;\s*\}/);
  assert.match(paginatorSrc, /:host\(\[flow="scrolled"\]\)\s*#top,\s*:host\(\[flow="scrolled"\]\)\s*#top #container\s*\{\s*touch-action:\s*auto;\s*\}/);
  assert.match(paginatorSrc, /:host\(\[flow="scrolled"\]\)\s*#top,\s*:host\(\[flow="scrolled"\]\)\s*#top #container\s*\{\s*touch-action:\s*pan-x pan-y;\s*\}/);

  // Chapter doc touch-action syncs on load, flow change, and #beforeRender.
  assert.match(paginatorSrc, /#syncTouchAction\(doc\)/);
  assert.match(paginatorSrc, /case 'flow':\s*this\.#syncTouchAction\(\)/);
  assert.match(paginatorSrc, /this\.#top\.classList\.toggle\('vertical',\s*vertical\)\s*this\.#syncTouchAction\(\)/);

  // All 4 page-turn profiles remain intact.
  assert.deepEqual(Object.keys(paginatorMod.PAGE_TURN_PROFILES).sort(), ["cover", "curl", "light", "slide"]);
});

test("src/index.css removes universal `*` wildcards from data-drawer-dragging and data-book-morph while keeping all frozen surfaces covered", () => {
  const cssSrc = readFileSync(path.join(REPO_ROOT, "src/index.css"), "utf8");
  const root = postcss.parse(cssSrc);

  const drawerRules: postcss.Rule[] = [];
  const morphRules: postcss.Rule[] = [];

  root.walkRules((rule) => {
    if (rule.selector.includes("data-drawer-dragging")) drawerRules.push(rule);
    if (rule.selector.includes("data-book-morph")) morphRules.push(rule);
  });

  assert.ok(drawerRules.length >= 3, "expected data-drawer-dragging isolation rules");
  assert.ok(morphRules.length >= 2, "expected data-book-morph isolation rules");

  // Audit A-03: zero `*` wildcard selectors in either freeze group.
  for (const rule of [...drawerRules, ...morphRules]) {
    for (const sel of rule.selectors) {
      assert.equal(
        sel.includes("*"),
        false,
        `universal wildcard selector forbidden in freeze rule: ${sel}`,
      );
    }
  }

  const hasDecl = (rule: postcss.Rule, prop: string, valRe: RegExp, important = true) =>
    rule.nodes.some(
      (n) =>
        n.type === "decl" &&
        n.prop === prop &&
        valRe.test(n.value) &&
        (!important || n.important),
    );

  // Drawer dragging must freeze glass/frosted/edge-fade backdrop-filter and disable pointer-events/transitions on targeted surfaces.
  const drawerGlassRule = drawerRules.find((r) =>
    r.selector.includes(".glass-bar") &&
    r.selector.includes(".toolbar-group") &&
    r.selector.includes(".toolbar-search") &&
    r.selector.includes(".sheet-frosted") &&
    hasDecl(r, "backdrop-filter", /^none$/),
  );
  assert.ok(drawerGlassRule, "data-drawer-dragging must freeze .glass-bar, .toolbar-group, .toolbar-search, .sheet-frosted backdrop-filter");
  assert.ok(hasDecl(drawerGlassRule, "-webkit-backdrop-filter", /^none$/));
  assert.ok(hasDecl(drawerGlassRule, "background-color", /var\(--glass-solid\)/, false));

  const drawerEdgeRule = drawerRules.find((r) =>
    r.selector.includes(".edge-fade-top::before") &&
    r.selector.includes(".edge-fade-bottom::before") &&
    hasDecl(r, "backdrop-filter", /^none$/),
  );
  assert.ok(drawerEdgeRule, "data-drawer-dragging must freeze .edge-fade-top::before and .edge-fade-bottom::before");

  const drawerFreezeRule = drawerRules.find((r) =>
    r.selector.includes(".phone-drawer-stage-elevated") &&
    r.selector.includes(".phone-drawer-settings-underlay") &&
    hasDecl(r, "pointer-events", /^none$/) &&
    hasDecl(r, "transition", /^none$/),
  );
  assert.ok(drawerFreezeRule, "data-drawer-dragging must disable pointer-events and transitions on stage-elevated and settings-underlay");
  for (const requiredClass of [".glass-bar", ".toolbar-group", ".toolbar-search", ".sheet-frosted", ".pressable", ".pointer-events-auto"]) {
    assert.ok(
      drawerFreezeRule.selector.includes(requiredClass),
      `data-drawer-dragging pointer/transition freeze must cover ${requiredClass}`,
    );
  }

  // Book morph must keep glass-bar, toolbar-group, toolbar-search, sheet-frosted, and edge-fade layers frozen.
  const morphGlassRule = morphRules.find((r) =>
    r.selector.includes(".glass-bar") &&
    r.selector.includes(".toolbar-group") &&
    r.selector.includes(".toolbar-search") &&
    r.selector.includes(".sheet-frosted") &&
    hasDecl(r, "backdrop-filter", /^none$/),
  );
  assert.ok(morphGlassRule, "data-book-morph must freeze .glass-bar, .toolbar-group, .toolbar-search, .sheet-frosted");

  const morphEdgeRule = morphRules.find((r) =>
    r.selector.includes(".edge-fade-top::before") &&
    r.selector.includes(".edge-fade-bottom::before") &&
    hasDecl(r, "backdrop-filter", /^none$/),
  );
  assert.ok(morphEdgeRule, "data-book-morph must freeze .edge-fade-top::before and .edge-fade-bottom::before");
});
