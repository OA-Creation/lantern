import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { takeSettingsFocus } from "../../utils/settingsFocus";
import DisclosureSummary from "../ui/Disclosure";
import Select from "../ui/Select";
import Row, { SettingsGroup } from "./SettingsRow";
import type { AiProfile } from "./ai-profile";
import { serviceName, type AiService } from "./ai-service-view";
import LunaNotice from "./LunaNotice";
import { isLuna } from "./luna-notice";
import {
  DISCUSSION_TURN,
  LOOKUP,
  cheapestModel,
  estimateYuan,
  formatYuan,
  modelDisplayName,
} from "./ai-prices";
import { modelFullName } from "./ai-names";
import { AI_ROLES, ROLE_ESTIMATE, ROLE_SETTING_KEY, type AiRole } from "./ai-roles";
import { roleRoute, type RoleState } from "./role-route";
import { ROW_CONTROL_WIDTH } from "./types";

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * Local-only marker set once the reader explicitly edits a role dropdown.
 * While unset, adding or enabling models automatically keeps the roles ready
 * using the same cheap-vs-strong heuristic as onboarding (`step-ai-roles.ts`).
 */
export const AI_ROLES_MANUAL_KEY = "ai_roles_manual";

export interface RoleProfileLike {
  id: string;
  model: string;
  priority: number;
}

/**
 * Recommended role assignment across currently usable models, mirroring
 * onboarding's `defaultRoles` / `roleSettings`:
 * - 1 model: handles everything (`lookup` empty so it follows `discussion`).
 * - 2+ models: cheapest handles `lookup` and `background`; dearest of the rest
 *   handles `discussion`.
 */
export function recommendedRoleAssignment<P extends RoleProfileLike>(
  usable: readonly P[],
): { discussion: string; lookup: string; background: string } | null {
  if (usable.length === 0) return null;
  const ordered = [...usable].sort((left, right) => left.priority - right.priority);
  if (ordered.length === 1) {
    const only = ordered[0].id;
    return { discussion: only, lookup: "", background: only };
  }
  const cheapModel = cheapestModel(ordered.map((profile) => profile.model), LOOKUP);
  const cheap = (cheapModel ? ordered.find((profile) => profile.model === cheapModel) : undefined) ?? ordered[0];
  const rest = ordered.filter((profile) => profile.id !== cheap.id);
  let discussion = rest[0];
  let dearest = estimateYuan(discussion.model, DISCUSSION_TURN, 1) ?? -Infinity;
  for (const candidate of rest.slice(1)) {
    const yuan = estimateYuan(candidate.model, DISCUSSION_TURN, 1) ?? -Infinity;
    if (yuan > dearest) {
      discussion = candidate;
      dearest = yuan;
    }
  }
  return { discussion: discussion.id, lookup: cheap.id, background: cheap.id };
}

/**
 * Compute minimal role setting writes after models are added or enabled.
 * Respects manual choices (`ai_roles_manual === "true"` or an existing valid
 * multi-model split) and `ai_background_card_dismissed === "true"`.
 */
export function autoAssignRoleUpdates<P extends RoleProfileLike>({
  profiles,
  usable,
  settings,
}: {
  profiles: readonly P[];
  usable: readonly P[];
  settings: Record<string, string | undefined>;
}): Record<string, string> {
  const recommended = recommendedRoleAssignment(usable);
  if (!recommended) return {};
  const route = roleRoute({ profiles, usable, settings });
  const manual = settings[AI_ROLES_MANUAL_KEY] === "true";
  const backgroundDismissed = settings.ai_background_card_dismissed === "true";
  const curDisc = route.discussion.chosenId;
  const curLookup = route.lookup.chosenId;
  const curBg = route.background.chosenId;
  const hasCustomMultiModelSplit = !manual
    && route.discussion.usable
    && route.lookup.usable
    && route.background.usable
    && Boolean(curDisc && curBg && (curDisc !== curBg || (curLookup && curLookup !== curDisc)));
  const locked = manual || hasCustomMultiModelSplit;
  const updates: Record<string, string> = {};

  if (!locked) {
    if (curDisc !== recommended.discussion) updates[ROLE_SETTING_KEY.discussion] = recommended.discussion;
    if (curLookup !== recommended.lookup) updates[ROLE_SETTING_KEY.lookup] = recommended.lookup;
    if (!backgroundDismissed && curBg !== recommended.background) {
      updates[ROLE_SETTING_KEY.background] = recommended.background;
    }
    return updates;
  }

  // Locked: keep valid user choices, only repair empty or deleted references.
  if (!curDisc || !route.discussion.chosen) {
    if (curDisc !== recommended.discussion) updates[ROLE_SETTING_KEY.discussion] = recommended.discussion;
  }
  if (curLookup && !route.lookup.chosen) {
    updates[ROLE_SETTING_KEY.lookup] = recommended.lookup;
  }
  if ((!curBg && !backgroundDismissed) || (curBg && !route.background.chosen)) {
    if (curBg !== recommended.background) updates[ROLE_SETTING_KEY.background] = recommended.background;
  }
  return updates;
}

/** True when any role points at a deleted or unusable model and should expand for repair. */
export function hasRoleNeedingAttention<P extends { id: string; priority: number }>(
  route: Record<AiRole, RoleState<P>>,
): boolean {
  return AI_ROLES.some((role) => Boolean(route[role].chosenId && !route[role].usable));
}

interface AiRoleRowsProps {
  services: AiService[];
  /** Every model, usable here or not. */
  profiles: AiProfile[];
  /** Models this device can send a request to (on, set up, with a key). */
  usable: AiProfile[];
  settings: Record<string, string | undefined>;
  onChoose: (settingKey: string, profileId: string) => void;
  /** Open 添加模型 looking for Luna. */
  onAddLuna: () => void;
}

/**
 * 各项用哪个模型: 讨论, 查词和解释, 后台整理 — collapsed by default once
 * auto-assigned so a single-key setup stays uncluttered, and auto-expanded
 * whenever a role points at an unusable/deleted model or is deep-linked.
 */
export default function AiRoleRows({ services, profiles, usable, settings, onChoose, onAddLuna }: AiRoleRowsProps) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.language || "").toLowerCase().startsWith("zh");
  const serviceOf = new Map(services.flatMap((service) => service.profiles.map((profile) => [profile.id, service] as const)));
  const nameCounts = new Map<string, number>();
  for (const profile of usable) {
    const name = modelDisplayName(profile.model);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  /** The model's own name, with its service where two services offer the same model. */
  const shortName = (profile: AiProfile) => {
    const name = modelDisplayName(profile.model);
    const service = serviceOf.get(profile.id);
    return (nameCounts.get(name) ?? 0) > 1 && service ? `${name} · ${serviceName(service, t)}` : name;
  };
  const fullName = (profile: AiProfile) => {
    const service = serviceOf.get(profile.id);
    return service ? modelFullName(serviceName(service, t), profile.model) : modelDisplayName(profile.model);
  };
  const route = roleRoute({ profiles, usable, settings });
  const needsAttention = hasRoleNeedingAttention(route);
  const [open, setOpen] = useState(() => needsAttention);

  useEffect(() => {
    if (needsAttention) setOpen(true);
  }, [needsAttention]);

  // 「去换」 on the lookup card sends the reader here, to 查词和解释.
  useEffect(() => {
    if (!takeSettingsFocus("ai-role-lookup")) return;
    setOpen(true);
    const timer = window.setTimeout(() => {
      document.getElementById("ai-role-lookup")?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 150);
    return () => window.clearTimeout(timer);
  }, []);

  const background = route.background.chosen;
  const luna = usable.find((profile) => isLuna(profile.model));
  const isManual = settings[AI_ROLES_MANUAL_KEY] === "true";

  const summaryTitle = needsAttention
    ? (isZh ? "模型角色需要调整 · 点击修复" : "Model roles need attention · Click to fix")
    : isManual
      ? (isZh ? `${t("settings.models.groupRoles")} · 点击自定义` : `${t("settings.models.groupRoles")} · Customize`)
      : (isZh ? "已自动分配模型角色 · 点击自定义" : "Model roles auto-assigned · Click to customize");

  const summaryMeta = buildRoleSummaryMeta(route, shortName, t);

  return (
    <section className="settings-group" data-ai-roles-disclosure="">
      <details
        className="group"
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <DisclosureSummary className="settings-block w-full gap-2 px-4 py-3 text-body text-text-primary transition-colors hover:bg-bg-input">
          <span className="min-w-0 flex-1 text-left">
            <span className={`block font-medium ${needsAttention ? "text-danger-text" : "text-text-primary"}`}>
              {summaryTitle}
            </span>
            {summaryMeta && (
              <span className="mt-0.5 block truncate text-caption text-text-muted">
                {summaryMeta}
              </span>
            )}
          </span>
        </DisclosureSummary>

        <div className="mt-2">
          <SettingsGroup label={t("settings.models.groupRoles")} footnote={t("settings.models.priceFootnote")}>
            <LunaNotice
              background={background && route.background.usable ? background : null}
              settings={settings}
              hasLuna={luna != null}
              onUseLuna={() => luna && onChoose(ROLE_SETTING_KEY.background, luna.id)}
              onAddLuna={onAddLuna}
              onSave={onChoose}
            />
            {AI_ROLES.map((role) => {
              const key = ROLE_SETTING_KEY[role];
              const value = settings[key] ?? "";
              const state = route[role];
              const options = [
                ...(role === "discussion" && !value
                  ? [{
                      value: "",
                      label: state.first
                        ? t("settings.models.listOrderNow", { name: shortName(state.first) })
                        : t("settings.models.listOrder"),
                    }]
                  : []),
                ...(role === "lookup" ? [{ value: "", label: t("settings.models.followDiscussion") }] : []),
                ...usable.map((profile) => ({
                  value: profile.id,
                  label: shortName(profile),
                  description: priceText(role, profile.model, t) ?? undefined,
                })),
                // What is chosen stays visible even where this device cannot use it.
                ...(value && !usable.some((profile) => profile.id === value)
                  ? [{
                      value,
                      label: state.chosen
                        ? t("settings.models.unusableOption", { name: shortName(state.chosen) })
                        : t("settings.ai.profileGone"),
                    }]
                  : []),
              ];
              return (
                <Row
                  key={role}
                  id={`ai-role-${role}`}
                  title={t(`settings.models.roles.${role}`)}
                  hint={roleHint(role, state, fullName, t)}
                  control={(
                    <Select
                      className={ROW_CONTROL_WIDTH}
                      value={value}
                      onChange={(next) => onChoose(key, next)}
                      options={options}
                      placeholder={role === "background" ? t("settings.models.notChosen") : t("settings.models.choose")}
                      menuMinWidth={300}
                    />
                  )}
                />
              );
            })}
          </SettingsGroup>
        </div>
      </details>
    </section>
  );
}

function buildRoleSummaryMeta(
  route: Record<AiRole, RoleState<AiProfile>>,
  shortName: (profile: AiProfile) => string,
  t: Translate,
): string | null {
  const disc = route.discussion.first;
  const lookup = route.lookup.first;
  const bg = route.background.first;
  if (!disc && !lookup && !bg) return null;
  if (disc && (!lookup || lookup.id === disc.id) && (!bg || bg.id === disc.id)) {
    return shortName(disc);
  }
  const parts: string[] = [];
  if (disc) parts.push(`${t("settings.models.roleTag.discussion")} ${shortName(disc)}`);
  if (lookup && bg && lookup.id === bg.id && lookup.id !== disc?.id) {
    parts.push(`${t("settings.models.roleTag.lookup")}/${t("settings.models.roleTag.background")} ${shortName(lookup)}`);
  } else {
    if (lookup && lookup.id !== disc?.id) parts.push(`${t("settings.models.roleTag.lookup")} ${shortName(lookup)}`);
    if (bg && bg.id !== disc?.id) parts.push(`${t("settings.models.roleTag.background")} ${shortName(bg)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** 「按官方价，100 次讨论约 0.6 元」 for this role's unit of work, or `null` for a model Lantern cannot price. */
function priceText(role: AiRole, modelId: string, t: Translate): string | null {
  const { use, times } = ROLE_ESTIMATE[role];
  const yuan = estimateYuan(modelId, use, times);
  return yuan == null ? null : t(`settings.models.rolePrice.${role}`, { yuan: formatYuan(yuan) });
}

function roleHint(
  role: AiRole,
  state: RoleState<AiProfile>,
  fullName: (profile: AiProfile) => string,
  t: Translate,
): string {
  if (state.chosenId && !state.usable) {
    const name = state.chosen ? fullName(state.chosen) : t("settings.models.deletedModel");
    if (role === "background") return t("settings.models.unusableHereBackground", { name });
    return state.first
      ? t("settings.models.unusableHereFallback", { name, next: fullName(state.first) })
      : t("settings.models.unusableHereNone", { name });
  }
  if (role === "background" && !state.first) return t("settings.models.roleHintNone.background");
  const yuan = state.first ? estimateYuan(state.first.model, ROLE_ESTIMATE[role].use, ROLE_ESTIMATE[role].times) : null;
  return yuan == null
    ? t(`settings.models.roleHintPlain.${role}`)
    : t(`settings.models.roleHint.${role}`, { yuan: formatYuan(yuan) });
}
