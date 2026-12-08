#!/usr/bin/env node
/**
 * 手机端动效「改前」实测拍摄脚本（配合 `npm run smoke` 前端 + 假后端运行）。
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:1440 node scripts/motion/capture-before.cjs
 *
 * 环境变量：
 *   BASE_URL      smoke harness 地址，默认 http://127.0.0.1:1440
 *   MOTION_OUT    输出目录，默认 <repo>/motion-out
 *   PERF_BROWSER  chromium（默认）| webkit
 *   PERF_CHROME   自定义 Chrome 可执行路径（playwright-core 或指定浏览器时使用）
 *   PW_DIR        可选，指向包含 node_modules/playwright 的目录
 *
 * 产出（写入 motion-out/）：
 *   - reader-static.png          阅读页首屏静态截图
 *   - book-open-01.png .. 08.png 书架→点封面开书逐帧
 *   - page-turn-01.png .. 08.png 翻页拖动逐帧
 *   - book-close-01.png .. 08.png 阅读页→返回书架关书逐帧
 *   - metrics.json               每段过渡的 ViewTransition 时长、rAF 帧间隔与翻页事件统计
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");

function loadPlaywright() {
  const candidates = [];
  if (process.env.PW_DIR) {
    candidates.push(path.join(process.env.PW_DIR, "node_modules", "playwright"));
    candidates.push(path.join(process.env.PW_DIR, "node_modules", "playwright-core"));
  }
  candidates.push("playwright", "playwright-core");
  for (const id of candidates) {
    try {
      return require(id);
    } catch {
      // try next
    }
  }
  throw new Error(
    "无法加载 playwright 或 playwright-core。请通过 NODE_PATH 或 PW_DIR 提供 Playwright。",
  );
}

const pw = loadPlaywright();

const ENGINE = process.env.PERF_BROWSER || "chromium";
if (!pw[ENGINE]) throw new Error(`未知 PERF_BROWSER: ${ENGINE}`);

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:1440").replace(/\/+$/, "");
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const OUT_DIR = path.resolve(process.env.MOTION_OUT || path.join(REPO_ROOT, "motion-out"));

const DEVICE = {
  viewport: { width: 393, height: 812 },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 3,
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 " +
    "(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
};

const READING_BOOK = "book-epub-reading";
const TARGET_FRAMES = 8;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function detectChromePath() {
  if (process.env.PERF_CHROME) return process.env.PERF_CHROME;
  const known = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
  ];
  // 优先使用 Playwright 自带浏览器；仅当加载的是 playwright-core 时回退到系统 Chrome。
  try {
    require.resolve("playwright");
    return undefined;
  } catch {
    return known.find((p) => fs.existsSync(p));
  }
}

/**
 * 注入到页面顶层的轻量探针：
 * 1. 包装 document.startViewTransition，记录每段过渡的 updateCallback / ready / finished 时长
 *    及过渡期间 view-transition-name: book 元素的存活情况；
 * 2. 提供按段启停的 rAF 帧间隔采样器；
 * 3. 统计翻页期间 foliate-paginator 的 scroll / relocate / next() 触发次数。
 */
function motionProbeInitScript() {
  if (window.top !== window) return;

  const probe = {
    viewTransitions: [],
    rafSegments: {},
    _rafRunning: false,
    _rafName: null,
    _rafStart: 0,
    _rafLast: 0,
    _rafDts: [],
    _rafHandle: 0,

    beginSegment(name) {
      this.endSegment();
      this._rafRunning = true;
      this._rafName = name;
      this._rafStart = performance.now();
      this._rafLast = this._rafStart;
      this._rafDts = [];
      const tick = (now) => {
        if (!this._rafRunning) return;
        const dt = now - this._rafLast;
        if (dt > 0) this._rafDts.push(dt);
        this._rafLast = now;
        this._rafHandle = requestAnimationFrame(tick);
      };
      this._rafHandle = requestAnimationFrame(tick);
    },

    endSegment() {
      if (!this._rafRunning) return null;
      this._rafRunning = false;
      cancelAnimationFrame(this._rafHandle);
      const durationMs = Math.round(performance.now() - this._rafStart);
      const dts = this._rafDts.slice();
      const sorted = dts.slice().sort((a, b) => a - b);
      const pick = (q) =>
        sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))].toFixed(1)) : 0;
      const sum = dts.reduce((a, b) => a + b, 0);
      const summary = {
        name: this._rafName,
        durationMs,
        frameCount: dts.length,
        avgFps: sum > 0 ? Number(((dts.length * 1000) / sum).toFixed(1)) : 0,
        p50DtMs: pick(0.5),
        p95DtMs: pick(0.95),
        maxDtMs: sorted.length ? Number(sorted[sorted.length - 1].toFixed(1)) : 0,
        droppedOver20ms: dts.filter((d) => d > 20).length,
        jankOver50ms: dts.filter((d) => d > 50).length,
        dts: dts.slice(0, 120).map((d) => Number(d.toFixed(1))),
      };
      if (this._rafName) this.rafSegments[this._rafName] = summary;
      this._rafName = null;
      return summary;
    },
  };

  function hasNamedBookElement() {
    const candidates = document.querySelectorAll("[data-book-cover], [data-reader-shell], [style*='view-transition-name']");
    for (const el of candidates) {
      const vtn = getComputedStyle(el).viewTransitionName;
      if (vtn === "book") {
        return {
          found: true,
          tag: el.tagName.toLowerCase(),
          isReaderShell: el.hasAttribute("data-reader-shell"),
          isCover: el.hasAttribute("data-book-cover"),
          textSample: (el.textContent || "").trim().slice(0, 24),
        };
      }
    }
    return { found: false };
  }

  const origStartVT = document.startViewTransition?.bind(document);
  if (typeof origStartVT === "function") {
    let seq = 0;
    document.startViewTransition = function wrappedStartViewTransition(updateCb) {
      const id = ++seq;
      const startedAt = performance.now();
      const root = document.documentElement;
      const record = {
        id,
        kindAtStart: root.dataset.routeMotion || root.dataset.readerPageAnimation || "unknown",
        kindAtUpdateEnd: null,
        pageDirection: root.dataset.readerPageDirection || null,
        startedAt: Number(startedAt.toFixed(1)),
        updateMs: null,
        readyMs: null,
        finishedMs: null,
        status: "running",
        error: null,
        bookTargetAtStart: hasNamedBookElement(),
        bookTargetAtUpdateEnd: null,
        bookTargetLostAtMs: null,
      };
      probe.viewTransitions.push(record);

      let lossTimer = 0;
      const wrappedUpdate = async () => {
        const u0 = performance.now();
        try {
          if (typeof updateCb === "function") await updateCb();
        } finally {
          record.updateMs = Number((performance.now() - u0).toFixed(1));
          record.kindAtUpdateEnd = root.dataset.routeMotion || root.dataset.readerPageAnimation || "unknown";
          record.bookTargetAtUpdateEnd = hasNamedBookElement();
        }
      };

      const vt = origStartVT(wrappedUpdate);

      // 过渡进行中每 20ms 检查一次 `view-transition-name: book` 目标元素是否被卸载替换
      if (record.kindAtStart === "book-open" || record.kindAtStart === "book-close") {
        lossTimer = window.setInterval(() => {
          if (record.status !== "running") {
            window.clearInterval(lossTimer);
            return;
          }
          if (record.bookTargetLostAtMs === null && record.updateMs !== null) {
            const state = hasNamedBookElement();
            if (!state.found) {
              record.bookTargetLostAtMs = Number((performance.now() - startedAt).toFixed(1));
            }
          }
        }, 20);
      }

      vt.ready.then(
        () => {
          record.readyMs = Number((performance.now() - startedAt).toFixed(1));
        },
        (err) => {
          if (!record.error) record.error = `ready: ${err?.message || String(err)}`;
        },
      );
      vt.finished.then(
        () => {
          window.clearInterval(lossTimer);
          record.finishedMs = Number((performance.now() - startedAt).toFixed(1));
          record.status = "finished";
        },
        (err) => {
          window.clearInterval(lossTimer);
          record.finishedMs = Number((performance.now() - startedAt).toFixed(1));
          record.status = "rejected";
          record.error = err?.message || String(err);
        },
      );

      return vt;
    };
  }

  window.__MOTION_PROBE__ = probe;
}

/**
 * 基于 CDP Page.startScreencast 的高帧率采样器（无阻塞）；
 * 若运行在无 CDP 的引擎（如 WebKit），自动降级为定时间隔截屏。
 */
class FrameCapturer {
  constructor(page, cdp) {
    this.page = page;
    this.cdp = cdp;
    this.frames = [];
    this.active = false;
    this.t0 = 0;
    this._onFrame = null;
    this._fallbackTimer = null;
  }

  async snapSingle(scale = 1) {
    if (this.cdp) {
      const res = await this.cdp.send("Page.captureScreenshot", {
        format: "png",
        clip: { x: 0, y: 0, width: DEVICE.viewport.width, height: DEVICE.viewport.height, scale },
        fromSurface: true,
      });
      return Buffer.from(res.data, "base64");
    }
    return await this.page.screenshot({ type: "png" });
  }

  async start() {
    this.frames = [];
    // 用 0.76x（约 300×620）保持逐帧胶片条在手机上 2.7× 清晰且单文件体积可控
    const stripScale = 300 / DEVICE.viewport.width;
    const preBuf = await this.snapSingle(stripScale);
    this.t0 = Date.now();
    this.frames.push({ tMs: 0, data: preBuf, source: "pre" });
    this.active = true;

    if (this.cdp) {
      this._onFrame = (evt) => {
        const now = Date.now();
        this.cdp.send("Page.screencastFrameAck", { sessionId: evt.sessionId }).catch(() => {});
        if (!this.active) return;
        this.frames.push({
          tMs: Math.max(1, now - this.t0),
          data: Buffer.from(evt.data, "base64"),
          source: "screencast",
        });
      };
      this.cdp.on("Page.screencastFrame", this._onFrame);
      await this.cdp.send("Page.startScreencast", {
        format: "png",
        everyNthFrame: 1,
        maxWidth: 300,
        maxHeight: 620,
      });
    } else {
      const loop = async () => {
        while (this.active && this.frames.length < 18) {
          try {
            const buf = await this.page.screenshot({ type: "png" });
            if (!this.active) break;
            this.frames.push({ tMs: Math.max(1, Date.now() - this.t0), data: buf, source: "poll" });
          } catch {
            break;
          }
          await sleep(45);
        }
      };
      this._fallbackTimer = loop();
    }
  }

  async stopAndSample(prefix, targetCount = TARGET_FRAMES) {
    this.active = false;
    if (this.cdp) {
      try {
        await this.cdp.send("Page.stopScreencast");
      } catch {
        // ignore
      }
      if (this._onFrame) {
        this.cdp.off("Page.screencastFrame", this._onFrame);
        this._onFrame = null;
      }
    } else if (this._fallbackTimer) {
      await this._fallbackTimer.catch(() => {});
      this._fallbackTimer = null;
    }

    // 补拍一张落定态终帧，确保首尾完整
    const endT = Math.max(1, Date.now() - this.t0);
    const stripScale = 300 / DEVICE.viewport.width;
    const postBuf = await this.snapSingle(stripScale);
    this.frames.push({ tMs: endT, data: postBuf, source: "post" });

    // 去重完全相同的相邻 PNG 缓冲区（保留第一帧与最后一帧）
    const deduped = [];
    for (let i = 0; i < this.frames.length; i++) {
      const cur = this.frames[i];
      const prev = deduped[deduped.length - 1];
      const isEdge = i === 0 || i === this.frames.length - 1;
      if (isEdge || !prev || !cur.data.equals(prev.data)) {
        deduped.push(cur);
      }
    }

    // 均匀抽样到 6–10 帧（若可用帧不足则保留全部有效帧）
    const pool = deduped.length >= 6 ? deduped : this.frames;
    const picked = sampleEvenly(pool, Math.min(targetCount, pool.length));
    const saved = [];
    for (let i = 0; i < picked.length; i++) {
      const file = `${prefix}-${String(i + 1).padStart(2, "0")}.png`;
      fs.writeFileSync(path.join(OUT_DIR, file), picked[i].data);
      saved.push({
        index: i + 1,
        file,
        tMs: picked[i].tMs,
        source: picked[i].source,
      });
    }
    return {
      rawFrameCount: this.frames.length,
      uniqueFrameCount: deduped.length,
      frames: saved,
    };
  }
}

function sampleEvenly(items, count) {
  if (items.length <= count) return items;
  if (count <= 1) return [items[0]];
  const out = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.round((i * (items.length - 1)) / (count - 1));
    out.push(items[idx]);
  }
  return out;
}

async function waitForReaderReady(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await page.evaluate(() => {
      const calls = window.__HARNESS__?.calls || [];
      const loggedReady = calls.some(
        (c) => c.command === "log_webview_warning" && /(^|\n)reader\.open\.ready/.test(String(c.args?.message || "")),
      );
      const shell = document.querySelector("[data-reader-shell]");
      const view = document.querySelector("foliate-view");
      const hasDoc = Boolean(view?.renderer?.getContents?.()?.[0]?.doc?.body);
      return Boolean(shell && (loggedReady || hasDoc));
    });
    if (ok) return true;
    await sleep(40);
  }
  return false;
}

/**
 * 兼容性 EPUB 夹具（minimal-deflated.epub）只有一段短文（仅 1 页），无法触发真实翻页拖动。
 * 拍摄「翻页拖动」前若检测到正文不足 3 页，则在章节 iframe 内追加公版《柳林风声》段落并重新分栏。
 * 阅读页首屏静态截图（reader-static.png）已在此之前拍完，保持原始夹具真实面貌。
 */
async function ensureMultiPageForDrag(page) {
  return await page.evaluate(async () => {
    const view = document.querySelector("foliate-view");
    const renderer = view?.renderer;
    if (!renderer) return { ok: false, reason: "no-foliate-renderer" };
    const beforePages = Math.max(0, Number(renderer.pages || 0) - 2);
    const flow = renderer.getAttribute("flow") || "paginated";
    if (beforePages >= 3) {
      return { ok: true, augmented: false, flow, beforePages, afterPages: beforePages };
    }
    const content = renderer.getContents?.()?.[0];
    const doc = content?.doc;
    if (!doc?.body) return { ok: false, reason: "no-chapter-doc" };

    const paragraphs = [
      "The Mole had been working very hard all the morning, spring-cleaning his little home. First with brooms, then with dusters; then on ladders and steps and chairs, with a brush and a pail of whitewash; till he had dust in his throat and eyes, and splashes of whitewash all over his black fur, and an aching back and weary arms.",
      "Spring was moving in the air above and in the earth below and around him, penetrating even his dark and lowly little house with its spirit of divine discontent and longing. It was small wonder, then, that he suddenly flung down his brush on the floor, said 'Bother!' and 'O blow!' and also 'Hang spring-cleaning!' and bolted out of the house without even waiting to put on his coat.",
      "He scraped and scratched and scrabbled and scrooged, and then he scrooged again and scrabbled and scratched and scraped, working busily with his little paws and muttering to himself, 'Up we go! Up we go!' till at last, pop! his snout came out into the sunlight, and he found himself rolling in the warm grass of a great meadow.",
      "He thought his happiness was complete when, as he meandered aimlessly along, suddenly he stood by the edge of a full-fed river. Never in his life had he seen a river before—this sleek, sinuous, full-bodied animal, chasing and chuckling, gripping things with a gurgle and leaving them with a laugh, to fling itself on fresh playmates that shook themselves free, and were caught and held again.",
      "All was a-shake and a-shiver—glints and gleams and sparkles, rustle and swirl, chatter and bubble. The Mole was bewitched, entranced, fascinated. By the side of the river he trotted as one trots, when very small, by the side of a man who holds one spell-bound by exciting stories; and when tired at last, he sat on the bank, while the river still chattered on to him.",
      "As he sat on the grass and looked across the river, a dark hole in the bank opposite, just above the water's edge, caught his eye, and dreamily he fell to considering what a nice snug dwelling-place it would make for an animal with few wants and fond of a bijou riverside residence, above flood level and remote from noise and dust.",
      "As he gazed, something bright and small seemed to twinkle down in the heart of it, vanished, then twinkled once more like a tiny star. But it could hardly be a star in such an unlikely situation; and it was too glittering and small for a glow-worm. Then, as he looked, it winked at him, and so declared itself to be an eye; and a small face began gradually to grow up round it, like a frame round a picture.",
      "A brown little face, with whiskers. A grave round face, with the same twinkle in its eye that had first attracted his notice. Small neat ears and thick silky hair. It was the Water Rat! Then the two animals stood and regarded each other cautiously.",
      "'Hullo, Mole!' said the Water Rat. 'Hullo, Rat!' said the Mole. 'Would you like to come over?' enquired the Rat presently. 'Oh, it's all very well to talk,' said the Mole, rather pettishly, he being new to a river and riverside life and its ways.",
      "The Rat said nothing, but stooped and unfastened a rope and hauled on it; then lightly stepped into a little boat which the Mole had not observed. It was painted blue outside and white within, and was just the size for two animals; and the Mole's whole heart went out to it at once, even though he did not yet fully understand its uses.",
      "'Believe me, my young friend, there is nothing—absolutely nothing—half so much worth doing as simply messing about in boats. Simply messing,' he went on dreamily: 'messing—about—in—boats; messing—'",
      "The Mole sat silent for a moment, watching the sunlight shift across the water and listening to the quiet lap of ripples against the painted hull, feeling the unhurried rhythm of an afternoon that had nowhere else to be.",
    ];

    const frag = doc.createDocumentFragment();
    for (const text of paragraphs) {
      const p = doc.createElement("p");
      p.textContent = text;
      frag.appendChild(p);
    }
    // 关键：paginator.js 的 `#contentRange` 在章节加载时用 `selectNodeContents(doc.body)`
    // 固定了 endOffset；直接 `body.appendChild` 会落在该 Range 之外导致 expand() 仍算 1 页。
    // 插入到现有子元素（如 <img> 或 body.lastChild）之前，DOM Range 规范会自动扩张 endOffset。
    const anchorEl = doc.body.querySelector("img") || doc.body.lastElementChild || doc.body.lastChild;
    if (anchorEl && anchorEl.parentNode === doc.body) {
      doc.body.insertBefore(frag, anchorEl);
    } else if (doc.body.firstChild) {
      doc.body.insertBefore(frag, doc.body.firstChild);
    } else {
      doc.body.appendChild(frag);
    }
    renderer.render?.();
    await new Promise((r) => setTimeout(r, 300));
    await renderer.scrollToAnchor?.(0);
    await new Promise((r) => setTimeout(r, 300));
    const afterPages = Math.max(0, Number(renderer.pages || 0) - 2);
    return {
      ok: afterPages >= 2,
      augmented: true,
      flow,
      beforePages,
      afterPages,
      currentPage: renderer.page,
      viewSize: Math.round(renderer.viewSize || 0),
      pageSize: Math.round(renderer.size || 0),
    };
  });
}

async function dispatchTouchDrag(page, cdp, { startX, startY, endX, endY, steps = 14, durationMs = 220 }) {
  const stepDelay = Math.max(8, Math.round(durationMs / steps));
  if (cdp) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: Math.round(startX), y: Math.round(startY), id: 1 }],
    });
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = Math.round(startX + (endX - startX) * t);
      const y = Math.round(startY + (endY - startY) * t);
      await sleep(stepDelay);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y, id: 1 }],
      });
    }
    await sleep(10);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    return "cdp-touch";
  }

  // Fallback for non-CDP browsers (e.g. WebKit)
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await sleep(stepDelay);
    await page.mouse.move(startX + (endX - startX) * t, startY + (endY - startY) * t);
  }
  await page.mouse.up();
  return "mouse-fallback";
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const executablePath = ENGINE === "chromium" ? detectChromePath() : undefined;
  console.log(`[motion] 启动 ${ENGINE}，连接 ${BASE_URL}`);
  const browser = await pw[ENGINE].launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  const context = await browser.newContext({
    ...DEVICE,
    reducedMotion: "no-preference",
  });
  const page = await context.newPage();
  page.on("pageerror", (err) => console.error("[pageerror]", err.message));
  await page.addInitScript(motionProbeInitScript);

  let cdp = null;
  if (ENGINE === "chromium" && typeof context.newCDPSession === "function") {
    cdp = await context.newCDPSession(page);
  }
  const capturer = new FrameCapturer(page, cdp);

  // 1. 打开书架首页（iOS + 中文）
  const shelfUrl = `${BASE_URL}/?platform=ios&lang=zh`;
  await page.goto(shelfUrl, { waitUntil: "load", timeout: 30000 });
  await page.waitForSelector(`[data-book-cover="${READING_BOOK}"]`, { timeout: 20000 });
  // 等首屏书架交错动画与预加载静默完成
  await sleep(800);

  // 2. 拍摄序列 1：书架 → 点封面开书
  console.log("[motion] 1/4 拍摄开书过渡 (book-open)...");
  const cover = page.locator(`[data-book-cover="${READING_BOOK}"]`).first();
  await cover.waitFor({ state: "visible", timeout: 10000 });
  const coverBox = await cover.boundingBox();
  const vtBeforeOpen = await page.evaluate(() => window.__MOTION_PROBE__.viewTransitions.length);
  await page.evaluate(() => window.__MOTION_PROBE__.beginSegment("book-open"));
  await capturer.start();

  if (coverBox) {
    await page.touchscreen.tap(coverBox.x + coverBox.width / 2, coverBox.y + coverBox.height / 2);
  } else {
    await cover.tap();
  }

  // 等待开书过渡和书籍加载（至少观察 900ms 以完整覆盖 460ms 设定时长）
  const openT0 = Date.now();
  const readerReady = await waitForReaderReady(page, 12000);
  const openElapsed = Date.now() - openT0;
  if (openElapsed < 900) await sleep(900 - openElapsed);

  const openCapture = await capturer.stopAndSample("book-open", TARGET_FRAMES);
  const openRaf = await page.evaluate(() => window.__MOTION_PROBE__.endSegment());
  const openVts = await page.evaluate(
    (from) => window.__MOTION_PROBE__.viewTransitions.slice(from),
    vtBeforeOpen,
  );
  console.log(
    `[motion]   book-open 完成: ready=${readerReady}, 帧=${openCapture.frames.length}, VT=${JSON.stringify(openVts.map((v) => ({ kind: v.kindAtStart, finishedMs: v.finishedMs, updateMs: v.updateMs, lostAt: v.bookTargetLostAtMs })))}`,
  );

  // 3. 阅读页首屏静态截图（全分辨率清晰图）
  await sleep(450);
  console.log("[motion] 2/4 拍摄阅读页首屏静态图 (reader-static.png)...");
  const readerStaticPath = path.join(OUT_DIR, "reader-static.png");
  const staticBuf = await capturer.snapSingle(2);
  fs.writeFileSync(readerStaticPath, staticBuf);

  // 4. 拍摄序列 2：翻页拖动 (page-turn)
  console.log("[motion] 3/4 拍摄翻页拖动 (page-turn)...");
  const prepDrag = await ensureMultiPageForDrag(page);
  console.log("[motion]   分页准备:", JSON.stringify(prepDrag));

  // 安装翻页遥测（记录拖动中 scroll 事件次数、relocate 次数、以及是否发生 swipe 与 paginator 双重触发）
  await page.evaluate(() => {
    const view = document.querySelector("foliate-view");
    const renderer = view?.renderer;
    const stats = {
      scrollEvents: 0,
      scrollTimestamps: [],
      relocateEvents: [],
      nextCalls: 0,
      prevCalls: 0,
      pageBefore: renderer?.page ?? null,
      pagesTotal: renderer ? Math.max(0, Number(renderer.pages || 0) - 2) : null,
      flow: renderer?.getAttribute?.("flow") || null,
      animated: renderer?.hasAttribute?.("animated") ?? null,
    };
    window.__DRAG_STATS__ = stats;
    const t0 = performance.now();
    const onScroll = () => {
      stats.scrollEvents += 1;
      if (stats.scrollTimestamps.length < 200) {
        stats.scrollTimestamps.push(Number((performance.now() - t0).toFixed(1)));
      }
    };
    const onRelocate = (e) => {
      stats.relocateEvents.push({
        tMs: Number((performance.now() - t0).toFixed(1)),
        reason: e.detail?.reason || null,
        page: renderer?.page ?? null,
        fraction: e.detail?.fraction ?? null,
      });
    };
    renderer?.addEventListener("scroll", onScroll);
    view?.addEventListener("relocate", onRelocate);
    if (view && typeof view.next === "function" && !view.__motionWrapped) {
      view.__motionWrapped = true;
      const origNext = view.next.bind(view);
      const origPrev = view.prev.bind(view);
      view.next = (...args) => {
        if (window.__DRAG_STATS__) window.__DRAG_STATS__.nextCalls += 1;
        return origNext(...args);
      };
      view.prev = (...args) => {
        if (window.__DRAG_STATS__) window.__DRAG_STATS__.prevCalls += 1;
        return origPrev(...args);
      };
    }
    window.__DRAG_CLEANUP__ = () => {
      renderer?.removeEventListener("scroll", onScroll);
      view?.removeEventListener("relocate", onRelocate);
    };
  });

  const vtBeforeTurn = await page.evaluate(() => window.__MOTION_PROBE__.viewTransitions.length);
  await page.evaluate(() => window.__MOTION_PROBE__.beginSegment("page-turn"));
  await capturer.start();

  const dragMethod = await dispatchTouchDrag(page, cdp, {
    startX: 330,
    startY: 420,
    endX: 85,
    endY: 416,
    steps: 14,
    durationMs: 220,
  });
  await sleep(650);

  const turnCapture = await capturer.stopAndSample("page-turn", TARGET_FRAMES);
  const turnRaf = await page.evaluate(() => window.__MOTION_PROBE__.endSegment());
  const turnStats = await page.evaluate(() => {
    const view = document.querySelector("foliate-view");
    const renderer = view?.renderer;
    const s = window.__DRAG_STATS__ || {};
    s.pageAfter = renderer?.page ?? null;
    window.__DRAG_CLEANUP__?.();
    return s;
  });
  const turnVts = await page.evaluate(
    (from) => window.__MOTION_PROBE__.viewTransitions.slice(from),
    vtBeforeTurn,
  );
  console.log(
    `[motion]   page-turn 完成: method=${dragMethod}, scrollEvents=${turnStats.scrollEvents}, nextCalls=${turnStats.nextCalls}, relocates=${turnStats.relocateEvents?.length}, page=${turnStats.pageBefore}->${turnStats.pageAfter}`,
  );

  // 5. 拍摄序列 3：阅读页 → 返回书架关书 (book-close)
  await sleep(300);
  console.log("[motion] 4/4 拍摄关书过渡 (book-close)...");
  const backBtn = page.locator('button[aria-label="返回书架"], header button').first();
  await backBtn.waitFor({ state: "visible", timeout: 10000 });
  const backBox = await backBtn.boundingBox();
  const vtBeforeClose = await page.evaluate(() => window.__MOTION_PROBE__.viewTransitions.length);
  await page.evaluate(() => window.__MOTION_PROBE__.beginSegment("book-close"));
  await capturer.start();

  if (backBox) {
    await page.touchscreen.tap(backBox.x + backBox.width / 2, backBox.y + backBox.height / 2);
  } else {
    await backBtn.tap();
  }

  const closeT0 = Date.now();
  await page.waitForSelector(`[data-book-cover="${READING_BOOK}"]`, { timeout: 10000 }).catch(() => {});
  const closeElapsed = Date.now() - closeT0;
  if (closeElapsed < 900) await sleep(900 - closeElapsed);

  const closeCapture = await capturer.stopAndSample("book-close", TARGET_FRAMES);
  const closeRaf = await page.evaluate(() => window.__MOTION_PROBE__.endSegment());
  const closeVts = await page.evaluate(
    (from) => window.__MOTION_PROBE__.viewTransitions.slice(from),
    vtBeforeClose,
  );
  console.log(
    `[motion]   book-close 完成: 帧=${closeCapture.frames.length}, VT=${JSON.stringify(closeVts.map((v) => ({ kindStart: v.kindAtStart, kindEnd: v.kindAtUpdateEnd, updateMs: v.updateMs, finishedMs: v.finishedMs })))}`,
  );

  const metrics = {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    env: {
      baseUrl: BASE_URL,
      engine: ENGINE,
      cdpEnabled: Boolean(cdp),
      viewport: DEVICE.viewport,
      deviceScaleFactor: DEVICE.deviceScaleFactor,
      isMobile: DEVICE.isMobile,
      hasTouch: DEVICE.hasTouch,
    },
    readerStatic: {
      file: "reader-static.png",
      width: DEVICE.viewport.width * 2,
      height: DEVICE.viewport.height * 2,
    },
    sequences: {
      bookOpen: {
        title: "开书过渡（书架封面 → 阅读页）",
        configuredDurationMs: 460,
        readerReady,
        viewTransitions: openVts,
        raf: openRaf,
        capture: openCapture,
      },
      bookClose: {
        title: "关书过渡（阅读页 → 返回书架）",
        configuredDurationMs: 380,
        viewTransitions: closeVts,
        raf: closeRaf,
        capture: closeCapture,
      },
      pageTurn: {
        title: "分页翻页拖动（手势拖动 → 松手落页）",
        configuredSnapMs: 260,
        dragMethod,
        fixturePrep: prepDrag,
        dragStats: turnStats,
        viewTransitions: turnVts,
        raf: turnRaf,
        capture: turnCapture,
      },
    },
  };

  const metricsPath = path.join(OUT_DIR, "metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(metrics, null, 2) + "\n", "utf8");
  console.log(`[motion] 全部素材与指标已写入 ${OUT_DIR}`);

  await browser.close();
}

main().catch((err) => {
  console.error("[motion] 拍摄失败:", err);
  process.exit(1);
});
