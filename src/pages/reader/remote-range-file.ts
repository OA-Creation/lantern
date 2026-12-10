export const DEFAULT_RANGE_MIN_BYTES = 8 * 1024 * 1024;
export const DEFAULT_RANGE_CHUNK_SIZE = 128 * 1024;
export const DEFAULT_RANGE_MAX_CACHED_CHUNKS = 32;
export const DEFAULT_RANGE_TAIL_PREFETCH_BYTES = 64 * 1024;

const PROBE_BYTES = 4;
const MAX_DIRECT_READ_CHUNKS = 4;
const RANGE_ELIGIBLE_EXTENSIONS = new Set(["epub", "cbz", "fbz"]);
const FALLBACK_RANGE_ERROR_STATUSES = new Set([400, 405, 416, 501]);

export interface ParsedContentRange {
  start: number;
  end: number;
  total: number;
}

export interface RemoteRangeCacheStats {
  cachedChunks: number;
  cachedBytes: number;
  networkRequests: number;
  cacheHits: number;
  bytesFetched: number;
  evictions: number;
}

export interface RemoteRangeFileOptions {
  url: string;
  size: number;
  name: string;
  type: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  chunkSize?: number;
  maxCachedChunks?: number;
  requestTimeoutMs?: number;
  headBytes?: Uint8Array | null;
  tailStart?: number;
  tailBytes?: Uint8Array | null;
}

export interface OpenRemoteBookFileOptions {
  url: string;
  extension: string;
  mime: string;
  fileName?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  minRangeBytes?: number;
  chunkSize?: number;
  maxCachedChunks?: number;
  tailPrefetchBytes?: number;
  fetchTimeoutMs?: number;
  readTimeoutMs?: number;
  onFetchDone?: (status: number, phase: "probe" | "full") => void;
}

export interface OpenedRemoteBookFile {
  file: File | RemoteRangeFile;
  mode: "range" | "blob";
  status: number;
}

export function parseContentRange(header: string | null): ParsedContentRange | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/iu.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start)
    || !Number.isSafeInteger(end)
    || !Number.isSafeInteger(total)
    || start < 0
    || end < start
    || total <= end
  ) {
    return null;
  }
  return { start, end, total };
}

export function hasZipLocalHeaderSignature(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4
    && bytes[0] === 0x50
    && bytes[1] === 0x4b
    && bytes[2] === 0x03
    && bytes[3] === 0x04
  );
}

function createAbortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function withTimeoutPromise<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  code: string,
): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => reject(new Error(code)), timeoutMs);
    promise.then(
      (value) => {
        globalThis.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        globalThis.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function clampSliceIndex(value: number | undefined, size: number, fallback: number): number {
  if (value === undefined) return fallback;
  const truncated = Number.isFinite(value) ? Math.trunc(value) : fallback;
  if (truncated < 0) return Math.max(size + truncated, 0);
  return Math.min(truncated, size);
}

function toExactArrayBuffer(bytes: Uint8Array<ArrayBuffer>): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

class RangeBackedStore {
  readonly url: string;
  readonly size: number;
  readonly chunkSize: number;
  readonly maxCachedChunks: number;
  private readonly fetchImpl: typeof fetch;
  private readonly signal?: AbortSignal;
  private readonly requestTimeoutMs?: number;
  private headBytes: Uint8Array<ArrayBuffer> | null;
  private tailStart: number;
  private tailBytes: Uint8Array<ArrayBuffer> | null;
  private readonly lru = new Map<number, Uint8Array<ArrayBuffer>>();
  private readonly inFlight = new Map<number, Promise<Uint8Array<ArrayBuffer>>>();
  private networkRequests = 0;
  private cacheHits = 0;
  private bytesFetched = 0;
  private evictions = 0;

  constructor(options: RemoteRangeFileOptions) {
    this.url = options.url;
    this.size = options.size;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.signal = options.signal;
    this.chunkSize = Math.max(1024, Math.trunc(options.chunkSize ?? DEFAULT_RANGE_CHUNK_SIZE));
    this.maxCachedChunks = Math.max(1, Math.trunc(options.maxCachedChunks ?? DEFAULT_RANGE_MAX_CACHED_CHUNKS));
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.headBytes = options.headBytes ? new Uint8Array(options.headBytes) : null;
    this.tailStart = options.tailStart ?? options.size;
    this.tailBytes = options.tailBytes ? new Uint8Array(options.tailBytes) : null;

    if (this.signal) {
      if (this.signal.aborted) {
        this.clearCache();
      } else {
        this.signal.addEventListener("abort", () => this.clearCache(), { once: true });
      }
    }
  }

  clearCache(): void {
    this.lru.clear();
    this.inFlight.clear();
    this.tailBytes = null;
  }

  getStats(): RemoteRangeCacheStats {
    let cachedBytes = 0;
    for (const chunk of this.lru.values()) cachedBytes += chunk.byteLength;
    return {
      cachedChunks: this.lru.size,
      cachedBytes,
      networkRequests: this.networkRequests,
      cacheHits: this.cacheHits,
      bytesFetched: this.bytesFetched,
      evictions: this.evictions,
    };
  }

  async readBytes(rawStart: number, rawEnd: number): Promise<Uint8Array<ArrayBuffer>> {
    const start = Math.max(0, Math.min(this.size, Math.trunc(rawStart)));
    const end = Math.max(start, Math.min(this.size, Math.trunc(rawEnd)));
    const length = end - start;
    if (length === 0) return new Uint8Array(0);
    if (this.signal?.aborted) throw createAbortError();

    if (this.headBytes && end <= this.headBytes.byteLength) {
      this.cacheHits += 1;
      return this.headBytes.slice(start, end);
    }

    if (
      this.tailBytes
      && start >= this.tailStart
      && end <= this.tailStart + this.tailBytes.byteLength
    ) {
      this.cacheHits += 1;
      const relStart = start - this.tailStart;
      return this.tailBytes.slice(relStart, relStart + length);
    }

    // Very large single reads bypass the chunk LRU so one big image or explicit
    // whole-file read does not evict every active chapter chunk.
    if (length > this.chunkSize * MAX_DIRECT_READ_CHUNKS) {
      return this.fetchExactRange(start, end);
    }

    const firstChunk = Math.floor(start / this.chunkSize);
    const lastChunk = Math.floor((end - 1) / this.chunkSize);

    if (firstChunk === lastChunk) {
      const chunk = await this.getChunk(firstChunk);
      const chunkStart = firstChunk * this.chunkSize;
      return chunk.slice(start - chunkStart, end - chunkStart);
    }

    const indices: number[] = [];
    for (let index = firstChunk; index <= lastChunk; index += 1) {
      indices.push(index);
    }
    const chunks = await Promise.all(indices.map((index) => this.getChunk(index)));
    const output = new Uint8Array(length);
    let writeOffset = 0;
    for (let i = 0; i < indices.length; i += 1) {
      const chunkIndex = indices[i];
      const chunk = chunks[i];
      const chunkStart = chunkIndex * this.chunkSize;
      const copyStart = Math.max(start, chunkStart) - chunkStart;
      const copyEnd = Math.min(end, chunkStart + chunk.byteLength) - chunkStart;
      output.set(chunk.subarray(copyStart, copyEnd), writeOffset);
      writeOffset += copyEnd - copyStart;
    }
    return output;
  }

  private async getChunk(chunkIndex: number): Promise<Uint8Array<ArrayBuffer>> {
    const chunkStart = chunkIndex * this.chunkSize;
    const chunkEnd = Math.min(this.size, chunkStart + this.chunkSize);

    if (
      this.tailBytes
      && chunkStart >= this.tailStart
      && chunkEnd <= this.tailStart + this.tailBytes.byteLength
    ) {
      this.cacheHits += 1;
      const relStart = chunkStart - this.tailStart;
      return this.tailBytes.subarray(relStart, relStart + (chunkEnd - chunkStart));
    }

    const cached = this.lru.get(chunkIndex);
    if (cached) {
      this.lru.delete(chunkIndex);
      this.lru.set(chunkIndex, cached);
      this.cacheHits += 1;
      return cached;
    }

    const pending = this.inFlight.get(chunkIndex);
    if (pending) return pending;

    const request = this.fetchExactRange(chunkStart, chunkEnd)
      .then((bytes) => {
        if (!this.signal?.aborted) {
          this.lru.delete(chunkIndex);
          this.lru.set(chunkIndex, bytes);
          while (this.lru.size > this.maxCachedChunks) {
            const oldestKey = this.lru.keys().next().value;
            if (oldestKey === undefined) break;
            this.lru.delete(oldestKey);
            this.evictions += 1;
          }
        }
        return bytes;
      })
      .finally(() => {
        this.inFlight.delete(chunkIndex);
      });

    this.inFlight.set(chunkIndex, request);
    return request;
  }

  private async fetchExactRange(start: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
    if (this.signal?.aborted) throw createAbortError();
    const expectedLength = end - start;
    this.networkRequests += 1;

    const response = await withTimeoutPromise(
      this.fetchImpl(this.url, {
        headers: { Range: `bytes=${start}-${end - 1}` },
        signal: this.signal,
      }),
      this.requestTimeoutMs,
      "READER_FILE_TIMEOUT",
    );

    if (response.status === 206) {
      const buffer = await withTimeoutPromise(
        response.arrayBuffer(),
        this.requestTimeoutMs,
        "READER_FILE_READ_TIMEOUT",
      );
      this.bytesFetched += buffer.byteLength;
      if (buffer.byteLength < expectedLength) {
        throw new Error("READER_RANGE_SHORT_READ");
      }
      if (buffer.byteLength > expectedLength) {
        return new Uint8Array(buffer.slice(0, expectedLength));
      }
      return new Uint8Array(buffer);
    }

    if (response.status === 200) {
      const buffer = await withTimeoutPromise(
        response.arrayBuffer(),
        this.requestTimeoutMs,
        "READER_FILE_READ_TIMEOUT",
      );
      this.bytesFetched += buffer.byteLength;
      if (buffer.byteLength < end) {
        throw new Error("READER_RANGE_SHORT_READ");
      }
      return new Uint8Array(buffer.slice(start, end));
    }

    throw new Error(`READER_RANGE_${response.status}`);
  }
}

class RangeBlob implements Blob {
  readonly size: number;
  readonly type: string;
  protected readonly store: RangeBackedStore;
  protected readonly offset: number;

  constructor(store: RangeBackedStore, offset: number, size: number, type: string) {
    this.store = store;
    this.offset = offset;
    this.size = size;
    this.type = type;
  }

  slice(start?: number, end?: number, contentType?: string): Blob {
    const relStart = clampSliceIndex(start, this.size, 0);
    const relEnd = clampSliceIndex(end, this.size, this.size);
    const span = Math.max(0, relEnd - relStart);
    const nextType = contentType === undefined ? "" : String(contentType).toLowerCase();
    return new RangeBlob(this.store, this.offset + relStart, span, nextType);
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = await this.store.readBytes(this.offset, this.offset + this.size);
    return toExactArrayBuffer(bytes);
  }

  async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return this.store.readBytes(this.offset, this.offset + this.size);
  }

  async text(): Promise<string> {
    const bytes = await this.bytes();
    return new TextDecoder().decode(bytes);
  }

  stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    let cursor = this.offset;
    const limit = this.offset + this.size;
    const step = this.store.chunkSize;
    const store = this.store;
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      async pull(controller) {
        if (cursor >= limit) {
          controller.close();
          return;
        }
        const nextEnd = Math.min(limit, cursor + step);
        const chunk = await store.readBytes(cursor, nextEnd);
        cursor = nextEnd;
        controller.enqueue(chunk);
        if (cursor >= limit) controller.close();
      },
    });
  }
}

/**
 * Blob/File-compatible lazy reader backed by HTTP `Range` requests with a
 * prefetched Central Directory tail window and bounded LRU chunk cache.
 */
export class RemoteRangeFile extends RangeBlob {
  readonly name: string;
  readonly lastModified = 0;

  constructor(options: RemoteRangeFileOptions) {
    const store = new RangeBackedStore(options);
    super(store, 0, options.size, options.type);
    this.name = options.name;
  }

  getCacheStats(): RemoteRangeCacheStats {
    return this.store.getStats();
  }

  clearCache(): void {
    this.store.clearCache();
  }
}

async function responseToFile(
  response: Response,
  fileName: string,
  mime: string,
  readTimeoutMs: number | undefined,
): Promise<File> {
  const blob = await withTimeoutPromise(
    response.blob(),
    readTimeoutMs,
    "READER_FILE_READ_TIMEOUT",
  );
  return new File([blob], fileName, { type: mime });
}

async function fetchFullBookFile(
  options: OpenRemoteBookFileOptions,
  fetchImpl: typeof fetch,
  fileName: string,
): Promise<OpenedRemoteBookFile> {
  const response = await withTimeoutPromise(
    fetchImpl(options.url, { signal: options.signal }),
    options.fetchTimeoutMs,
    "READER_FILE_TIMEOUT",
  );
  options.onFetchDone?.(response.status, "full");
  if (!response.ok) throw new Error(`READER_FILE_${response.status}`);
  const file = await responseToFile(response, fileName, options.mime, options.readTimeoutMs);
  return { file, mode: "blob", status: response.status };
}

/**
 * Opens a book URL as a Range-backed lazy file when the resource is a large
 * ZIP-based ebook (EPUB/CBZ/FBZ) and the endpoint honors HTTP `206 Partial
 * Content`. Small files, non-ZIP formats (PDF/MOBI/FB2), and endpoints without
 * Range support (such as the harness dev middleware) seamlessly fall back to
 * reading a regular `File` via `response.blob()`.
 */
export async function openRemoteBookFile(
  options: OpenRemoteBookFileOptions,
): Promise<OpenedRemoteBookFile> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const extension = options.extension.toLowerCase();
  const fileName = options.fileName ?? `book.${extension}`;
  const minRangeBytes = options.minRangeBytes ?? DEFAULT_RANGE_MIN_BYTES;
  const tailPrefetchBytes = Math.max(
    1024,
    Math.trunc(options.tailPrefetchBytes ?? DEFAULT_RANGE_TAIL_PREFETCH_BYTES),
  );

  if (!RANGE_ELIGIBLE_EXTENSIONS.has(extension)) {
    return fetchFullBookFile(options, fetchImpl, fileName);
  }

  const probeResponse = await withTimeoutPromise(
    fetchImpl(options.url, {
      headers: { Range: `bytes=0-${PROBE_BYTES - 1}` },
      signal: options.signal,
    }),
    options.fetchTimeoutMs,
    "READER_FILE_TIMEOUT",
  );
  options.onFetchDone?.(probeResponse.status, "probe");

  if (probeResponse.status === 200) {
    // Server ignored Range and already delivered the full payload; consume it
    // directly so harness / non-Range servers pay zero extra round trips.
    const file = await responseToFile(probeResponse, fileName, options.mime, options.readTimeoutMs);
    return { file, mode: "blob", status: probeResponse.status };
  }

  if (probeResponse.status === 206) {
    const contentRange = parseContentRange(probeResponse.headers.get("content-range"));
    const probeBuffer = await withTimeoutPromise(
      probeResponse.arrayBuffer(),
      options.readTimeoutMs,
      "READER_FILE_READ_TIMEOUT",
    );
    const probeBytes = new Uint8Array(probeBuffer);

    if (
      contentRange
      && contentRange.start === 0
      && contentRange.total >= minRangeBytes
      && hasZipLocalHeaderSignature(probeBytes)
    ) {
      const tailStart = Math.max(0, contentRange.total - tailPrefetchBytes);
      const tailExpected = contentRange.total - tailStart;
      const tailResponse = await withTimeoutPromise(
        fetchImpl(options.url, {
          headers: { Range: `bytes=${tailStart}-${contentRange.total - 1}` },
          signal: options.signal,
        }),
        options.fetchTimeoutMs,
        "READER_FILE_TIMEOUT",
      );

      if (tailResponse.status === 200) {
        const file = await responseToFile(tailResponse, fileName, options.mime, options.readTimeoutMs);
        return { file, mode: "blob", status: tailResponse.status };
      }

      if (tailResponse.status === 206) {
        const tailBuffer = await withTimeoutPromise(
          tailResponse.arrayBuffer(),
          options.readTimeoutMs,
          "READER_FILE_READ_TIMEOUT",
        );
        if (tailBuffer.byteLength === tailExpected) {
          const rangeFile = new RemoteRangeFile({
            url: options.url,
            size: contentRange.total,
            name: fileName,
            type: options.mime,
            fetchImpl,
            signal: options.signal,
            chunkSize: options.chunkSize,
            maxCachedChunks: options.maxCachedChunks,
            requestTimeoutMs: options.fetchTimeoutMs,
            headBytes: probeBytes,
            tailStart,
            tailBytes: new Uint8Array(tailBuffer),
          });
          return { file: rangeFile, mode: "range", status: 206 };
        }
      } else if (!tailResponse.ok && !FALLBACK_RANGE_ERROR_STATUSES.has(tailResponse.status)) {
        throw new Error(`READER_FILE_${tailResponse.status}`);
      }
    }

    return fetchFullBookFile(options, fetchImpl, fileName);
  }

  if (FALLBACK_RANGE_ERROR_STATUSES.has(probeResponse.status)) {
    probeResponse.body?.cancel?.().catch(() => {});
    return fetchFullBookFile(options, fetchImpl, fileName);
  }

  if (!probeResponse.ok) {
    throw new Error(`READER_FILE_${probeResponse.status}`);
  }

  const file = await responseToFile(probeResponse, fileName, options.mime, options.readTimeoutMs);
  return { file, mode: "blob", status: probeResponse.status };
}
