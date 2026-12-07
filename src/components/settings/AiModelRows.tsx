import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, GripVertical } from "../icons.ts";
import SortableList, { type SortableHandleProps } from "../ui/SortableList";
import Tag from "../ui/Tag";
import type { AiProfile } from "./ai-profile";
import { estimateYuan, formatYuan, knownModel, modelDisplayName } from "./ai-prices";
import { ROLE_ESTIMATE, type AiRole } from "./ai-roles";

/** The grip a row is dragged by; an empty spacer of the same width where it cannot move. */
export function Grip({ handle, label }: { handle?: SortableHandleProps; label: string }) {
  if (!handle) return <span aria-hidden="true" className="size-6 shrink-0 touch:size-9" />;
  return (
    <span
      {...handle}
      aria-label={label}
      title={label}
      className="flex size-6 shrink-0 cursor-grab items-center justify-center text-text-muted active:cursor-grabbing touch:size-9"
    >
      <GripVertical size={14} />
    </span>
  );
}

interface AiModelRowsProps {
  profiles: AiProfile[];
  rolesOf: (profileId: string) => AiRole[];
  onOpen: (profileId: string) => void;
  /** How the model's last check went, in a few words (可用 · 0.8 秒, 正在检查…). */
  checkFact?: (profile: AiProfile) => string | null;
  /** A failed check's full result, under the row (`ConnectionResult`). */
  renderResult?: (profile: AiProfile) => ReactNode;
  /** What the service's list says about the model (gone, going, renamed). */
  renderNotice?: (profile: AiProfile) => ReactNode;
  /** The models in their new calling order. Absent, nothing can be dragged. */
  onReorder?: (profiles: AiProfile[]) => void;
  dragDisabled?: boolean;
}

/**
 * A service's models, on its page: name, rough price, how its last check went
 * and the jobs it is chosen for. Tap one for its own page. Top to bottom is
 * the order Lantern tries them in when one fails.
 */
export default function AiModelRows({
  profiles,
  rolesOf,
  onOpen,
  checkFact,
  renderResult,
  renderNotice,
  onReorder,
  dragDisabled = false,
}: AiModelRowsProps) {
  const { t } = useTranslation();
  const canDrag = onReorder != null && !dragDisabled && profiles.length > 1;
  return (
    <div className="settings-block" data-ai-models="">
      <SortableList
        items={profiles}
        getId={(profile) => profile.id}
        onReorder={(next) => onReorder?.(next)}
        disabled={!canDrag}
        className="divide-y divide-border-light"
        renderItem={(profile, _index, { handleProps }) => {
          const known = knownModel(profile.model);
          const name = profile.model ? modelDisplayName(profile.model) : t("settings.ai.modelNotSet");
          const yuan = estimateYuan(profile.model, ROLE_ESTIMATE.discussion.use, ROLE_ESTIMATE.discussion.times);
          const roles = rolesOf(profile.id);
          const facts = [
            !profile.enabled ? t("settings.models.modelOff") : null,
            checkFact?.(profile) ?? null,
            // The id only where the name shown is not already it.
            yuan != null ? t("settings.models.priceDiscussion", { yuan: formatYuan(yuan) }) : known || name === profile.model ? null : profile.model,
            profile.reasoning_effort
              ? t("settings.models.effort", { level: t(`settings.models.effortLevel.${profile.reasoning_effort}`, { defaultValue: profile.reasoning_effort }) })
              : null,
          ].filter(Boolean);
          const notice = renderNotice?.(profile) ?? null;
          const result = renderResult?.(profile) ?? null;
          return (
            <div data-ai-model={profile.id}>
              <div className={`flex min-h-[52px] items-center gap-2 px-3 py-2 touch:min-h-[60px] ${profile.enabled ? "" : "opacity-60"}`}>
                <Grip handle={canDrag ? handleProps : undefined} label={t("settings.models.reorderModel", { name })} />
                <button type="button" onClick={() => onOpen(profile.id)} className="flex min-w-0 flex-1 flex-col items-start text-left">
                  <span className="max-w-full truncate text-body text-text-primary touch:text-callout">{name}</span>
                  {facts.length > 0 && (
                    <span className="max-w-full truncate text-caption text-text-muted">{facts.join(" · ")}</span>
                  )}
                </button>
                {roles.length > 0 && (
                  <span className="flex shrink-0 items-center gap-1">
                    {roles.map((role) => (
                      <Tag key={role}>{t(`settings.models.roleTag.${role}`)}</Tag>
                    ))}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => onOpen(profile.id)}
                  aria-label={t("settings.models.manageModel", { name })}
                  className="flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary touch:size-11"
                >
                  <ChevronRight size={16} />
                </button>
              </div>
              {notice && <div className="px-4 pb-3 pl-11 touch:pl-4">{notice}</div>}
              {result && <div className="px-4 pb-3 pl-11 touch:pl-4" data-ai-model-result={profile.id}>{result}</div>}
            </div>
          );
        }}
      />
    </div>
  );
}
