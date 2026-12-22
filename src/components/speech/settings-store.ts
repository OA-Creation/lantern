import { invoke } from "@tauri-apps/api/core";
import { getAllSettings } from "../../hooks/useSettings";
import { enqueueByKey, GLOBAL_SETTINGS_QUEUE_KEY } from "../../utils/write-queue";
import {
  applySettingsChange,
  listenForSettingsChanged,
  notifySettingsChanged,
} from "../settings-events";
import {
  DEFAULT_SPEECH_SETTINGS,
  MIMO_CONSENT,
  parseSpeechSettings,
  SPEECH_SETTING_KEYS,
  type SpeechSettings,
} from "./types";

/**
 * A shared store rather than `useSettings` per control: every looked-up word
 * renders a pronounce button, and each `useSettings` mount is a fresh
 * `get_all_settings` round trip. This loads once per window and then rides the
 * existing cross-window settings broadcast.
 */
let raw: Record<string, string> = {};
let consent = false;
let configured = false;
let revision = 0;
let current: SpeechSettings = DEFAULT_SPEECH_SETTINGS;
let loading: Promise<void> | null = null;
const listeners = new Set<(value: SpeechSettings) => void>();

function publish() {
  current = parseSpeechSettings(raw, consent, configured);
  for (const listener of listeners) listener(current);
}

export function speechSettings(): SpeechSettings {
  return current;
}

export function subscribeToSpeechSettings(listener: (value: SpeechSettings) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// A settings broadcast can prompt a reread, but can never grant consent.
async function refreshMimoConsent() {
  const request = ++revision;
  const granted = await invoke<boolean>("speech_custom_key_configured", {
    protocol: "mimo", consentVersion: MIMO_CONSENT,
  }).catch(() => false);
  const hasKey = granted === true && await invoke<boolean>("speech_custom_key_configured", {
    protocol: "mimo",
  }).catch(() => false);
  if (request === revision) {
    configured = hasKey === true;
    consent = granted === true;
    publish();
  }
}

export async function changeMimoCredential(value: string | null) {
  try {
    await invoke("set_speech_custom_key", {
      protocol: "mimo", value, consentVersion: value === null ? MIMO_CONSENT : null,
    });
  } finally {
    await refreshMimoConsent();
    await notifySettingsChanged({ tts_mimo_consent: null }).catch(() => {});
  }
}

export function ensureSpeechSettings(): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    const all = await getAllSettings();
    raw = all;
    publish();
    await listenForSettingsChanged((values) => {
      if ("tts_mimo_consent" in values) void refreshMimoConsent();
      if (!SPEECH_SETTING_KEYS.some((key) => key in values)) return;
      raw = applySettingsChange(raw, values);
      publish();
    });
    await refreshMimoConsent();
  })().catch((error) => {
    console.error("Failed to load speech settings:", error);
  });
  return loading;
}

/** Applies optimistically so a replay uses the new accent without waiting. */
export function updateSpeechSettings(values: Record<string, string>): Promise<void> {
  raw = { ...raw, ...values };
  publish();
  return enqueueByKey(GLOBAL_SETTINGS_QUEUE_KEY, async () => {
    await invoke("set_settings_bulk", { settings: values });
    await notifySettingsChanged(values).catch(() => {});
  });
}
