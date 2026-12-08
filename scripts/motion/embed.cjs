#!/usr/bin/env node
/**
 * 将 motion-out/ 下的 PNG 与 metrics.json 转成 data: URL 并写入 proposal.html 的占位块。
 * 幂等脚本：可多次运行，每次用最新拍摄素材覆盖占位区。
 *
 * 用法：
 *   node scripts/motion/embed.cjs
 *
 * 可选环境变量：
 *   MOTION_OUT     素材目录，默认 <repo>/motion-out
 *   PROPOSAL_HTML  方案页路径，默认 <repo>/proposal.html
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const OUT_DIR = path.resolve(process.env.MOTION_OUT || path.join(REPO_ROOT, "motion-out"));
const PROPOSAL_PATH = path.resolve(process.env.PROPOSAL_HTML || path.join(REPO_ROOT, "proposal.html"));

const START_MARKER = "/* __MOTION_EMBED_START__ */";
const END_MARKER = "/* __MOTION_EMBED_END__ */";

function readPngAsDataUrl(fileName) {
  const fullPath = path.join(OUT_DIR, fileName);
  if (!fs.existsSync(fullPath)) {
    console.warn(`[embed] 警告：找不到图片 ${fullPath}`);
    return null;
  }
  const buf = fs.readFileSync(fullPath);
  return {
    dataUrl: `data:image/png;base64,${buf.toString("base64")}`,
    bytes: buf.length,
  };
}

function main() {
  const metricsPath = path.join(OUT_DIR, "metrics.json");
  if (!fs.existsSync(metricsPath)) {
    throw new Error(`找不到 ${metricsPath}，请先运行 node scripts/motion/capture-before.cjs`);
  }
  if (!fs.existsSync(PROPOSAL_PATH)) {
    throw new Error(`找不到 ${PROPOSAL_PATH}`);
  }

  const metrics = JSON.parse(fs.readFileSync(metricsPath, "utf8"));
  const html = fs.readFileSync(PROPOSAL_PATH, "utf8");

  const startIdx = html.indexOf(START_MARKER);
  const endIdx = html.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error(`proposal.html 中未找到合法的嵌入占位标记 (${START_MARKER} ... ${END_MARKER})`);
  }

  let totalImages = 0;
  let totalPngBytes = 0;

  const embedFrameList = (frames = []) =>
    frames.map((frame) => {
      const encoded = readPngAsDataUrl(frame.file);
      if (encoded) {
        totalImages += 1;
        totalPngBytes += encoded.bytes;
      }
      return {
        index: frame.index,
        file: frame.file,
        tMs: frame.tMs,
        source: frame.source,
        dataUrl: encoded ? encoded.dataUrl : null,
      };
    });

  const staticEncoded = metrics.readerStatic?.file
    ? readPngAsDataUrl(metrics.readerStatic.file)
    : null;
  if (staticEncoded) {
    totalImages += 1;
    totalPngBytes += staticEncoded.bytes;
  }

  const payload = {
    embedded: true,
    embeddedAt: new Date().toISOString(),
    capturedAt: metrics.capturedAt,
    env: metrics.env,
    readerStatic: staticEncoded
      ? {
          file: metrics.readerStatic.file,
          width: metrics.readerStatic.width,
          height: metrics.readerStatic.height,
          dataUrl: staticEncoded.dataUrl,
        }
      : null,
    sequences: {
      bookOpen: {
        title: metrics.sequences?.bookOpen?.title || "开书过渡",
        configuredDurationMs: metrics.sequences?.bookOpen?.configuredDurationMs ?? 460,
        readerReady: metrics.sequences?.bookOpen?.readerReady ?? null,
        viewTransitions: metrics.sequences?.bookOpen?.viewTransitions || [],
        raf: metrics.sequences?.bookOpen?.raf || null,
        rawFrameCount: metrics.sequences?.bookOpen?.capture?.rawFrameCount ?? 0,
        uniqueFrameCount: metrics.sequences?.bookOpen?.capture?.uniqueFrameCount ?? 0,
        frames: embedFrameList(metrics.sequences?.bookOpen?.capture?.frames),
      },
      bookClose: {
        title: metrics.sequences?.bookClose?.title || "关书过渡",
        configuredDurationMs: metrics.sequences?.bookClose?.configuredDurationMs ?? 380,
        viewTransitions: metrics.sequences?.bookClose?.viewTransitions || [],
        raf: metrics.sequences?.bookClose?.raf || null,
        rawFrameCount: metrics.sequences?.bookClose?.capture?.rawFrameCount ?? 0,
        uniqueFrameCount: metrics.sequences?.bookClose?.capture?.uniqueFrameCount ?? 0,
        frames: embedFrameList(metrics.sequences?.bookClose?.capture?.frames),
      },
      pageTurn: {
        title: metrics.sequences?.pageTurn?.title || "分页翻页拖动",
        configuredSnapMs: metrics.sequences?.pageTurn?.configuredSnapMs ?? 260,
        dragMethod: metrics.sequences?.pageTurn?.dragMethod || null,
        fixturePrep: metrics.sequences?.pageTurn?.fixturePrep || null,
        dragStats: metrics.sequences?.pageTurn?.dragStats || null,
        viewTransitions: metrics.sequences?.pageTurn?.viewTransitions || [],
        raf: metrics.sequences?.pageTurn?.raf || null,
        rawFrameCount: metrics.sequences?.pageTurn?.capture?.rawFrameCount ?? 0,
        uniqueFrameCount: metrics.sequences?.pageTurn?.capture?.uniqueFrameCount ?? 0,
        frames: embedFrameList(metrics.sequences?.pageTurn?.capture?.frames),
      },
    },
  };

  // 转义 </script> 防止破坏 HTML
  const serialized = JSON.stringify(payload).replace(/<\/script/gi, "<\\/script");
  const replacement = `${START_MARKER}\nwindow.__CAPTURED_BEFORE__ = ${serialized};\n${END_MARKER}`;
  const updated = html.slice(0, startIdx) + replacement + html.slice(endIdx + END_MARKER.length);

  fs.writeFileSync(PROPOSAL_PATH, updated, "utf8");
  const outKb = (Buffer.byteLength(updated, "utf8") / 1024).toFixed(1);
  const pngKb = (totalPngBytes / 1024).toFixed(1);
  console.log(
    `[embed] 成功嵌入 ${totalImages} 张 PNG（原始 ${pngKb} KB）到 ${PROPOSAL_PATH}（总计 ${outKb} KB）`,
  );
}

main();
