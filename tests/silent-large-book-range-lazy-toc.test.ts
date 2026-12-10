import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
  CHAPTER_START_ATTRIBUTE,
  createChapterPaginationMarker,
  createLazyChapterPaginationMarker,
  type FoliateChapterBook,
  type FoliateTocItem,
} from "../src/pages/reader/chapter-pagination.ts";
import {
  DEFAULT_RANGE_MIN_BYTES,
  hasZipLocalHeaderSignature,
  openRemoteBookFile,
  parseContentRange,
  RemoteRangeFile,
} from "../src/pages/reader/remote-range-file.ts";

// ---------------------------------------------------------------------------
// Minimal stored-ZIP builder (CRC32 + local headers + Central Directory + EOCD)
// so we can test RemoteRangeFile with foliate-js's real ZipReader/BlobReader.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const checksum = crc32(entry.data);
    const size = entry.data.byteLength;

    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8
    lv.setUint16(8, 0, true); // stored (no compression)
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, entry.data);

    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);
    centralParts.push(centralHeader);

    offset += localHeader.byteLength + size;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const part of centralParts) cdSize += part.byteLength;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);

  const totalLength = offset + cdSize + eocd.byteLength;
  const output = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of localParts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  for (const part of centralParts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  output.set(eocd, cursor);
  return output;
}

interface RecordedRequest {
  url: string;
  range: string | null;
}

function createRangeFetchMock(
  payload: Uint8Array,
  options: {
    supportRange?: boolean;
    exposeContentRange?: boolean;
    rangeErrorStatus?: number;
    tailStatus200?: boolean;
    delayMs?: number;
  } = {},
): { fetchImpl: typeof fetch; requests: RecordedRequest[]; totalBytesServed: () => number } {
  const supportRange = options.supportRange ?? true;
  const exposeContentRange = options.exposeContentRange ?? true;
  const requests: RecordedRequest[] = [];
  let servedBytes = 0;

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = new Headers(init?.headers);
    const range = headers.get("range");
    requests.push({ url, range });

    if (options.delayMs) {
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, options.delayMs));
    }
    if (init?.signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }

    if (range && options.rangeErrorStatus !== undefined) {
      return new Response(null, { status: options.rangeErrorStatus });
    }

    if (range && supportRange) {
      const match = /^bytes=(\d+)-(\d+)$/iu.exec(range.trim());
      if (match) {
        const start = Number(match[1]);
        const end = Math.min(payload.byteLength - 1, Number(match[2]));
        if (options.tailStatus200 && start > 0) {
          servedBytes += payload.byteLength;
          return new Response(payload.slice(), {
            status: 200,
            headers: { "Content-Length": String(payload.byteLength) },
          });
        }
        const slice = payload.slice(start, end + 1);
        servedBytes += slice.byteLength;
        const resHeaders: Record<string, string> = {
          "Accept-Ranges": "bytes",
          "Content-Length": String(slice.byteLength),
        };
        if (exposeContentRange) {
          resHeaders["Content-Range"] = `bytes ${start}-${end}/${payload.byteLength}`;
        }
        return new Response(slice, { status: 206, headers: resHeaders });
      }
    }

    servedBytes += payload.byteLength;
    return new Response(payload.slice(), {
      status: 200,
      headers: { "Content-Length": String(payload.byteLength) },
    });
  }) as typeof fetch;

  return { fetchImpl, requests, totalBytesServed: () => servedBytes };
}

// ---------------------------------------------------------------------------
// Minimal DOM mock for chapter-pagination tests in Node.js
// ---------------------------------------------------------------------------

interface FakeNode {
  nodeType: number;
  ownerDocument: FakeDocument;
  parentNode: FakeElement | null;
  parentElement: FakeElement | null;
  nodeValue?: string;
}

class FakeText implements FakeNode {
  readonly nodeType = 3;
  readonly ownerDocument: FakeDocument;
  parentNode: FakeElement | null = null;
  parentElement: FakeElement | null = null;
  nodeValue: string;

  constructor(doc: FakeDocument, text: string) {
    this.ownerDocument = doc;
    this.nodeValue = text;
  }
}

class FakeElement implements FakeNode {
  readonly nodeType = 1;
  readonly ownerDocument: FakeDocument;
  readonly tagName: string;
  readonly localName: string;
  readonly id: string;
  parentNode: FakeElement | null = null;
  parentElement: FakeElement | null = null;
  private readonly childrenList: FakeNode[] = [];
  private readonly attrs = new Map<string, string>();

  constructor(doc: FakeDocument, tag: string, id = "") {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    this.localName = tag.toLowerCase();
    this.id = id;
    if (id) this.attrs.set("id", id);
  }

  append(node: FakeNode): this {
    node.parentNode = this;
    node.parentElement = this;
    this.childrenList.push(node);
    return this;
  }

  get childNodes(): { item(index: number): FakeNode | null; length: number } {
    return {
      item: (index: number) => this.childrenList[index] ?? null,
      length: this.childrenList.length,
    };
  }

  get _children(): readonly FakeNode[] {
    return this.childrenList;
  }

  get textContent(): string {
    return this.childrenList
      .map((child) => (child.nodeType === 3 ? (child.nodeValue ?? "") : (child as FakeElement).textContent))
      .join("");
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  contains(other: FakeNode): boolean {
    let cursor: FakeNode | null = other;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parentNode;
    }
    return false;
  }
}

class FakeRange {
  startContainer: FakeNode;
  startOffset = 0;
  private readonly doc: FakeDocument;

  constructor(doc: FakeDocument) {
    this.doc = doc;
    this.startContainer = doc.body;
  }

  setStart(node: FakeNode, offset: number): void {
    this.startContainer = node;
    this.startOffset = offset;
  }

  setStartBefore(node: FakeNode): void {
    const parent = node.parentNode;
    if (!parent) throw new Error("Node has no parent");
    const index = parent._children.indexOf(node);
    if (index < 0) throw new Error("Node not found in parent");
    this.startContainer = parent;
    this.startOffset = index;
  }

  collapse(_toStart?: boolean): void {
    // Point range only.
  }

  compareBoundaryPoints(_how: number, other: FakeRange): number {
    const a = this.doc.positionKey(this.startContainer, this.startOffset);
    const b = this.doc.positionKey(other.startContainer, other.startOffset);
    return a < b ? -1 : a > b ? 1 : 0;
  }
}

class FakeDocument {
  readonly nodeType = 9;
  isConnected = true;
  readonly documentElement: FakeElement;
  readonly body: FakeElement;

  constructor() {
    this.documentElement = new FakeElement(this, "html");
    this.body = new FakeElement(this, "body");
    this.documentElement.append(this.body);
  }

  el(tag: string, id = "", text?: string): FakeElement {
    const element = new FakeElement(this, tag, id);
    if (text !== undefined) element.append(new FakeText(this, text));
    return element;
  }

  createRange(): FakeRange {
    return new FakeRange(this);
  }

  getElementById(id: string): FakeElement | null {
    for (const node of this.walk(this.body)) {
      if (node.nodeType === 1 && (node as FakeElement).id === id) {
        return node as FakeElement;
      }
    }
    return null;
  }

  createNodeIterator(root: FakeElement, _whatToShow: number): { nextNode(): FakeNode | null } {
    const nodes = this.walk(root);
    let idx = 0;
    return {
      nextNode: () => (idx < nodes.length ? nodes[idx++] : null),
    };
  }

  querySelectorAll(selector: string): FakeElement[] {
    const allElements = this.walk(this.body)
      .filter((node): node is FakeElement => node.nodeType === 1);
    if (selector === `[${CHAPTER_START_ATTRIBUTE}]`) {
      return allElements.filter((el) => el.hasAttribute(CHAPTER_START_ATTRIBUTE));
    }
    if (selector.includes("h1")) {
      return allElements.filter((el) => {
        if (el.localName !== "h1") return false;
        const parent = el.parentElement;
        if (!parent) return false;
        if (parent === this.body || parent.localName === "section") return true;
        return parent.localName === "header" && parent.parentElement?.localName === "section";
      });
    }
    return [];
  }

  positionKey(container: FakeNode, offset: number): number {
    const nodes = this.walk(this.documentElement);
    if (container.nodeType === 1) {
      const children = (container as FakeElement)._children;
      const target = children[offset];
      if (target) return nodes.indexOf(target) * 1000;
      const idx = nodes.indexOf(container);
      return idx * 1000 + 999;
    }
    const idx = nodes.indexOf(container);
    return idx * 1000 + offset;
  }

  private walk(root: FakeElement): FakeNode[] {
    const result: FakeNode[] = [];
    const visit = (node: FakeNode) => {
      result.push(node);
      if (node.nodeType === 1) {
        for (const child of (node as FakeElement)._children) visit(child);
      }
    };
    visit(root);
    return result;
  }
}

// ===========================================================================
// S7-1 Tests: RemoteRangeFile & openRemoteBookFile
// ===========================================================================

test("S7-1: parses valid Content-Range headers and rejects malformed or wildcard ones", () => {
  assert.deepEqual(parseContentRange("bytes 0-3/157286400"), {
    start: 0,
    end: 3,
    total: 157_286_400,
  });
  assert.equal(parseContentRange("bytes 0-3/*"), null);
  assert.equal(parseContentRange("bytes 5-3/100"), null);
  assert.equal(parseContentRange("bytes 0-100/100"), null);
  assert.equal(parseContentRange(null), null);

  assert.equal(hasZipLocalHeaderSignature(new Uint8Array([0x50, 0x4b, 0x03, 0x04])), true);
  assert.equal(hasZipLocalHeaderSignature(new Uint8Array([0x25, 0x50, 0x44, 0x46])), false);
});

test("S7-1: unpacks real minimal-deflated.epub via foliate-js ZipReader + BlobReader over HTTP Range", async () => {
  const fixturePath = resolve("tests/fixtures/reader-compat/minimal-deflated.epub");
  const rawBytes = new Uint8Array(readFileSync(fixturePath));
  const mock = createRangeFetchMock(rawBytes);

  const opened = await openRemoteBookFile({
    url: "asset://localhost/large.epub",
    extension: "epub",
    mime: "application/epub+zip",
    fetchImpl: mock.fetchImpl,
    minRangeBytes: 1,
    tailPrefetchBytes: 4096,
    chunkSize: 4096,
  });

  assert.equal(opened.mode, "range");
  assert.ok(opened.file instanceof RemoteRangeFile);
  assert.equal(opened.file.size, rawBytes.byteLength);
  assert.equal(opened.file.name, "book.epub");
  assert.equal(opened.file.type, "application/epub+zip");

  // `view.js` checks `isZip(file)` via `file.slice(0, 4).arrayBuffer()` —
  // this must hit the prefetched head cache with zero extra network calls.
  const requestsBeforeMagic = mock.requests.length;
  const magic = new Uint8Array(await opened.file.slice(0, 4).arrayBuffer());
  assert.equal(hasZipLocalHeaderSignature(magic), true);
  assert.equal(mock.requests.length, requestsBeforeMagic);

  // Feed RemoteRangeFile directly into foliate-js's vendored ZipReader + BlobReader.
  const { configure, ZipReader, BlobReader, TextWriter } =
    await import("../public/foliate-js/vendor/zip.js");
  configure({ useWebWorkers: false });
  const reader = new ZipReader(new BlobReader(opened.file));
  const entries = await reader.getEntries();
  const containerEntry = entries.find((entry: { filename: string }) =>
    entry.filename === "META-INF/container.xml");
  assert.ok(containerEntry, "container.xml should be listed in Central Directory");
  const containerXml: string = await containerEntry.getData(new TextWriter());
  assert.match(containerXml, /full-path=/u);
  await reader.close();
});

test("S7-1: reads only Central Directory and opened chapter from a large multi-entry ZIP with bounded LRU cache", async () => {
  const encoder = new TextEncoder();
  const ch1Text = "<html><body><h1>Chapter 1</h1><p>Opening sentence.</p></body></html>";
  const ch2Text = "<html><body><h1>Chapter 2</h1><p>Ending sentence.</p></body></html>";
  const hugeIllustration = new Uint8Array(1_200_000);
  hugeIllustration.fill(0xab);

  const zipBytes = buildStoredZip([
    { name: "OEBPS/ch1.xhtml", data: encoder.encode(ch1Text) },
    { name: "OEBPS/images/huge-plate.bin", data: hugeIllustration },
    { name: "OEBPS/ch2.xhtml", data: encoder.encode(ch2Text) },
  ]);
  assert.ok(zipBytes.byteLength > 1_200_000);

  const mock = createRangeFetchMock(zipBytes);
  const opened = await openRemoteBookFile({
    url: "asset://localhost/illustrated-150mb-sim.epub",
    extension: "epub",
    mime: "application/epub+zip",
    fetchImpl: mock.fetchImpl,
    minRangeBytes: 512 * 1024,
    chunkSize: 32 * 1024,
    maxCachedChunks: 4,
    tailPrefetchBytes: 64 * 1024,
  });

  assert.equal(opened.mode, "range");
  assert.ok(opened.file instanceof RemoteRangeFile);
  const rangeFile = opened.file;

  // Probe (4B) + tail prefetch (64KB) = 2 requests before ZipReader starts.
  assert.equal(mock.requests.length, 2);

  const { configure, ZipReader, BlobReader, TextWriter } =
    await import("../public/foliate-js/vendor/zip.js");
  configure({ useWebWorkers: false });
  const reader = new ZipReader(new BlobReader(rangeFile));
  const entries = await reader.getEntries();
  assert.equal(entries.length, 3);

  // Reading EOCD + Central Directory hit the prefetched 64KB tail with 0 extra fetches!
  assert.equal(mock.requests.length, 2);

  // Opening Chapter 1 must NOT fetch the 1.2MB illustration in the middle.
  const ch1Entry = entries.find((e: { filename: string }) => e.filename === "OEBPS/ch1.xhtml");
  assert.equal(await ch1Entry.getData(new TextWriter()), ch1Text);
  assert.ok(
    mock.totalBytesServed() < 160 * 1024,
    `expected < 160KB fetched for CD + ch1, got ${mock.totalBytesServed()}`,
  );

  // Reading the same chapter again must hit the LRU cache with zero extra requests.
  const reqsAfterFirstCh1 = mock.requests.length;
  assert.equal(await ch1Entry.getData(new TextWriter()), ch1Text);
  assert.equal(mock.requests.length, reqsAfterFirstCh1);

  // Reading across > maxCachedChunks (4) triggers LRU eviction and keeps memory bounded.
  for (let i = 0; i < 6; i += 1) {
    const start = 100_000 + i * 32 * 1024;
    await rangeFile.slice(start, start + 16).arrayBuffer();
  }
  const stats = rangeFile.getCacheStats();
  assert.ok(stats.cachedChunks <= 4, `LRU should stay <= 4 chunks, got ${stats.cachedChunks}`);
  assert.ok(stats.evictions >= 2, `expected LRU evictions, got ${stats.evictions}`);
  await reader.close();
});

test("S7-1: smoothly falls back to blob for harness 200 OK, small EPUBs, PDF, missing Content-Range, and Range errors", async () => {
  const zipBytes = buildStoredZip([
    { name: "a.txt", data: new TextEncoder().encode("hello world") },
  ]);

  // 1. Harness / non-Range server returning 200 OK -> single request, no duplicate fetch!
  const harnessMock = createRangeFetchMock(zipBytes, { supportRange: false });
  const harnessOpened = await openRemoteBookFile({
    url: "/__harness/book.epub",
    extension: "epub",
    mime: "application/epub+zip",
    fetchImpl: harnessMock.fetchImpl,
  });
  assert.equal(harnessOpened.mode, "blob");
  assert.equal(harnessMock.requests.length, 1);
  assert.equal(harnessOpened.file.size, zipBytes.byteLength);

  // 2. Small EPUB (< 8 MiB default threshold) -> falls back to blob.
  assert.ok(zipBytes.byteLength < DEFAULT_RANGE_MIN_BYTES);
  const smallMock = createRangeFetchMock(zipBytes, { supportRange: true });
  const smallOpened = await openRemoteBookFile({
    url: "asset://localhost/small.epub",
    extension: "epub",
    mime: "application/epub+zip",
    fetchImpl: smallMock.fetchImpl,
  });
  assert.equal(smallOpened.mode, "blob");
  assert.equal(smallOpened.file.size, zipBytes.byteLength);

  // 3. PDF -> skips Range probe completely (no Range header sent).
  const pdfBytes = new TextEncoder().encode("%PDF-1.7\nbody");
  const pdfMock = createRangeFetchMock(pdfBytes, { supportRange: true });
  const pdfOpened = await openRemoteBookFile({
    url: "asset://localhost/book.pdf",
    extension: "pdf",
    mime: "application/pdf",
    fetchImpl: pdfMock.fetchImpl,
    minRangeBytes: 1,
  });
  assert.equal(pdfOpened.mode, "blob");
  assert.equal(pdfMock.requests.length, 1);
  assert.equal(pdfMock.requests[0].range, null);

  // 4. 206 without exposed Content-Range header -> falls back to blob.
  const noHeaderMock = createRangeFetchMock(zipBytes, {
    supportRange: true,
    exposeContentRange: false,
  });
  const noHeaderOpened = await openRemoteBookFile({
    url: "asset://localhost/no-cr.epub",
    extension: "epub",
    mime: "application/epub+zip",
    fetchImpl: noHeaderMock.fetchImpl,
    minRangeBytes: 1,
  });
  assert.equal(noHeaderOpened.mode, "blob");
  assert.equal(noHeaderOpened.file.size, zipBytes.byteLength);

  // 5. 416 Range Not Satisfiable on probe -> falls back to full fetch.
  const range416Mock = createRangeFetchMock(zipBytes, { rangeErrorStatus: 416 });
  const range416Opened = await openRemoteBookFile({
    url: "asset://localhost/416.epub",
    extension: "epub",
    mime: "application/epub+zip",
    fetchImpl: range416Mock.fetchImpl,
    minRangeBytes: 1,
  });
  assert.equal(range416Opened.mode, "blob");
  assert.equal(range416Opened.file.size, zipBytes.byteLength);

  // 6. Tail prefetch (at a non-zero offset) returns 200 -> reuses tail response directly without a 3rd request.
  const mediumZipBytes = buildStoredZip([
    { name: "a.txt", data: new Uint8Array(4096).fill(0x41) },
  ]);
  const tail200Mock = createRangeFetchMock(mediumZipBytes, { supportRange: true, tailStatus200: true });
  const tail200Opened = await openRemoteBookFile({
    url: "asset://localhost/tail200.epub",
    extension: "epub",
    mime: "application/epub+zip",
    fetchImpl: tail200Mock.fetchImpl,
    minRangeBytes: 1,
    tailPrefetchBytes: 1024,
  });
  assert.equal(tail200Opened.mode, "blob");
  assert.equal(tail200Mock.requests.length, 2);
  assert.equal(tail200Opened.file.size, mediumZipBytes.byteLength);

  // 7. 404 Not Found -> preserves READER_FILE_404 error.
  const notFoundFetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  await assert.rejects(
    openRemoteBookFile({
      url: "asset://localhost/missing.epub",
      extension: "epub",
      mime: "application/epub+zip",
      fetchImpl: notFoundFetch,
    }),
    /READER_FILE_404/u,
  );
});

test("S7-1: supports nested Blob.slice, concurrent chunk deduplication, stream(), and AbortSignal cache clearing", async () => {
  const payload = new Uint8Array(64 * 1024);
  for (let i = 0; i < payload.byteLength; i += 1) payload[i] = i & 0xff;
  const mock = createRangeFetchMock(payload, { delayMs: 10 });
  const controller = new AbortController();

  const file = new RemoteRangeFile({
    url: "asset://localhost/dedupe.epub",
    size: payload.byteLength,
    name: "book.epub",
    type: "application/epub+zip",
    fetchImpl: mock.fetchImpl,
    signal: controller.signal,
    chunkSize: 8 * 1024,
    maxCachedChunks: 4,
  });

  // Two concurrent reads inside chunk 1 should share one Range request.
  const [a, b] = await Promise.all([
    file.slice(8 * 1024, 8 * 1024 + 32).bytes(),
    file.slice(8 * 1024 + 16, 8 * 1024 + 64).bytes(),
  ]);
  assert.equal(mock.requests.length, 1);
  assert.deepEqual(a, payload.slice(8 * 1024, 8 * 1024 + 32));
  assert.deepEqual(b, payload.slice(8 * 1024 + 16, 8 * 1024 + 64));

  // Nested slice + negative slice + empty slice (0 network calls).
  const nested = await file.slice(8 * 1024, 8 * 1024 + 100).slice(10, -80).bytes();
  assert.deepEqual(nested, payload.slice(8 * 1024 + 10, 8 * 1024 + 20));
  const empty = await file.slice(100, 100).arrayBuffer();
  assert.equal(empty.byteLength, 0);

  // Stream reads chunks cleanly.
  const streamed = new Response(file.slice(8 * 1024, 8 * 1024 + 256).stream());
  const streamedBytes = new Uint8Array(await streamed.arrayBuffer());
  assert.deepEqual(streamedBytes, payload.slice(8 * 1024, 8 * 1024 + 256));

  // Abort clears LRU cache and rejects subsequent reads.
  assert.ok(file.getCacheStats().cachedChunks > 0);
  controller.abort();
  assert.equal(file.getCacheStats().cachedChunks, 0);
  await assert.rejects(file.slice(0, 16).arrayBuffer(), /Aborted/u);
});

// ===========================================================================
// S7-2 Tests: Non-blocking / Lazy createLazyChapterPaginationMarker
// ===========================================================================

test("S7-2: marks initial section synchronously without resolving the rest of a 300-chapter TOC", async () => {
  const totalChapters = 300;
  const sections = Array.from({ length: totalChapters }, (_, i) => ({
    id: `OEBPS/ch${i}.xhtml`,
  }));
  const toc: FoliateTocItem[] = [];
  for (let i = 0; i < totalChapters; i += 1) {
    if (i === 10) {
      toc.push({ label: "Chapter 10A", href: "OEBPS/ch10.xhtml#part-a" });
      toc.push({ label: "Chapter 10B", href: "OEBPS/ch10.xhtml#part-b" });
    } else {
      toc.push({ label: `Chapter ${i}`, href: `OEBPS/ch${i}.xhtml` });
    }
  }

  const resolvedHrefs: string[] = [];
  const book: FoliateChapterBook = {
    sections,
    toc,
    resolveHref: (href: string) => {
      resolvedHrefs.push(href);
      const [path, fragment] = href.split("#");
      const index = sections.findIndex((s) => s.id === path);
      if (index < 0) return null;
      return {
        index,
        anchor: fragment ? (doc: Document) => doc.getElementById(fragment) : () => 0,
      };
    },
  };

  const progressEvents: Array<[number, number]> = [];
  const marker = createLazyChapterPaginationMarker(book, {
    batchSize: 25,
    onProgress: (done, total) => progressEvents.push([done, total]),
  });

  // Constructing the marker performs zero `resolveHref` work.
  assert.equal(resolvedHrefs.length, 0);
  assert.equal(marker.done, false);

  // Build section 10 doc: Part A at top, paragraph, then Part B mid-section.
  const doc10 = new FakeDocument();
  const hA = doc10.el("h2", "part-a", "Chapter 10A");
  const p = doc10.el("p", "", "Body text before 10B.");
  const hB = doc10.el("h2", "part-b", "Chapter 10B");
  doc10.body.append(hA).append(p).append(hB);

  // `mark` resolves ONLY section 10's 2 TOC entries synchronously!
  const markedCount = marker.mark(doc10 as unknown as Document, 10);
  assert.equal(resolvedHrefs.length, 2);
  assert.deepEqual(resolvedHrefs, ["OEBPS/ch10.xhtml#part-a", "OEBPS/ch10.xhtml#part-b"]);
  assert.equal(markedCount, 1);
  assert.equal(hA.hasAttribute(CHAPTER_START_ATTRIBUTE), false);
  assert.equal(hB.hasAttribute(CHAPTER_START_ATTRIBUTE), true);

  // Background pass resolves the remaining 299 entries without re-resolving section 10.
  await marker.startBackground();
  assert.equal(marker.done, true);
  assert.equal(resolvedHrefs.length, totalChapters + 1);
  const lastProgress = progressEvents[progressEvents.length - 1];
  assert.deepEqual(lastProgress, [totalChapters + 1, totalChapters + 1]);
});

test("S7-2: cancels background TOC resolution immediately on book close", async () => {
  const totalChapters = 200;
  const sections = Array.from({ length: totalChapters }, (_, i) => ({
    id: `OEBPS/ch${i}.xhtml`,
  }));
  const toc: FoliateTocItem[] = sections.map((s, i) => ({
    label: `Chapter ${i + 1}`,
    href: s.id,
  }));

  let resolveCalls = 0;
  const book: FoliateChapterBook = {
    sections,
    toc,
    resolveHref: (href: string) => {
      resolveCalls += 1;
      const index = sections.findIndex((s) => s.id === href);
      return { index, anchor: () => 0 };
    },
  };

  let marker!: ReturnType<typeof createLazyChapterPaginationMarker>;
  marker = createLazyChapterPaginationMarker(book, {
    batchSize: 8,
    onProgress: (done) => {
      if (done >= 8) marker.cancel();
    },
  });

  await marker.startBackground();
  assert.equal(marker.done, false);
  assert.equal(resolveCalls, 8, "cancellation must stop after the cancelled batch");
});

test("S7-2: handles async resolveHref, updates active doc on settle, and cancels hung entries without stalling", async () => {
  const sections = [{ id: "ch0.xhtml" }, { id: "hung.xhtml" }, { id: "ch2.xhtml" }];
  const toc: FoliateTocItem[] = [
    { label: "Chapter 1", href: "ch0.xhtml#start-1" },
    { label: "Chapter 2", href: "hung.xhtml" },
    { label: "Chapter 3", href: "ch2.xhtml" },
  ];

  const book: FoliateChapterBook = {
    sections,
    toc,
    resolveHref: (href: string) => {
      if (href.startsWith("ch0.xhtml")) {
        return new Promise((resolvePromise) => {
          setTimeout(() => {
            resolvePromise({
              index: 0,
              anchor: (doc: Document) => doc.getElementById("start-1"),
            });
          }, 15);
        });
      }
      if (href === "hung.xhtml") {
        // Simulates Safari 15.1 hung resolveHref that never settles.
        return new Promise(() => {});
      }
      return Promise.resolve({ index: 2, anchor: () => 0 });
    },
  };

  const doc0 = new FakeDocument();
  const intro = doc0.el("p", "", "Introductory text.");
  const targetHeading = doc0.el("h2", "start-1", "Chapter 1");
  doc0.body.append(intro).append(targetHeading);

  const updates: number[] = [];
  const marker = createLazyChapterPaginationMarker(book, {
    batchSize: 1,
    entryTimeoutMs: 40,
    onSectionUpdated: (index) => updates.push(index),
  });

  // First call is non-blocking even when resolveHref is async.
  assert.equal(marker.mark(doc0 as unknown as Document, 0), 0);

  // Background completes despite hung.xhtml timing out after 40ms, and updates doc0!
  await marker.startBackground();
  assert.equal(marker.done, true);
  assert.equal(targetHeading.hasAttribute(CHAPTER_START_ATTRIBUTE), true);
  assert.ok(updates.includes(0));

  // Verify cancel() aborts an in-flight hung resolveHref immediately (no 5s wait).
  const hungOnlyBook: FoliateChapterBook = {
    sections: [{ id: "stuck.xhtml" }],
    toc: [{ label: "Chapter 1", href: "stuck.xhtml" }],
    resolveHref: () => new Promise(() => {}),
  };
  const hungMarker = createLazyChapterPaginationMarker(hungOnlyBook, {
    entryTimeoutMs: 5_000,
  });
  const startedAt = Date.now();
  const bg = hungMarker.startBackground();
  setTimeout(() => hungMarker.cancel(), 10);
  await bg;
  assert.ok(Date.now() - startedAt < 500, "cancel() should abort hung entry without waiting for timeout");
});

test("S7-2: lazy marker matches createChapterPaginationMarker output including nested sections and broken TOC entries", async () => {
  const toc: FoliateTocItem[] = [
    {
      label: "Part I",
      href: "broken.xhtml",
      subitems: [
        {
          label: "Chapter 1",
          href: "body.xhtml#ch1",
          subitems: [{ label: "Section 1.1", href: "body.xhtml#sec1" }],
        },
        { label: "Chapter 2", href: "body.xhtml#ch2" },
      ],
    },
  ];
  const book: FoliateChapterBook = {
    sections: [{ id: "body.xhtml" }],
    toc,
    resolveHref: (href: string) => {
      if (href === "broken.xhtml") return null;
      const fragment = href.split("#")[1];
      return {
        index: 0,
        anchor: (doc: Document) => doc.getElementById(fragment),
      };
    },
  };

  const makeDoc = () => {
    const doc = new FakeDocument();
    doc.body
      .append(doc.el("p", "", "Preamble"))
      .append(doc.el("h2", "ch1", "Chapter 1"))
      .append(doc.el("p", "", "Chapter 1 body"))
      .append(doc.el("h3", "sec1", "Section 1.1"))
      .append(doc.el("h2", "ch2", "Chapter 2"));
    return doc;
  };

  const eagerDoc = makeDoc();
  const eagerMark = await createChapterPaginationMarker(book);
  const eagerCount = eagerMark(eagerDoc as unknown as Document, 0);

  const lazyDoc = makeDoc();
  const lazyMarker = createLazyChapterPaginationMarker(book);
  lazyMarker.mark(lazyDoc as unknown as Document, 0);
  await lazyMarker.startBackground();
  const lazyCount = lazyMarker.mark(lazyDoc as unknown as Document, 0);

  assert.equal(lazyCount, eagerCount);
  assert.equal(lazyCount, 2);
  const idsOf = (doc: FakeDocument) =>
    doc.querySelectorAll(`[${CHAPTER_START_ATTRIBUTE}]`).map((el) => el.id);
  assert.deepEqual(idsOf(lazyDoc), idsOf(eagerDoc));
  assert.deepEqual(idsOf(lazyDoc), ["ch1", "ch2"]);
});
