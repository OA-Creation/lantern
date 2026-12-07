import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Activity, Trash2 } from "../icons.ts";
import Button from "../ui/Button";
import DisclosureSummary from "../ui/Disclosure";
import Segmented from "../ui/Segmented";
import Select from "../ui/Select";
import Slider from "../ui/Slider";
import Spinner from "../ui/Spinner";
import Toggle from "../ui/Toggle";
import { modelDisplayName } from "./ai-prices";
import {
  profileHealth,
  useCountdown,
  type AiConnectionTestResult,
  type AiEffortHints,
  type AiProfile,
} from "./ai-profile";

interface AiModelDetailProps {
  profile: AiProfile;
  /** Whether the service it comes from can authenticate on this device. */
  connected: boolean;
  learnedEfforts: AiEffortHints;
  testResult?: AiConnectionTestResult;
  healthStale: boolean;
  hasFallback: boolean;
  testing: boolean;
  busy: boolean;
  onChange: (patch: Partial<AiProfile>) => void;
  onToggleEnabled: (enabled: boolean) => void;
  onTest: () => void;
  onDelete: () => void;
}

/**
 * What one model in 我的模型 opens to: how it is doing, how hard it thinks,
 * a test and a delete. The address and key belong to its service and are set
 * there, once for every model it serves.
 */
export default function AiModelDetail({
  profile,
  connected,
  learnedEfforts,
  testResult,
  healthStale,
  hasFallback,
  testing,
  busy,
  onChange,
  onToggleEnabled,
  onTest,
  onDelete,
}: AiModelDetailProps) {
  const { t } = useTranslation();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const remaining = useCountdown(profile.cooldown_until);
  const health = profileHealth(profile, connected, null, testing, testResult, healthStale, remaining, hasFallback, t);
  const latency = healthStale ? null : (testResult?.total_ms ?? profile.last_latency_ms);
  // Only the levels this model takes (`ai_reasoning_effort_options`): what
  // its service states, what a refusal named, or the plain three. A level
  // saved before and no longer listed stays shown, so nothing changes under
  // the reader without their saying so.
  const effortOptions = useMemo(() => {
    const levels = learnedEfforts.options.filter((level) => level !== "");
    const current = profile.reasoning_effort?.trim();
    if (current && !levels.includes(current)) levels.push(current);
    const label = (level: string) => t(`settings.models.effortLevel.${level}`, { defaultValue: level });
    return [
      { value: "", label: t("settings.models.effortLevel.default") },
      ...levels.map((level) => ({ value: level, label: label(level) })),
    ];
  }, [learnedEfforts.options, profile.reasoning_effort, t]);
  const showEffort = learnedEfforts.supported || Boolean(profile.reasoning_effort);
  const setEffort = (value: string) => onChange({ reasoning_effort: value || null });

  return (
    <div className="flex flex-col gap-3" data-ai-model-detail={profile.id}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-flex rounded-sm px-1.5 py-0.5 text-micro font-medium ${health.className}`}>
          {health.label}
          {latency != null && ` · ${latency} ms`}
        </span>
        {modelDisplayName(profile.model) !== profile.model && (
          <span className="min-w-0 truncate text-caption text-text-muted">{profile.model}</span>
        )}
      </div>

      {showEffort && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2" data-ai-effort={learnedEfforts.source}>
          <span className="min-w-0">
            <span className="block text-caption font-medium text-text-primary">{t("settings.models.thinkingDepth")}</span>
            <span className="block text-caption text-text-muted">{t("settings.models.thinkingDepthHint")}</span>
          </span>
          {effortOptions.length <= 5 ? (
            <Segmented
              label={t("settings.models.thinkingDepth")}
              value={profile.reasoning_effort ?? ""}
              onChange={setEffort}
              options={effortOptions}
            />
          ) : (
            <Select
              className="w-[180px] shrink-0"
              value={profile.reasoning_effort ?? ""}
              onChange={setEffort}
              options={effortOptions}
            />
          )}
        </div>
      )}

      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-caption font-medium text-text-primary">{t("settings.models.modelEnabled")}</span>
          <span className="block text-caption text-text-muted">{t("settings.models.modelEnabledHint")}</span>
        </span>
        <Toggle
          checked={profile.enabled}
          disabled={busy}
          label={t("settings.models.modelEnabled")}
          onChange={onToggleEnabled}
        />
      </div>

      <details className="group">
        <DisclosureSummary className="text-caption text-text-secondary hover:text-text-primary">
          {t("settings.models.advanced")}
        </DisclosureSummary>
        <div className="mt-2 flex flex-col gap-3">
          {showEffort && (
            <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
              <span className="min-w-0">
                <span className="block text-caption text-text-secondary">{t("settings.models.thinkingDepthScope")}</span>
                <span className="block text-caption text-text-muted">{t("settings.models.thinkingDepthScopeHint")}</span>
              </span>
              <Segmented
                label={t("settings.models.thinkingDepthScope")}
                value={profile.reasoning_effort_all_features ? "all" : "chat"}
                onChange={(value) => onChange({ reasoning_effort_all_features: value === "all" })}
                options={[
                  { value: "chat", label: t("settings.ai.reasoningEffortScopeChat") },
                  { value: "all", label: t("settings.ai.reasoningEffortScopeAll") },
                ]}
              />
            </div>
          )}
          <Slider
            label={t("settings.ai.temperature")}
            min={0}
            max={200}
            value={Math.round(profile.temperature * 100)}
            onChange={(value) => onChange({ temperature: value / 100 })}
            displayValue={profile.temperature.toFixed(1)}
            hint={t("settings.ai.temperatureHint")}
          />
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" disabled={busy || testing} onClick={onTest}>
          {testing ? <Spinner size="sm" fallback={<Activity size={14} />} /> : <Activity size={14} />}
          {testing ? t("settings.ai.testingConnection") : t("settings.ai.testConnection")}
        </Button>
        <span className="flex-1" />
        {confirmDelete ? (
          <>
            <span className="text-caption text-danger-text">{t("settings.models.deleteModelConfirm")}</span>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>{t("common.cancel")}</Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={onDelete}>{t("common.delete")}</Button>
          </>
        ) : (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmDelete(true)}>
            <Trash2 size={14} />
            {t("settings.models.deleteModel")}
          </Button>
        )}
      </div>
    </div>
  );
}
