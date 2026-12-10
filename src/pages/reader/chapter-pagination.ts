export const CHAPTER_START_ATTRIBUTE = "data-lantern-chapter-start";

export interface FoliateTocItem {
  label?: unknown;
  href?: unknown;
  subitems?: readonly FoliateTocItem[] | null;
}

interface FoliateResolvedTarget {
  index: number;
  anchor?: unknown;
}

export interface FoliateChapterBook {
  toc?: readonly FoliateTocItem[] | null;
  sections?: readonly { id?: unknown }[] | null;
  resolveHref?: (href: string) => unknown | Promise<unknown>;
}

interface TocEntry {
  item: FoliateTocItem;
  depth: number;
  order: number;
}

interface ResolvedTocEntry extends TocEntry {
  href: string;
  target: FoliateResolvedTarget;
}

export type TocUnitKind = "structural" | "chapter" | "section" | "unknown";

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_NODE = 9;
const SHOW_ELEMENT_AND_TEXT = 0x5;
const START_TO_START = 0;

const IGNORED_CONTENT_TAGS = new Set([
  "HEAD",
  "LINK",
  "META",
  "NOSCRIPT",
  "SCRIPT",
  "STYLE",
  "TEMPLATE",
  "TITLE",
]);

const MEDIA_CONTENT_TAGS = new Set([
  "AUDIO",
  "CANVAS",
  "EMBED",
  "HR",
  "IFRAME",
  "IMG",
  "MATH",
  "OBJECT",
  "SVG",
  "VIDEO",
]);

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIALOG",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HGROUP",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

function normalizedTagName(element: Element): string {
  return (element.localName || element.tagName).toUpperCase();
}

function flattenToc(
  items: readonly FoliateTocItem[],
  depth = 0,
  result: TocEntry[] = [],
  seen: Set<FoliateTocItem> = new Set(),
): TocEntry[] {
  for (const item of items) {
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    result.push({ item, depth, order: result.length });
    if (Array.isArray(item.subitems)) {
      flattenToc(item.subitems, depth + 1, result, seen);
    }
  }
  return result;
}

function tocLabel(item: FoliateTocItem): string {
  return typeof item.label === "string" ? item.label.trim() : "";
}

export function tocUnitKind(item: FoliateTocItem): TocUnitKind {
  const rawLabel = tocLabel(item).normalize("NFKC");
  const label = rawLabel.replace(/[\s:–—-]+/gu, " ").trim();
  if (!label) return "unknown";

  if (/^(?:section|subsection)\b/iu.test(label)
    || /^(?:\d+(?:\.\d+)+)\b/u.test(rawLabel.trim())
    || /^第[\d零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+节/u.test(label)) {
    return "section";
  }
  if (/^(?:volume|book|part|division|act)\b/iu.test(label) || /^第[\d零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+[卷部篇集]/u.test(label)) {
    return "structural";
  }
  if (/^(?:chapter|scene|prologue|epilogue)\b/iu.test(label) || /^第[\d零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+[章回]/u.test(label)) {
    return "chapter";
  }
  return "unknown";
}

/** Selects semantic reading units without promoting nested sections. */
export function selectChapterLevelItems(
  toc: readonly FoliateTocItem[],
  validItems: ReadonlySet<FoliateTocItem>,
): FoliateTocItem[] {
  const entries = flattenToc(toc);
  const validEntries = entries.filter(({ item }) => validItems.has(item));
  if (validEntries.length === 0) return [];

  const selected = new Set<FoliateTocItem>();
  const add = (item: FoliateTocItem) => {
    if (validItems.has(item) && tocUnitKind(item) !== "section") selected.add(item);
  };

  // Labels are the strongest signal. Include structural reading units and
  // chapters at any nesting depth, while explicitly excluding sections.
  for (const { item } of validEntries) {
    const kind = tocUnitKind(item);
    if (kind === "structural" || kind === "chapter") add(item);
  }

  // Literary chapter titles often do not contain "Chapter". Direct children
  // of a labelled Book/Part/Act are reading units unless their own label
  // explicitly identifies a section.
  const addStructuralChildren = (item: FoliateTocItem) => {
    for (const child of item.subitems ?? []) {
      const kind = tocUnitKind(child);
      if (kind === "section") continue;
      add(child);
      if (kind === "structural") addStructuralChildren(child);
    }
  };
  for (const { item } of entries) {
    if (tocUnitKind(item) === "structural") addStructuralChildren(item);
  }

  // A single valid or invalid book-title wrapper with several children is a
  // common EPUB shape. Preserve the existing conservative unwrap heuristic.
  if (toc.length === 1) {
    const directChildren = (toc[0].subitems ?? [])
      .filter((item) => validItems.has(item) && tocUnitKind(item) !== "section");
    if (directChildren.length >= 2) directChildren.forEach(add);
  }

  if (selected.size > 0) {
    return entries
      .filter(({ item }) => selected.has(item))
      .sort((left, right) => left.order - right.order)
      .map(({ item }) => item);
  }

  const shallowestDepth = Math.min(...validEntries.map(({ depth }) => depth));
  return validEntries
    .filter(({ depth, item }) => depth === shallowestDepth && tocUnitKind(item) !== "section")
    .sort((left, right) => left.order - right.order)
    .map(({ item }) => item);
}

function hrefForItem(item: FoliateTocItem): string | null {
  return typeof item.href === "string"
    && item.href.length > 0
    && item.href !== "null"
    ? item.href
    : null;
}

function asResolvedTarget(value: unknown): FoliateResolvedTarget | null {
  if (!value || typeof value !== "object") return null;
  const index = (value as { index?: unknown }).index;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return null;
  return {
    index,
    anchor: (value as { anchor?: unknown }).anchor,
  };
}

function isNode(value: unknown): value is Node {
  return Boolean(
    value
    && typeof value === "object"
    && typeof (value as { nodeType?: unknown }).nodeType === "number",
  );
}

function isRange(value: unknown): value is Range {
  return Boolean(
    value
    && typeof value === "object"
    && isNode((value as { startContainer?: unknown }).startContainer)
    && typeof (value as { startOffset?: unknown }).startOffset === "number",
  );
}

function resolveAnchor(anchor: unknown, doc: Document): unknown {
  if (typeof anchor !== "function") return anchor ?? 0;
  try {
    return (anchor as (document: Document) => unknown)(doc);
  } catch {
    return null;
  }
}

function rangeForAnchor(doc: Document, anchor: unknown): Range | null {
  if (typeof anchor === "number") {
    if (anchor !== 0) return null;
    const root = doc.body ?? doc.documentElement;
    if (!root) return null;
    const range = doc.createRange();
    range.setStart(root, 0);
    range.collapse(true);
    return range;
  }

  if (isRange(anchor)) {
    if (anchor.startContainer.ownerDocument !== doc) return null;
    const range = doc.createRange();
    try {
      range.setStart(anchor.startContainer, anchor.startOffset);
      range.collapse(true);
      return range;
    } catch {
      return null;
    }
  }

  if (!isNode(anchor)) return null;
  const ownerDocument = anchor.nodeType === DOCUMENT_NODE
    ? anchor as Document
    : anchor.ownerDocument;
  if (ownerDocument !== doc) return null;

  const range = doc.createRange();
  try {
    if (anchor.nodeType === DOCUMENT_NODE) {
      const root = doc.body ?? doc.documentElement;
      if (!root) return null;
      range.setStart(root, 0);
    } else if (anchor.parentNode) {
      range.setStartBefore(anchor);
    } else {
      range.setStart(anchor, 0);
    }
    range.collapse(true);
    return range;
  } catch {
    return null;
  }
}

function elementAtAnchor(doc: Document, anchor: unknown): Element | null {
  if (isNode(anchor)) {
    if (anchor.nodeType === ELEMENT_NODE) return anchor as Element;
    return anchor.parentElement;
  }
  if (!isRange(anchor) || anchor.startContainer.ownerDocument !== doc) return null;

  const container = anchor.startContainer;
  if (container.nodeType === ELEMENT_NODE) {
    const child = container.childNodes.item(anchor.startOffset);
    if (child?.nodeType === ELEMENT_NODE) return child as Element;
    return container as Element;
  }
  return container.parentElement;
}

function isIgnoredContent(node: Node, root: Element): boolean {
  let element = node.nodeType === ELEMENT_NODE ? node as Element : node.parentElement;
  while (element && element !== root) {
    if (
      IGNORED_CONTENT_TAGS.has(normalizedTagName(element))
      || element.hasAttribute("hidden")
      || element.getAttribute("aria-hidden") === "true"
    ) {
      return true;
    }
    element = element.parentElement;
  }
  return false;
}

function meaningfulRange(doc: Document, startAt?: Range): Range | null {
  const root = doc.body ?? doc.documentElement;
  if (!root) return null;
  const iterator = doc.createNodeIterator(root, SHOW_ELEMENT_AND_TEXT);
  const range = doc.createRange();
  let node: Node | null;

  while ((node = iterator.nextNode())) {
    if (isIgnoredContent(node, root)) continue;

    if (node.nodeType === TEXT_NODE) {
      const text = node.nodeValue ?? "";
      const offset = text.search(/\S/u);
      if (offset < 0) continue;
      range.setStart(node, offset);
      range.collapse(true);
    } else if (
      node.nodeType === ELEMENT_NODE
      && MEDIA_CONTENT_TAGS.has(normalizedTagName(node as Element))
    ) {
      try {
        range.setStartBefore(node);
        range.collapse(true);
      } catch {
        continue;
      }
    } else {
      continue;
    }

    if (!startAt || range.compareBoundaryPoints(START_TO_START, startAt) >= 0) {
      return range;
    }
  }
  return null;
}

function closestBlock(element: Element | null, doc: Document): Element | null {
  const root = doc.body ?? doc.documentElement;
  let current = element;
  while (current && current !== root && current !== doc.documentElement) {
    if (BLOCK_TAGS.has(normalizedTagName(current))) return current;
    current = current.parentElement;
  }
  return null;
}

function blockForAnchor(doc: Document, anchor: unknown, anchorRange: Range): Element | null {
  const directElement = elementAtAnchor(doc, anchor);
  const directBlock = closestBlock(directElement, doc);
  const isEmptyInlineAnchor = directElement
    && !BLOCK_TAGS.has(normalizedTagName(directElement))
    && !(directElement.textContent ?? "").trim();
  if (directBlock && !isEmptyInlineAnchor) return directBlock;

  // EPUB 2 books often place an empty named anchor immediately before the
  // actual heading. In that case, mark the following content block rather
  // than the inline anchor, because CSS fragmentation ignores inline boxes.
  const nextContent = meaningfulRange(doc, anchorRange);
  return closestBlock(nextContent?.startContainer.parentElement ?? null, doc) ?? directBlock;
}

function hasMeaningfulContentBefore(doc: Document, element: Element): boolean {
  const firstContent = meaningfulRange(doc);
  if (!firstContent) return false;

  const elementStart = doc.createRange();
  try {
    elementStart.setStartBefore(element);
    elementStart.collapse(true);
  } catch {
    return false;
  }
  return firstContent.compareBoundaryPoints(START_TO_START, elementStart) < 0;
}

function reliableFallbackHeadings(doc: Document): Element[] {
  const root = doc.body ?? doc.documentElement;
  if (!root) return [];
  const candidates = Array.from(doc.querySelectorAll(
    "body > h1, section > h1, section > header > h1",
  ));
  return candidates.filter((element) => (
    !isIgnoredContent(element, root)
    && tocUnitKind({ label: element.textContent ?? "" }) !== "section"
    && hasMeaningfulContentBefore(doc, element)
  ));
}

/** Reports chapter-resolve progress. `done` stalling below `total` on Safari
 * 15.1 is the signal that a section resolve hung (foliate swallows the error),
 * which is what wedges the reader on "Preparing book…". Kept as an injected
 * callback so this module stays free of the Tauri diagnostics import. */
export type ChapterResolveProgress = (done: number, total: number) => void;

async function resolveTocEntries(
  book: FoliateChapterBook,
  onProgress?: ChapterResolveProgress,
): Promise<ResolvedTocEntry[]> {
  if (!Array.isArray(book.toc) || typeof book.resolveHref !== "function") return [];
  const entries = flattenToc(book.toc);
  const withHref = entries
    .map((entry) => ({ entry, href: hrefForItem(entry.item) }))
    .filter((item): item is { entry: TocEntry; href: string } => Boolean(item.href));
  const total = withHref.length;

  let done = 0;
  onProgress?.(0, total);

  const resolved = await Promise.all(withHref.map(async ({ entry, href }) => {
    try {
      const target = asResolvedTarget(await book.resolveHref?.(href));
      done += 1;
      onProgress?.(done, total);
      return target ? { ...entry, href, target } : null;
    } catch {
      done += 1;
      onProgress?.(done, total);
      return null;
    }
  }));

  return resolved.filter((entry): entry is ResolvedTocEntry => entry !== null);
}

const DEFAULT_LAZY_BATCH_SIZE = 16;
const DEFAULT_LAZY_ENTRY_TIMEOUT_MS = 1_500;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null
    && (typeof value === "object" || typeof value === "function")
    && typeof (value as { then?: unknown }).then === "function"
  );
}

function safeDecodeURI(value: string): string {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
}

function stripHrefFragment(href: string): string {
  const hashIndex = href.indexOf("#");
  return hashIndex >= 0 ? href.slice(0, hashIndex) : href;
}

function buildTargetsByIndex(
  resolvedEntries: readonly ResolvedTocEntry[],
  selectedItems: ReadonlySet<FoliateTocItem>,
): Map<number, unknown[]> {
  const targetsByIndex = new Map<number, unknown[]>();
  const duplicateTargets = new Set<string>();

  for (const { item, href, target } of resolvedEntries) {
    if (!selectedItems.has(item)) continue;
    const duplicateKey = `${target.index}\u0000${href}`;
    if (duplicateTargets.has(duplicateKey)) continue;
    duplicateTargets.add(duplicateKey);
    const targets = targetsByIndex.get(target.index) ?? [];
    targets.push(target.anchor);
    targetsByIndex.set(target.index, targets);
  }

  return targetsByIndex;
}

function applyChapterStartMarks(
  doc: Document,
  targets: readonly unknown[],
): { count: number; changed: boolean } {
  const desired = new Set<Element>();
  for (const unresolvedAnchor of targets) {
    const anchor = resolveAnchor(unresolvedAnchor, doc);
    const anchorRange = rangeForAnchor(doc, anchor);
    if (!anchorRange) continue;
    const block = blockForAnchor(doc, anchor, anchorRange);
    if (!block || desired.has(block) || !hasMeaningfulContentBefore(doc, block)) continue;
    desired.add(block);
  }

  // Supplement incomplete or missing TOCs with only high-confidence h1
  // structures. Generic h2/h3 headings are deliberately excluded.
  for (const heading of reliableFallbackHeadings(doc)) {
    const alreadyCovered = Array.from(desired).some((element) => (
      element === heading || element.contains(heading) || heading.contains(element)
    ));
    if (alreadyCovered) continue;
    desired.add(heading);
  }

  let changed = false;
  for (const element of doc.querySelectorAll(`[${CHAPTER_START_ATTRIBUTE}]`)) {
    if (!desired.has(element)) {
      element.removeAttribute(CHAPTER_START_ATTRIBUTE);
      changed = true;
    }
  }
  for (const element of desired) {
    if (!element.hasAttribute(CHAPTER_START_ATTRIBUTE)) {
      element.setAttribute(CHAPTER_START_ATTRIBUTE, "");
      changed = true;
    }
  }

  return { count: desired.size, changed };
}

/**
 * Builds an immutable TOC-derived marker function. Call the returned function
 * synchronously from Foliate's `load` event before paginator measurement.
 */
export async function createChapterPaginationMarker(
  book: FoliateChapterBook,
  onProgress?: ChapterResolveProgress,
): Promise<(doc: Document, index: number) => number> {
  const resolvedEntries = await resolveTocEntries(book, onProgress);
  const validItems = new Set(resolvedEntries.map(({ item }) => item));
  const selectedItems = new Set(selectChapterLevelItems(book.toc ?? [], validItems));
  const targetsByIndex = buildTargetsByIndex(resolvedEntries, selectedItems);

  return (doc: Document, index: number): number =>
    applyChapterStartMarks(doc, targetsByIndex.get(index) ?? []).count;
}

export interface LazyChapterPaginationMarkerOptions {
  onProgress?: ChapterResolveProgress;
  /** Called if async/background resolution updates marks on an active section doc. */
  onSectionUpdated?: (index: number, doc: Document, count: number) => void;
  /** Number of TOC entries resolved per background tick (default: 16). */
  batchSize?: number;
  /** Per-entry timeout in ms for async `resolveHref` calls (default: 1500). */
  entryTimeoutMs?: number;
}

export interface LazyChapterPaginationMarker {
  /**
   * Synchronously marks chapter starts on `doc` for spine section `index`.
   * Resolves only the TOC entries targeting `index` on demand when `resolveHref`
   * is synchronous, and kicks off priority resolution when it is async.
   */
  mark(doc: Document, index: number): number;
  /**
   * Progressively resolves the remaining TOC entries in yielded background
   * batches after first paint. Safe to call multiple times; resolves early on
   * `cancel()`.
   */
  startBackground(): Promise<void>;
  /** Stops background work immediately and releases live document references. */
  cancel(): void;
  readonly done: boolean;
}

interface LazyEntrySlot {
  entry: TocEntry;
  href: string;
  status: "pending" | "resolved" | "invalid";
  target: FoliateResolvedTarget | null;
}

/**
 * Non-blocking counterpart to `createChapterPaginationMarker`. Instead of
 * awaiting every TOC entry before the first page renders, it resolves only the
 * current section's TOC entries on demand during `load` and finishes the rest
 * progressively in cancellable background batches.
 */
export function createLazyChapterPaginationMarker(
  book: FoliateChapterBook,
  options: LazyChapterPaginationMarkerOptions = {},
): LazyChapterPaginationMarker {
  const toc = Array.isArray(book.toc) ? book.toc : [];
  const resolveHref = typeof book.resolveHref === "function" ? book.resolveHref.bind(book) : null;
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_LAZY_BATCH_SIZE));
  const entryTimeoutMs = Math.max(
    1,
    Math.trunc(options.entryTimeoutMs ?? DEFAULT_LAZY_ENTRY_TIMEOUT_MS),
  );

  const slots: LazyEntrySlot[] = resolveHref
    ? flattenToc(toc)
      .map((entry) => ({ entry, href: hrefForItem(entry.item) }))
      .filter((item): item is { entry: TocEntry; href: string } => Boolean(item.href))
      .map(({ entry, href }) => ({
        entry,
        href,
        status: "pending" as const,
        target: null,
      }))
    : [];

  const total = slots.length;
  const validOrPendingItems = new Set<FoliateTocItem>(slots.map((slot) => slot.entry.item));
  let selectedItems: Set<FoliateTocItem> = new Set();
  let selectionDirty = true;
  let targetsDirty = true;
  let targetsByIndex = new Map<number, unknown[]>();
  let resolvedCount = 0;
  let finished = total === 0;
  let cancelled = false;
  let progressStarted = false;
  let backgroundPromise: Promise<void> | null = null;

  const activeDocs = new Map<number, Document>();
  const inFlightBySlot = new Map<number, Promise<void>>();
  const cancelListeners = new Set<() => void>();

  // Build an O(1) lookup from spine section index to TOC slots whose href path
  // matches `book.sections[index].id`, so the initial section can resolve only
  // its own TOC items synchronously without touching the rest of the book.
  const slotsBySectionHint = new Map<number, number[]>();
  if (Array.isArray(book.sections) && slots.length > 0) {
    const pathToSectionIndices = new Map<string, number[]>();
    const registerPath = (key: string, sectionIndex: number) => {
      if (!key) return;
      const existing = pathToSectionIndices.get(key);
      if (existing) {
        if (!existing.includes(sectionIndex)) existing.push(sectionIndex);
      } else {
        pathToSectionIndices.set(key, [sectionIndex]);
      }
    };
    for (let i = 0; i < book.sections.length; i += 1) {
      const id = book.sections[i]?.id;
      if (typeof id !== "string" || id.length === 0) continue;
      registerPath(id, i);
      const decoded = safeDecodeURI(id);
      if (decoded !== id) registerPath(decoded, i);
    }

    for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
      const base = stripHrefFragment(slots[slotIndex].href);
      const decodedBase = safeDecodeURI(base);
      const matched = pathToSectionIndices.get(base) ?? pathToSectionIndices.get(decodedBase);
      if (!matched) continue;
      for (const sectionIndex of matched) {
        const list = slotsBySectionHint.get(sectionIndex);
        if (list) list.push(slotIndex);
        else slotsBySectionHint.set(sectionIndex, [slotIndex]);
      }
    }
  }

  const ensureTargetsUpToDate = () => {
    if (selectionDirty) {
      selectedItems = new Set(selectChapterLevelItems(toc, validOrPendingItems));
      selectionDirty = false;
      targetsDirty = true;
    }
    if (targetsDirty) {
      const resolvedEntries: ResolvedTocEntry[] = [];
      for (const slot of slots) {
        if (slot.status === "resolved" && slot.target) {
          resolvedEntries.push({
            ...slot.entry,
            href: slot.href,
            target: slot.target,
          });
        }
      }
      targetsByIndex = buildTargetsByIndex(resolvedEntries, selectedItems);
      targetsDirty = false;
    }
  };

  const refreshActiveDocs = (onlyIndex?: number) => {
    if (cancelled || activeDocs.size === 0) return;
    ensureTargetsUpToDate();
    const indices = onlyIndex === undefined ? Array.from(activeDocs.keys()) : [onlyIndex];
    for (const index of indices) {
      const doc = activeDocs.get(index);
      if (!doc) continue;
      if (doc.isConnected === false) {
        activeDocs.delete(index);
        continue;
      }
      const result = applyChapterStartMarks(doc, targetsByIndex.get(index) ?? []);
      if (result.changed) {
        options.onSectionUpdated?.(index, doc, result.count);
      }
    }
  };

  const reportProgress = () => {
    progressStarted = true;
    options.onProgress?.(resolvedCount, total);
  };

  const commitSlot = (
    slotIndex: number,
    target: FoliateResolvedTarget | null,
    refreshImmediately: boolean,
  ) => {
    const slot = slots[slotIndex];
    if (cancelled || !slot || slot.status !== "pending") return;
    if (target) {
      slot.status = "resolved";
      slot.target = target;
    } else {
      slot.status = "invalid";
      slot.target = null;
      validOrPendingItems.delete(slot.entry.item);
      selectionDirty = true;
    }
    targetsDirty = true;
    resolvedCount += 1;
    if (resolvedCount >= total) finished = true;
    reportProgress();
    if (refreshImmediately) {
      refreshActiveDocs(target ? target.index : undefined);
    }
  };

  const awaitWithTimeoutAndCancel = (
    thenable: PromiseLike<unknown>,
  ): Promise<{ timedOutOrCancelled: boolean; value: unknown }> => new Promise((resolve) => {
    if (cancelled) {
      resolve({ timedOutOrCancelled: true, value: null });
      return;
    }
    let settled = false;
    const cleanup = () => {
      globalThis.clearTimeout(timer);
      cancelListeners.delete(onCancel);
    };
    const finish = (timedOutOrCancelled: boolean, value: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ timedOutOrCancelled, value });
    };
    const onCancel = () => finish(true, null);
    const timer = globalThis.setTimeout(() => finish(true, null), entryTimeoutMs);
    cancelListeners.add(onCancel);

    Promise.resolve(thenable).then(
      (value) => finish(false, value),
      () => finish(false, null),
    );
  });

  const yieldToMain = (): Promise<void> => new Promise((resolve) => {
    if (cancelled) {
      resolve();
      return;
    }
    const onCancel = () => {
      globalThis.clearTimeout(timer);
      cancelListeners.delete(onCancel);
      resolve();
    };
    const timer = globalThis.setTimeout(() => {
      cancelListeners.delete(onCancel);
      resolve();
    }, 0);
    cancelListeners.add(onCancel);
  });

  const resolveSlot = (slotIndex: number, refreshOnAsyncSettle: boolean): Promise<void> | null => {
    const slot = slots[slotIndex];
    if (cancelled || !slot || slot.status !== "pending" || !resolveHref) return null;
    const existing = inFlightBySlot.get(slotIndex);
    if (existing) return existing;

    let rawResult: unknown;
    try {
      rawResult = resolveHref(slot.href);
    } catch {
      commitSlot(slotIndex, null, false);
      return null;
    }

    if (!isThenable(rawResult)) {
      commitSlot(slotIndex, asResolvedTarget(rawResult), false);
      return null;
    }

    const promise = awaitWithTimeoutAndCancel(rawResult)
      .then(({ timedOutOrCancelled, value }) => {
        if (cancelled) return;
        commitSlot(
          slotIndex,
          timedOutOrCancelled ? null : asResolvedTarget(value),
          refreshOnAsyncSettle,
        );
      })
      .finally(() => {
        inFlightBySlot.delete(slotIndex);
      });

    inFlightBySlot.set(slotIndex, promise);
    return promise;
  };

  return {
    mark(doc: Document, index: number): number {
      if (!cancelled) {
        activeDocs.set(index, doc);
        const hintSlots = slotsBySectionHint.get(index);
        if (hintSlots) {
          for (const slotIndex of hintSlots) {
            resolveSlot(slotIndex, true);
          }
        }
      }
      ensureTargetsUpToDate();
      return applyChapterStartMarks(doc, targetsByIndex.get(index) ?? []).count;
    },

    startBackground(): Promise<void> {
      if (cancelled) return Promise.resolve();
      if (finished) {
        if (!progressStarted) reportProgress();
        return Promise.resolve();
      }
      if (backgroundPromise) return backgroundPromise;

      backgroundPromise = (async () => {
        if (!progressStarted) reportProgress();

        let cursor = 0;
        while (!cancelled && cursor < slots.length) {
          const pendingAsync: Promise<void>[] = [];
          let processedInBatch = 0;

          while (!cancelled && cursor < slots.length && processedInBatch < batchSize) {
            const slotIndex = cursor;
            cursor += 1;
            if (slots[slotIndex].status !== "pending") continue;
            processedInBatch += 1;
            const maybeAsync = resolveSlot(slotIndex, false);
            if (maybeAsync) pendingAsync.push(maybeAsync);
          }

          if (pendingAsync.length > 0) {
            await Promise.all(pendingAsync);
          }
          if (cancelled) return;

          refreshActiveDocs();

          if (cursor < slots.length && processedInBatch > 0) {
            await yieldToMain();
          }
        }

        if (!cancelled) {
          finished = true;
          refreshActiveDocs();
        }
      })();

      return backgroundPromise;
    },

    cancel(): void {
      if (cancelled) return;
      cancelled = true;
      activeDocs.clear();
      inFlightBySlot.clear();
      const listeners = Array.from(cancelListeners);
      cancelListeners.clear();
      for (const listener of listeners) listener();
    },

    get done(): boolean {
      return finished;
    },
  };
}
