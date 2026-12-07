/**
 * What a configured AI model looks like to the interface, and the one word its
 * health comes down to. Shared by the 模型 page and the first-run AI step;
 * the rows themselves live in `AiModelList.tsx` and `AiModelDetail.tsx`.
 */
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatDuration } from "./aiDuration";
import { connectionErrorLabel } from "./ai-connection-errors";

export interface AiProfile {
  id: string;
  label: string;
  provider: string;
  auth_mode: "api_key" | "oauth";
  base_url: string | null;
  api_mode: "auto" | "chat_completions" | "responses";
  model: string;
  temperature: number;
  /** `null` means "send no reasoning parameter", unlike the literal `none`. */
  reasoning_effort: string | null;
  reasoning_effort_all_features: boolean;
  keep_alive: string | null;
  enabled: boolean;
  priority: number;
  state: string;
  cooldown_until: number | null;
  last_error_kind: string | null;
  last_used_at: number | null;
  last_latency_ms: number | null;
}

export interface AiCredential {
  id: string;
  profile_id: string;
  label: string;
  masked_suffix: string;
  enabled: boolean;
  priority: number;
  state: string;
  cooldown_until: number | null;
  last_error_kind: string | null;
  last_used_at: number | null;
  /** The key itself is on this device. `false`: the row came without it (a restored library, a key not synced yet). */
  on_this_device?: boolean;
}

export interface AiConnectionTestResult extends AiProviderReport {
  success: boolean;
  profile_id: string;
  provider: string;
  model: string;
  credential_id?: string;
  first_response_ms?: number;
  total_ms: number;
  tested_at: number;
  attempt_count: number;
  error_kind?: string;
  attempts: AiConnectionTestAttempt[];
}

/**
 * The service's side of a failed connection test or model list (backend
 * `ProviderReport`): its HTTP status and its own message, already cut to 300
 * characters with anything key-shaped taken out. Shown in settings only;
 * never stored.
 */
export interface AiProviderReport {
  http_status?: number;
  provider_message?: string;
  /** For `error_kind: "request"`: a refused field, or no API at that address. */
  request_reason?: "parameter" | "endpoint";
  rejected_parameter?: string;
}

/** `ai_list_models`: the models, or why there are none. `list_unavailable`
 * means the service gives no list here, the one case where typing the model
 * name is the way on. */
export interface AiModelList extends AiProviderReport {
  models: string[];
  error_kind?: string;
}

/** A failed model list, thrown so callers that only want the names can keep
 * a plain `catch`; the reason travels with it. */
export class ModelListError extends Error {
  constructor(readonly list: AiModelList) {
    super(list.error_kind ?? "list_unavailable");
    this.name = "ModelListError";
  }
}

export async function listModelsOf(args: { profileId: string; provider: string; authMode: string; baseUrl: string | null }): Promise<string[]> {
  const list = await invoke<AiModelList>("ai_list_models", args);
  if (list.error_kind || list.models.length === 0) throw new ModelListError(list);
  return list.models;
}

export interface AiConnectionTestAttempt {
  credential_id?: string;
  credential_label?: string;
  error_kind?: string;
  error_detail?: string;
  latency_ms: number;
  request_sent: boolean;
}

export interface OAuthStatus {
  connected: boolean;
  account_id: string | null;
}

/** The request field the provider refused (`param=` in the backend's error
 * detail), so "the request was rejected" can name what it rejected. */
export function refusedField(result: AiConnectionTestResult): string | null {
  if (result.error_kind !== "request") return null;
  if (result.rejected_parameter) return result.rejected_parameter;
  for (const attempt of [...result.attempts].reverse()) {
    const match = attempt.error_detail?.match(/\bparam=([A-Za-z][A-Za-z0-9_.]*)/);
    if (match) return match[1];
  }
  return null;
}

export const BUILT_IN_EFFORTS = ["none", "low", "medium", "high", "x-high", "max"];

/**
 * The thinking-depth levels one model takes (`ai_reasoning_effort_options`):
 * stated by the service's model list (`service`), learned from a refusal
 * (`rejection`), or the plain low / medium / high when nothing is known
 * (`generic`). `supported: false` is the service saying the model has none.
 */
export interface AiEffortHints {
  options: string[];
  /** Epoch milliseconds; `null` when nothing was ever learned. */
  updated_at: number | null;
  source: "service" | "rejection" | "generic";
  supported: boolean;
}

export const GENERIC_EFFORT_HINTS: AiEffortHints = { options: ["low", "medium", "high"], updated_at: null, source: "generic", supported: true };


/**
 * Test a model as it is saved, so the result counts toward its health
 * (`profile_for_connection_test`): a pass sets it back to `active`, and with it
 * every model of its service a shared problem rested (`recover_service`).
 */
export function testSavedProfile(profile: AiProfile): Promise<AiConnectionTestResult> {
  return invoke<AiConnectionTestResult>("ai_test_profile", {
    id: profile.id,
    provider: profile.provider,
    authMode: profile.auth_mode,
    baseUrl: profile.base_url?.trim() || null,
    apiMode: profile.api_mode,
    model: profile.model,
    temperature: profile.temperature,
    reasoningEffort: profile.reasoning_effort?.trim() || null,
    keepAlive: profile.keep_alive?.trim() || null,
  });
}

/** Date only — the hour a request happened to fail says nothing useful. */
export function formatHintDate(updatedAt: number | null): string {
  if (!updatedAt) return "";
  return new Date(updatedAt).toLocaleDateString();
}

/**
 * Re-render once a second while `until` is still ahead, so a model that is
 * cooling counts down instead of sitting on a static word. Nothing is scheduled
 * when there is no deadline, and the timer stops itself once it runs out.
 */
export function useCountdown(until: number | null): number | null {
  const [remaining, setRemaining] = useState(() =>
    until == null ? null : Math.max(0, until - Date.now()),
  );
  useEffect(() => {
    if (until == null) {
      setRemaining(null);
      return;
    }
    setRemaining(Math.max(0, until - Date.now()));
    const timer = window.setInterval(() => {
      const left = Math.max(0, until - Date.now());
      setRemaining(left);
      if (left === 0) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [until]);
  return remaining;
}

/**
 * The single word shown for a model. Every word maps to exactly one condition,
 * and in particular a spent quota (about an hour) never shares a word with a
 * network blip (thirty seconds): the user's move differs — wait, or reorder the
 * route — and one word for both hides which it is.
 *
 * `connected` is whatever counts as having credentials for this profile's auth
 * mode; a model with nothing to authenticate with is not "unavailable", it has
 * simply never been connected, and says so.
 *
 * `keyBlock` is the model having keys that cannot be used. The router drops
 * such a model out of the route without a word — no request ever reaches it,
 * so nothing ever updates its health, and it would otherwise keep showing
 * whatever the last request that did reach it left behind. This card is the
 * only place that can tell the reader, so it outranks the older news.
 */
export function profileHealth(
  profile: AiProfile,
  connected: boolean,
  keyBlock: "off" | "rejected" | null,
  testing: boolean,
  result: AiConnectionTestResult | undefined,
  healthStale: boolean,
  remaining: number | null,
  hasFallback: boolean,
  t: (key: string, options?: Record<string, unknown>) => string,
): { label: string; className: string } {
  // A rest is only a live condition while its deadline is still ahead. Once it
  // passes, the model is back in the route and nothing has been learned since
  // — the state column simply still holds the last thing that happened.
  const resting = remaining != null && remaining > 0;
  const countdown =
    remaining != null && remaining > 0
      ? ` · ${t("settings.ai.health.remaining", { duration: formatDuration(remaining, t) })}`
      : "";
  if (testing) {
    return {
      label: t("settings.ai.health.verifying"),
      className: "bg-bg-input text-text-muted",
    };
  }
  if (!connected) {
    return {
      label: t("settings.ai.health.needsConnection"),
      className: "bg-accent-bg text-accent-text",
    };
  }
  if (keyBlock === "off") {
    return {
      label: t("settings.ai.health.keysOff"),
      className: "bg-accent-bg text-accent-text",
    };
  }
  if (keyBlock === "rejected") {
    return {
      label: t("settings.ai.health.invalid"),
      className: "bg-danger-bg text-danger-text",
    };
  }
  if (healthStale) {
    return {
      label: t("settings.ai.health.retest"),
      className: "bg-accent-bg text-accent-text",
    };
  }
  if (result) {
    if (result.success) {
      return {
        label: t("settings.ai.health.available"),
        className: "bg-success/10 text-success-text",
      };
    }
    if (result.error_kind === "credential_invalid") {
      return {
        label: t("settings.ai.health.invalid"),
        className: "bg-danger-bg text-danger-text",
      };
    }
    if (result.error_kind === "not_configured") {
      return {
        label: t("settings.ai.health.needsConnection"),
        className: "bg-accent-bg text-accent-text",
      };
    }
    const field = refusedField(result);
    const reason = field
      ? t("settings.ai.testError.requestField", { field })
      : connectionErrorLabel(result.error_kind, t);
    return {
      label: `${t("settings.ai.health.unavailable")} · ${reason}`,
      className: "bg-danger-bg text-danger-text",
    };
  }
  if (profile.last_used_at == null && profile.last_latency_ms == null) {
    return {
      label: t("settings.ai.health.untested"),
      className: "bg-bg-input text-text-muted",
    };
  }
  if (profile.state === "active" && profile.last_error_kind == null) {
    return {
      label: t("settings.ai.health.available"),
      className: "bg-success/10 text-success-text",
    };
  }
  if (profile.state === "invalid" || profile.last_error_kind === "credential_invalid") {
    return {
      label: t("settings.ai.health.invalid"),
      className: "bg-danger-bg text-danger-text",
    };
  }
  if (profile.last_error_kind === "not_configured") {
    return {
      label: t("settings.ai.health.needsConnection"),
      className: "bg-accent-bg text-accent-text",
    };
  }
  if (profile.state === "quota" && resting) {
    return {
      label: `${t("settings.ai.health.quota")}${countdown}`,
      className: "bg-accent-bg text-accent-text",
    };
  }
  if (profile.state === "cooldown" && resting && hasFallback) {
    return {
      label: `${t("settings.ai.health.cooldown")}${countdown}`,
      className: "bg-accent-bg text-accent-text",
    };
  }
  // Resting with nobody to hand the request to, or rested and not tried since.
  // Either way the next request comes here, so the only thing left to say is
  // what happened last time — not that the model is out of reach.
  if (profile.state === "cooldown" || profile.state === "quota") {
    return {
      label: t("settings.ai.health.lastFailed"),
      className: "bg-accent-bg text-accent-text",
    };
  }
  return {
    label: t("settings.ai.health.unavailable"),
    className: "bg-danger-bg text-danger-text",
  };
}
