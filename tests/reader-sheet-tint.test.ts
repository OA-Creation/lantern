import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";

type ThemeVars = Record<string, string> | undefined;

async function loadThemeVars(): Promise<(theme: string) => ThemeVars> {
  const { outputFiles } = await build({
    bundle: true, write: false, format: "esm", platform: "node", jsx: "automatic",
    define: { "import.meta.env": "{}" },
    stdin: {
      loader: "ts", resolveDir: process.cwd(),
      contents: `export { getReaderThemeVars } from "./src/pages/reader/reader-theme";`,
    },
  });
  const url = `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`;
  return (await import(url)).getReaderThemeVars;
}

test("a panel over the book is tinted with that book's paper", async () => {
  const themeVars = await loadThemeVars();
  for (const [theme, alpha] of [["paper", 0.86], ["eye-care-green", 0.86], ["quiet", 0.84], ["dark", 0.84]] as const) {
    const vars = themeVars(theme);
    assert.ok(vars, theme);
    const surface = vars["--color-bg-surface"];
    assert.match(surface, /^#[0-9a-f]{6}$/i, theme);
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(surface.slice(at, at + 2), 16));
    assert.equal(vars["--sheet-tint"], `rgba(${r}, ${g}, ${b}, ${alpha})`, theme);
  }
});

test("only frosted panels take the paper's tint; elsewhere they keep the app's", () => {
  const css = readFileSync("src/index.css", "utf8");
  assert.match(css, /\.sheet-frosted\s*\{[^}]*background-color:\s*var\(--sheet-tint,\s*var\(--menu-tint\)\);/);
  assert.equal(css.match(/var\(--sheet-tint/g)?.length, 1);
});
