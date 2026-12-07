import { useState } from "react";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import { SettingsNotice } from "./SettingsRow";
import type { AiProviderReport } from "./ai-profile";
import { rechargeLabelKey, spaceCjkLatin, type AiFailureAction } from "../../utils/aiFailure";
import { COPIED_FEEDBACK_MS, copyToClipboard } from "../../utils/clipboard";

/**
 * What a failed check says, where the thing checked is shown: one sentence,
 * then the service's own words (selectable, with a copy button), then the one
 * thing to do and 再试一次. Replaces the toast that used to say 测试失败 with
 * a tick beside it.
 */
/** Kinds whose fix is a different key. */
const KEY_KINDS = new Set(["credential_invalid", "auth", "permission", "not_configured", "key_missing"]);

export default function ConnectionResult({
  kind,
  sentence,
  report,
  action,
  onAction,
  onRetry,
  retrying = false,
  className = "",
}: {
  kind: string;
  sentence: string;
  report: AiProviderReport;
  action: AiFailureAction | null;
  /** Where the action goes: the key field, the top-up page, the model list. */
  onAction?: (action: AiFailureAction) => void;
  onRetry?: () => void;
  retrying?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const said = report.provider_message?.trim();
  const actionLabel = (() => {
    if (!action || !onAction) return null;
    switch (action.type) {
      case "recharge": return t(rechargeLabelKey(action));
      case "settings": return t(KEY_KINDS.has(kind) ? "settings.models.check.changeKey" : "settings.models.check.fix");
      case "model": return null;
      case "retry": return null;
    }
  })();
  const copy = async () => {
    if (!said) return;
    if (await copyToClipboard(said)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    }
  };
  return (
    <SettingsNotice tone="danger" className={className}>
      <span data-check-sentence="" className="block text-caption font-medium text-text-primary">
        {spaceCjkLatin(sentence)}
      </span>
      {said && (
        <span
          data-provider-message=""
          className="mt-1 block select-text break-words font-mono text-caption text-text-secondary"
        >
          {report.http_status ? `${report.http_status} · ` : ""}
          {said}
        </span>
      )}
      {(actionLabel || onRetry || said) && (
        <span className="mt-2 flex flex-wrap items-center gap-1.5">
          {actionLabel && action && (
            <Button variant="secondary" size="sm" onClick={() => onAction?.(action)}>{actionLabel}</Button>
          )}
          {onRetry && (
            <Button variant="ghost" size="sm" disabled={retrying} onClick={onRetry}>
              {t("settings.models.check.retry")}
            </Button>
          )}
          {said && (
            <Button variant="ghost" size="sm" onClick={() => void copy()}>
              {copied ? t("settings.models.check.copied") : t("settings.models.check.copy")}
            </Button>
          )}
        </span>
      )}
    </SettingsNotice>
  );
}
