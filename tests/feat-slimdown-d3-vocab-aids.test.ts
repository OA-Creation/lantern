import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ENGLISH_AID_PRESETS,
  WEAVE_PRESETS,
  buildEnglishAidMasterMutation,
  buildEnglishAidPresetMutation,
  buildWeavePresetSettings,
  detectEnglishAidPreset,
  detectWeavePreset,
  isEnglishAidMasterEnabled,
  parseEnglishAidState,
  parseWeaveAidState,
  vocabAidCopy,
} from "../src/components/settings/vocab-aid-presets.ts";

const CANONICAL_ENGLISH_KEYS = new Set([
  "passive_vocab_enabled",
  "passive_vocab_limit",
  "pregloss_density",
  "show_lookup_markers",
  "show_new_vocab_markers",
  "show_learning_markers",
  "lookup_markers_never_fade",
]);

const CANONICAL_WEAVE_KEYS = new Set([
  "weave_max_percent",
  "weave_mode",
  "weave_sentences",
]);

test("D3: English reading-aid defaults resolve to balanced and master-on", () => {
  const state = parseEnglishAidState({});
  assert.equal(detectEnglishAidPreset(state), "balanced");
  assert.equal(isEnglishAidMasterEnabled(state, true), true);
  assert.equal(isEnglishAidMasterEnabled(state, null), true);
  assert.equal(isEnglishAidMasterEnabled(state, false), true);
});

test("D3: English 3-stop presets use only canonical keys and round-trip cleanly", () => {
  for (const preset of ENGLISH_AID_PRESETS) {
    const mutation = buildEnglishAidPresetMutation(preset, { includeAiJobs: true });
    for (const key of Object.keys(mutation.settings)) {
      assert.ok(CANONICAL_ENGLISH_KEYS.has(key), `unexpected setting key "${key}" in preset "${preset}"`);
    }
    const simulated: Record<string, string> = {
      ...mutation.settings,
      auto_analysis_enabled_pregloss: String(mutation.jobs.pregloss ?? true),
      auto_analysis_enabled_sentence_gloss: String(mutation.jobs.sentence_gloss ?? true),
    };
    const parsed = parseEnglishAidState(simulated);
    assert.equal(detectEnglishAidPreset(parsed), preset, `preset "${preset}" did not round-trip`);
    assert.equal(isEnglishAidMasterEnabled(parsed, true), true);
  }

  // Light turns sentence gloss off and keeps learning marks quiet; thorough keeps lookup marks from fading.
  const light = buildEnglishAidPresetMutation("light");
  assert.equal(light.jobs.sentence_gloss, false);
  assert.equal(light.settings.pregloss_density, "fewer");
  assert.equal(light.settings.show_learning_markers, "false");
  assert.equal(light.settings.lookup_markers_never_fade, "false");

  const thorough = buildEnglishAidPresetMutation("thorough");
  assert.equal(thorough.jobs.sentence_gloss, true);
  assert.equal(thorough.settings.pregloss_density, "more");
  assert.equal(thorough.settings.lookup_markers_never_fade, "true");
});

test("D3: English master toggle preserves fine-tuned values and respects unconfigured AI", () => {
  const offWithAi = buildEnglishAidMasterMutation(false, "balanced", { includeAiJobs: true });
  assert.deepEqual(offWithAi, {
    settings: { passive_vocab_enabled: "false" },
    jobs: { pregloss: false, sentence_gloss: false },
  });

  const offState = parseEnglishAidState({
    ...offWithAi.settings,
    auto_analysis_enabled_pregloss: "false",
    auto_analysis_enabled_sentence_gloss: "false",
  });
  assert.equal(isEnglishAidMasterEnabled(offState, true), false);

  // Without AI, toggling master only touches passive_vocab_enabled and skips job switches.
  const offNoAi = buildEnglishAidMasterMutation(false, "balanced", { includeAiJobs: false });
  assert.deepEqual(offNoAi, { settings: { passive_vocab_enabled: "false" }, jobs: {} });
  const localOffOnly = parseEnglishAidState({ passive_vocab_enabled: "false" });
  assert.equal(isEnglishAidMasterEnabled(localOffOnly, false), false);
  assert.equal(isEnglishAidMasterEnabled(localOffOnly, true), true);

  // Turning back on in light preset keeps sentence_gloss off.
  const onLight = buildEnglishAidMasterMutation(true, "light", { includeAiJobs: true });
  assert.deepEqual(onLight, {
    settings: { passive_vocab_enabled: "true" },
    jobs: { pregloss: true, sentence_gloss: false },
  });
});

test("D3: Chinese-book weave 3-stop presets map cleanly to canonical keys and preserve weave_hint", () => {
  const fresh = parseWeaveAidState({});
  assert.equal(detectWeavePreset(fresh), "moderate");

  for (const preset of WEAVE_PRESETS) {
    const entries = buildWeavePresetSettings(preset);
    for (const key of Object.keys(entries)) {
      assert.ok(CANONICAL_WEAVE_KEYS.has(key), `unexpected weave key "${key}" in preset "${preset}"`);
    }
    assert.equal("weave_hint" in entries, false, "density preset should not overwrite weave_hint");
    const parsed = parseWeaveAidState({ ...entries, weave_hint: "chapter" });
    assert.equal(detectWeavePreset(parsed), preset, `weave preset "${preset}" did not round-trip`);
    assert.equal(parsed.style.hint, "chapter");
  }
});

test("D3: bilingual copy keeps Lantern's bookish voice and single-line desktop hint budgets", () => {
  const zh = vocabAidCopy("zh-CN");
  const en = vocabAidCopy("en-US");

  const zhHints = [
    zh.englishMasterHint,
    ...Object.values(zh.englishPresetHints),
    zh.glossStyleHint,
    zh.markerStyleLinkHint,
    zh.vocabMarksChipHint,
    zh.weaveMasterHint,
    ...Object.values(zh.weavePresetHints),
  ];
  const enHints = [
    en.englishMasterHint,
    ...Object.values(en.englishPresetHints),
    en.glossStyleHint,
    en.markerStyleLinkHint,
    en.vocabMarksChipHint,
    en.weaveMasterHint,
    ...Object.values(en.weavePresetHints),
  ];

  for (const hint of zhHints) {
    assert.ok(hint.length <= 18, `zh hint too long (${hint.length} > 18): "${hint}"`);
    assert.doesNotMatch(hint, /[。.]$/, `zh hint should not end with period: "${hint}"`);
  }
  for (const hint of enHints) {
    assert.ok(hint.length <= 45, `en hint too long (${hint.length} > 45): "${hint}"`);
    assert.doesNotMatch(hint, /\.$/, `en hint should not end with period: "${hint}"`);
  }

  // Avoid raw "AI" jargon in every user-facing label and hint.
  for (const copy of [zh, en]) {
    const allStrings = JSON.stringify(copy);
    assert.doesNotMatch(allStrings, /\bAI\b/, `user-facing reading-aid copy should avoid raw AI jargon: ${allStrings}`);
  }
});

test("D3: settings views fold fine-tuning behind default-collapsed disclosures and consolidate cross-page links", () => {
  const readingSource = readFileSync("src/components/settings/ReadingSettings.tsx", "utf8");
  assert.match(readingSource, /data-english-aids-disclosure/);
  assert.match(readingSource, /data-weave-aids-disclosure/);
  assert.match(readingSource, /<DisclosureSummary/);
  assert.match(readingSource, /book_open_card_enabled/);
  assert.match(readingSource, /setSubPage\("passiveVocab"\)/);
  // PassiveVocab sub-page entry stays visible outside the collapsed disclosure with the
  // localized "生词辅助" / "Vocabulary assist" label for Depth-3 phone navigation.
  const passiveButtonIndex = readingSource.indexOf("onClick={onOpenPassiveVocab}");
  const disclosureIndex = readingSource.indexOf("data-english-aids-disclosure");
  assert.ok(passiveButtonIndex > 0 && disclosureIndex > passiveButtonIndex, "PassiveVocab entry must appear outside the collapsed English aids disclosure");
  assert.match(readingSource.slice(passiveButtonIndex, disclosureIndex), /settings\.passiveVocab\.title/);

  const passiveSource = readFileSync("src/components/settings/PassiveVocabSettings.tsx", "utf8");
  assert.match(passiveSource, /data-passive-vocab-fine-tune/);
  assert.match(passiveSource, /<DisclosureSummary/);

  const markerSource = readFileSync("src/components/settings/MarkerStyleSettings.tsx", "utf8");
  assert.match(markerSource, /data-markers-aids-link/);
  assert.match(markerSource, /data-marker-visibility-disclosure/);
  assert.match(markerSource, /data-marker-advanced-disclosure/);
  assert.match(markerSource, /<DisclosureSummary/);
  assert.match(markerSource, /value:\s*"forms"/);
  assert.match(markerSource, /settings\.tools\.markers\.sameWordForms/);

  const toolsSource = readFileSync("src/components/settings/ToolsSettings.tsx", "utf8");
  assert.match(toolsSource, /onOpenReadingAids/);
});
