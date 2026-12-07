import { openUrl } from "@tauri-apps/plugin-opener";
import { useTranslation } from "react-i18next";
import { ExternalLink } from "../icons.ts";
import Button from "../ui/Button";
import { SettingsNotice } from "./SettingsRow";
import { keyFormatCheck } from "./ai-key-format";
import { presetFor } from "./aiPresets";

/**
 * Said the moment a key is pasted that does not look like one from this
 * service (`keyFormatCheck`): what it seems to be, where the right one is
 * made, and the way there. Only a hint — the key is kept and checked anyway.
 */
export default function KeyFormatNotice({
  provider,
  value,
  serviceName,
  offerKeyPage = true,
  className = "",
}: {
  provider: string;
  value: string;
  serviceName: string;
  /** Off where the field already has its own 去拿密钥 beside it. */
  offerKeyPage?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const check = keyFormatCheck(provider, value);
  if (!check) return null;
  const keyPage = offerKeyPage ? presetFor(provider)?.keyPage ?? null : null;
  return (
    <SettingsNotice
      tone="warn"
      className={`flex-wrap sm:flex-nowrap ${className}`}
      action={keyPage ? (
        <Button variant="secondary" size="sm" className="shrink-0" onClick={() => { openUrl(keyPage).catch(() => {}); }}>
          {t("settings.models.getKey")}
          <ExternalLink size={14} />
        </Button>
      ) : undefined}
    >
      <span data-key-format={check.problem} className="block text-caption font-medium text-text-primary">
        {t(`settings.models.keyFormat.${check.problem}`, { service: serviceName })}
      </span>
      <span className="block text-caption text-text-secondary">
        {t(`settings.models.keyFormat.where.${provider}`, { defaultValue: t("settings.models.keyFormat.where.other", { service: serviceName }) })}
      </span>
    </SettingsNotice>
  );
}
