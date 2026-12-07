import type { ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useTranslation } from "react-i18next";
import { CheckCircle2, ExternalLink } from "../icons.ts";
import Input from "../ui/Input";
import Spinner from "../ui/Spinner";
import ApiKeyField from "./ApiKeyField";
import ConnectionResult from "./ConnectionResult";
import KeyFormatNotice from "./KeyFormatNotice";
import { checkFailureLine } from "./check-failure";
import type { AiModelList } from "./ai-profile";
import { isLocalModelServerProvider, presetFor } from "./aiPresets";
import { serviceSiteOf } from "../../utils/aiFailure";

/**
 * A new service's address (自定义 only) and key, with 「去拿密钥」 and the
 * key's format read the moment it is pasted (P0-b). 接入服务's step 2 and
 * onboarding step 3 draw the same fields.
 */
export function ServiceKeyFields({
  provider,
  baseUrl,
  onBaseUrl,
  apiKey,
  onApiKey,
  serviceName,
  compact = false,
}: {
  provider: string;
  baseUrl: string;
  onBaseUrl: (value: string) => void;
  apiKey: string;
  onApiKey: (value: string) => void;
  serviceName: string;
  /** Caption-size labels, for a card (onboarding) rather than a page. */
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const keyPage = presetFor(provider)?.keyPage ?? null;
  return (
    <>
      {provider === "custom" && (
        <KeyField label={t("settings.models.address")} hint={t("settings.models.addressHint")} compact={compact}>
          <Input value={baseUrl} onChange={(event) => onBaseUrl(event.target.value)} placeholder={t("settings.models.addressPlaceholder")} inputMode="url" />
        </KeyField>
      )}
      {!isLocalModelServerProvider(provider) && (
        <KeyField
          label={t("settings.models.apiKey")}
          hint={t("settings.models.keyHint")}
          compact={compact}
          action={keyPage ? (
            <button
              type="button"
              onClick={() => { openUrl(keyPage).catch(() => {}); }}
              className="inline-flex items-center gap-1 text-caption text-text-secondary hover:text-text-primary"
            >
              {t("settings.models.getKey")}
              <ExternalLink size={12} />
            </button>
          ) : undefined}
        >
          <ApiKeyField value={apiKey} onChange={onApiKey} placeholder={t("settings.models.keyPlaceholder")} />
          <KeyFormatNotice provider={provider} value={apiKey} serviceName={serviceName} offerKeyPage={false} />
        </KeyField>
      )}
    </>
  );
}

/**
 * Whether the key and address work, told by asking for the model list:
 * 正在获取…, 能用 · 找到 N 个模型, or why not (the sentence a failed check
 * gives, the service's words, 再试一次).
 */
export function ListStatus({
  listing,
  models,
  error,
  provider,
  baseUrl,
  name,
  onRetry,
}: {
  listing: boolean;
  models: string[] | null;
  error: AiModelList | null;
  provider: string;
  baseUrl: string | null;
  name: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (listing && !models) {
    return (
      <p className="flex items-center gap-2 py-1 text-caption text-text-muted">
        <Spinner size="sm" />
        {t("settings.models.listing")}
      </p>
    );
  }
  if (models) {
    return (
      <p className="flex items-center gap-1.5 py-1 text-caption text-success-text" data-list-ok={models.length}>
        <CheckCircle2 size={14} />
        {t("settings.connect.found", { count: models.length })}
      </p>
    );
  }
  if (!error) return null;
  if (error.error_kind === "list_unavailable") {
    return <p data-list-failed="list_unavailable" className="py-1 text-caption text-text-muted">{t("settings.models.listFailed")}</p>;
  }
  return <ListFailure list={error} provider={provider} baseUrl={baseUrl} name={name} onRetry={onRetry} />;
}

/**
 * Why there is no list, when the reason is the key or the address rather than
 * the service: the same sentence a failed test gives, the service's own
 * words, and nothing about typing a model name.
 */
export function ListFailure({
  list,
  provider,
  baseUrl,
  name,
  onRetry,
}: {
  list: AiModelList;
  provider: string;
  baseUrl: string | null;
  name: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const kind = list.error_kind ?? "network";
  const line = checkFailureLine(
    kind,
    list,
    { profileId: "", label: name, provider, model: "", site: serviceSiteOf(provider, baseUrl) },
    name,
    {},
  );
  return (
    <div data-list-failed={kind}>
      <ConnectionResult
        kind={kind}
        sentence={t(line.key, line.values)}
        report={list}
        action={line.action?.type === "recharge" ? line.action : null}
        onAction={(action) => {
          if (action.type === "recharge") openUrl(action.url).catch(() => {});
        }}
        onRetry={line.action?.type === "retry" || line.action?.type === "recharge" ? onRetry : undefined}
      />
    </div>
  );
}

export function KeyField({
  label,
  description,
  hint,
  action,
  compact = false,
  children,
}: {
  label: string;
  /** A line under the label, before the control. */
  description?: string;
  /** A line under the control. */
  hint?: string;
  action?: ReactNode;
  compact?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className={`flex items-end justify-between gap-3 ${compact ? "min-h-6" : "min-h-7"}`}>
        <span className="flex min-w-0 flex-col">
          <span className={`${compact ? "text-caption" : "text-callout"} font-medium text-text-primary`}>{label}</span>
          {description && <span className="text-caption text-text-muted">{description}</span>}
        </span>
        {action}
      </div>
      {children}
      {hint && <p className="text-caption text-text-muted">{hint}</p>}
    </div>
  );
}
