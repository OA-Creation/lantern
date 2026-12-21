import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import * as types from "../src/components/speech/types.ts";
import { cleanApiKey } from "../src/utils/cleanInput.ts";

const code = transformSync(readFileSync("src/components/settings/SpeechSettings.tsx", "utf8"), {
  loader: "tsx", jsx: "automatic", format: "cjs",
}).code;

// Exercise the actual controls without opening a window or connecting to either provider.
test("declining leaves OpenAI intact, accepting isolates the key, clearing it requires consent again", async () => {
  const raw: Record<string, string> = { speech_source: "custom", tts_base_url: "https://example.org", tts_model: "original" };
  const commands: string[] = [];
  const writes: Record<string, string>[] = [];
  const states: unknown[] = [];
  let cursor = 0;
  let notify = (_value: types.SpeechSettings) => {};
  const store = {
    speechSettings: () => types.parseSpeechSettings(raw),
    ensureSpeechSettings() {},
    subscribeToSpeechSettings(listener: typeof notify) { notify = listener; },
    async updateSpeechSettings(values: Record<string, string>) {
      writes.push(values);
      Object.assign(raw, values);
      notify(store.speechSettings());
    },
  };
  const controls: { type: string; props: Record<string, any> }[] = [];
  const jsx = (type: string, props: Record<string, any>) => {
    controls.push({ type, props });
    return props.children;
  };
  const imports: Record<string, unknown> = {
    react: {
      useState(initial: unknown) {
        const index = cursor++;
        if (index >= states.length) states.push(typeof initial === "function" ? initial() : initial);
        return [states[index], (next: unknown) => { states[index] = next; }];
      },
      useContext: () => ({ subPageRoute: { kind: "speechCustom" } }),
      useCallback: (fn: unknown) => fn,
      useMemo: (fn: () => unknown) => fn(),
      useEffect: (fn: () => void) => fn(),
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-i18next": { useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }) },
    "../speech/settings-store": store,
    "../speech/types": types,
    "../speech/system-voices": { accentAvailability: () => ({}), subscribeToVoices() {} },
    "../../hooks/useKeyCommit": { useKeyCommit: () => ({}) },
    "../../utils/cleanInput": { cleanApiKey },
    "../../utils/modelCheck": { speechModelNotice: () => null },
    "@tauri-apps/api/core": {
      async invoke(command: string, args?: { protocol?: string }) {
        if (command === "speech_voice_options") return { options: [] };
        if (command === "speech_custom_key_configured") return args?.protocol === "mimo";
        if (command !== "speech_cache_stats") commands.push(command + "/" + args?.protocol);
      },
    },
  };
  const module = { exports: {} as { default: (props: unknown) => void } };
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => imports[name] ?? name });
  const render = () => {
    controls.length = cursor = 0;
    module.exports.default({ showSavedToast() {} });
  };
  function control(type: string, label?: string) {
    const found = controls.find((c) => c.type === "../ui/" + type && (!label || c.props.children === label));
    assert.ok(found, label ?? type);
    return found.props;
  }
  render();
  control("Segmented").onChange("mimo");
  render();
  assert.equal(control("Dialog").open, true);
  control("Button", "settings.speech.mimo.decline").onClick();
  render();
  assert.equal(control("Dialog").open, false);
  assert.deepEqual(writes, []);
  control("Segmented").onChange("mimo");
  render();
  control("Button", "settings.speech.mimo.agree").onClick();
  render();
  assert.equal(raw.tts_mimo_consent, types.MIMO_CONSENT);
  assert.equal(raw.tts_protocol, "mimo");
  control("Input").onChange({ target: { value: "fixture" } });
  render();
  control("Button", "common.save").onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  render();
  control("Button", "settings.speech.custom.apiKeyClear").onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  render();
  assert.equal(raw.tts_mimo_consent, "");
  assert.equal(raw.tts_base_url, "https://example.org");
  assert.equal(raw.tts_model, "original");
  assert.ok(!JSON.stringify(writes).includes("fixture"));
  assert.deepEqual(commands, ["set_speech_custom_key/mimo", "set_speech_custom_key/mimo"]);
  control("Button", "settings.speech.mimo.enable").onClick();
  render();
  assert.equal(control("Dialog").open, true);
});
