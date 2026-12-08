import assert from "node:assert/strict";
import test, { describe } from "node:test";

import { cleanApiKey, cleanText } from "../src/utils/cleanInput.ts";

describe("cleanApiKey", () => {
  test("strips surrounding whitespace, invisible chars, quotes, auth headers, and wrapped line breaks", () => {
    assert.equal(cleanApiKey("sk-abc123"), "sk-abc123");
    assert.equal(cleanApiKey("  \t sk-abc123 \r\n "), "sk-abc123");
    assert.equal(cleanApiKey("\u200B\u200C\u200Dsk\u2060-abc\uFEFF123\u00AD"), "sk-abc123");
    assert.equal(cleanApiKey("Bearer sk-abc123"), "sk-abc123");
    assert.equal(cleanApiKey("bearer\tsk-abc123"), "sk-abc123");
    assert.equal(cleanApiKey("Authorization: sk-abc123"), "sk-abc123");
    assert.equal(cleanApiKey("authorization :  BEARER   sk-abc123"), "sk-abc123");
    assert.equal(cleanApiKey('"sk-abc123"'), "sk-abc123");
    assert.equal(cleanApiKey("'sk-abc123'"), "sk-abc123");
    assert.equal(cleanApiKey("`sk-abc123`"), "sk-abc123");
    assert.equal(cleanApiKey('"  Authorization: Bearer sk-abc\r\n123  "'), "sk-abc123");
    assert.equal(cleanApiKey("sk-\u200Babc\n\t 123"), "sk-abc123");
  });

  test("handles boundary cases: empty inputs, quote matching, prefix order, and non-prefix tokens", () => {
    assert.equal(cleanApiKey(""), "");
    assert.equal(cleanApiKey(" \r\n\t\u200B\uFEFF "), "");
    assert.equal(cleanApiKey('""'), "");
    assert.equal(cleanApiKey("''"), "");
    assert.equal(cleanApiKey("``"), "");

    // Mismatched quotes are kept; nested quotes strip only one outer pair.
    assert.equal(cleanApiKey("\"sk-abc123'"), "\"sk-abc123'");
    assert.equal(cleanApiKey('""sk-abc123""'), '"sk-abc123"');

    // Quote stripping runs before Authorization/Bearer stripping; Authorization runs before Bearer.
    assert.equal(cleanApiKey("Authorization: 'sk-abc123'"), "'sk-abc123'");
    assert.equal(cleanApiKey("Bearer Authorization: sk-abc123"), "Authorization:sk-abc123");

    // Trailing space is trimmed before `^bearer\\s+`, so bare Bearer remains.
    assert.equal(cleanApiKey("Bearer"), "Bearer");
    assert.equal(cleanApiKey("Bearer "), "Bearer");
    assert.equal(cleanApiKey("Authorization: Bearer"), "Bearer");

    // Prefix words embedded later in the key are preserved.
    assert.equal(cleanApiKey("sk-bearer-123"), "sk-bearer-123");
    assert.equal(cleanApiKey("bearerish-123"), "bearerish-123");
    assert.equal(cleanApiKey("my-authorization:key"), "my-authorization:key");

    // Directional marks outside INVISIBLE and \s are preserved.
    assert.equal(cleanApiKey("\u200Esk-abc123\u200F"), "\u200Esk-abc123\u200F");
  });

  test("throws TypeError on null or undefined runtime inputs", () => {
    assert.throws(() => cleanApiKey(null as unknown as string), TypeError);
    assert.throws(() => cleanApiKey(undefined as unknown as string), TypeError);
  });
});

describe("cleanText", () => {
  test("removes invisible characters and trims outer whitespace while keeping internal formatting", () => {
    assert.equal(cleanText("  https://api.example.com/v1  "), "https://api.example.com/v1");
    assert.equal(cleanText("中转站 A\r\n"), "中转站 A");
    assert.equal(cleanText("\u200B\u200C\u200Dgpt\u2060-4o\uFEFF mini\u00AD"), "gpt-4o mini");
    assert.equal(cleanText('  "Bearer sk-abc123"  '), '"Bearer sk-abc123"');
    assert.equal(cleanText("  line 1\n\tline 2  "), "line 1\n\tline 2");
  });

  test("handles boundary cases: empty, whitespace/invisible mixes, and directional marks", () => {
    assert.equal(cleanText(""), "");
    assert.equal(cleanText(" \t\r\n "), "");
    assert.equal(cleanText("\u200B\u200C\u200D\u2060\uFEFF\u00AD"), "");
    // Invisible characters at outer edges are stripped before trim, so adjacent spaces trim cleanly.
    assert.equal(cleanText(" \u200B hello \uFEFF "), "hello");
    assert.equal(cleanText("\u200Ehello\u200F"), "\u200Ehello\u200F");
  });

  test("throws TypeError on null or undefined runtime inputs", () => {
    assert.throws(() => cleanText(null as unknown as string), TypeError);
    assert.throws(() => cleanText(undefined as unknown as string), TypeError);
  });
});
