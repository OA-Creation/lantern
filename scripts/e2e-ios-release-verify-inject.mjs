#!/usr/bin/env node
// Local/CI debug-only injector for `scripts/e2e-ios-release-verify-driver.js`.
// Never included in release builds.
//
//   node scripts/e2e-ios-release-verify-inject.mjs [dist-dir]
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(process.argv[2] ?? "dist");
const here = dirname(fileURLToPath(import.meta.url));
writeFileSync(
  join(dist, "e2e-ios-release-auto.js"),
  "window.__LANTERN_IOS_RELEASE_VERIFY_AUTO = true;\n",
);
copyFileSync(
  join(here, "e2e-ios-release-verify-driver.js"),
  join(dist, "e2e-ios-release-verify-driver.js"),
);
const index = join(dist, "index.html");
const html = readFileSync(index, "utf8");
if (!html.includes("e2e-ios-release-verify-driver.js")) {
  const tags =
    '<script src="/e2e-ios-release-auto.js"></script><script src="/e2e-ios-release-verify-driver.js"></script>';
  writeFileSync(index, html.replace("</head>", `${tags}</head>`));
}
console.log(`e2e: iOS release-verify driver injected into ${index}`);
