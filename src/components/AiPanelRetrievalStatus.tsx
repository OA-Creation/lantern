import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import { useSettings } from "../hooks/useSettings";
import { openAiSettings } from "../utils/openAiSettings";
import type { IndexProgress } from "./index-state";
import { contextLinesEnabled } from "./settings/context-lines";
import {
  deriveIndexOptimizeProgress,
  profilesNeedingCredentialCheck,
  shouldNudgeBackgroundModel,
  type ContextLineCredentialCandidate,
  type ContextLineProfileCandidate,
} from "./settings/auto-analysis-cost";
import ProgressBar from "./ui/ProgressBar";

interface AiPanelRetrievalStatusProps {
  active: boolean;
  bookId?: string;
  onOpenIndex: () => void;
}

/**
 * Slim status strip inside the AI discussion panel:
 * 1. P3 background search-index optimization progress (`ai-index-progress-{bookId}`
 *    for `context` / `embed` phases), clickable to open the index manager.
 * 2. P2 light nudge when the reader only has cloud AI profiles configured and
 *    has not chosen a background model yet (never falls back to the main chat
 *    model silently).
 *
 * Returns `null` when neither applies so it takes zero space and never crowds
 * the message stream.
 */
export default function AiPanelRetrievalStatus({
  active,
  bookId,
  onOpenIndex,
}: AiPanelRetrievalStatusProps) {
  const { t } = useTranslation();
  const { settings, loading: settingsLoading } = useSettings();
  const [profiles, setProfiles] = useState<ContextLineProfileCandidate[] | null>(null);
  const [credentials, setCredentials] = useState<ContextLineCredentialCandidate[]>([]);
  const [indexProgress, setIndexProgress] = useState<IndexProgress | null>(null);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    void (async () => {
      try {
        const list = await invoke<ContextLineProfileCandidate[]>("ai_list_profiles");
        const toCheck = profilesNeedingCredentialCheck(list);
        const credLists = toCheck.length > 0
          ? await Promise.all(
              toCheck.map((profile) =>
                invoke<ContextLineCredentialCandidate[]>("ai_list_credentials", { profileId: profile.id })
                  .catch(() => [] as ContextLineCredentialCandidate[]),
              ),
            )
          : [];
        if (!disposed) {
          setCredentials(credLists.flat());
          setProfiles(list);
        }
      } catch {
        if (!disposed) {
          setCredentials([]);
          setProfiles([]);
        }
      }
    })();
    return () => {
      disposed = true;
    };
  }, [active, settings.ai_background_profile_id]);

  useEffect(() => {
    setIndexProgress(null);
    if (!bookId) return;
    let disposed = false;
    let stop: UnlistenFn | undefined;
    listen<IndexProgress>(`ai-index-progress-${bookId}`, (event) => {
      if (disposed) return;
      const next = event.payload;
      setIndexProgress(next.state === "running" ? next : null);
    })
      .then((unlisten) => {
        if (disposed) unlisten();
        else stop = unlisten;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      stop?.();
    };
  }, [bookId]);

  const indexOptimize = deriveIndexOptimizeProgress(indexProgress);
  const showBackgroundNudge = !settingsLoading && shouldNudgeBackgroundModel({
    profiles,
    backgroundProfileId: settings.ai_background_profile_id,
    contextLinesEnabled: contextLinesEnabled(settings),
    credentials,
  });

  if (!indexOptimize && !showBackgroundNudge) return null;

  return (
    <div className="flex shrink-0 flex-col gap-1.5 px-4 pb-1.5">
      {indexOptimize && (
        <div role="status" data-ai-index-progress={indexOptimize.phase}>
          <button
            type="button"
            onClick={onOpenIndex}
            className="w-full cursor-pointer text-left text-caption text-text-muted transition-colors hover:text-text-secondary"
          >
            <span className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate">
                {t("ai.indexOptimizing", { phase: t(`indexManager.phase.${indexOptimize.phase}`) })}
              </span>
              {indexOptimize.total > 0 && (
                <span className="shrink-0 tabular-nums">
                  {indexOptimize.done}/{indexOptimize.total}
                </span>
              )}
            </span>
            <ProgressBar
              className="mt-1 w-full"
              value={indexOptimize.fraction}
              label={t("ai.indexOptimizing", { phase: t(`indexManager.phase.${indexOptimize.phase}`) })}
            />
          </button>
        </div>
      )}
      {showBackgroundNudge && (
        <p
          role="status"
          data-ai-background-nudge=""
          className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-caption text-text-muted"
        >
          <span className="min-w-0">{t("ai.backgroundModelNudge")}</span>
          <button
            type="button"
            onClick={() => void openAiSettings()}
            className="shrink-0 cursor-pointer font-medium text-accent-text hover:opacity-75"
          >
            {t("ai.backgroundModelNudgeAction")}
          </button>
        </p>
      )}
    </div>
  );
}
