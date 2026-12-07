import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, ExternalLink, Plus } from "../icons.ts";
import Button from "../ui/Button";
import SortableList from "../ui/SortableList";
import Spinner from "../ui/Spinner";
import { serviceHost } from "./ai-services";
import {
  foundAtLabel,
  serviceName,
  serviceProblem,
  serviceProblemFoundAt,
  type AiService,
  type ServiceProblem,
} from "./ai-service-view";
import { presetFor } from "./aiPresets";
import { Grip } from "./AiModelRows";

/** Problems a top-up may end: no credit, or an account held at its spending limit. */
const TOP_UP_PROBLEMS = new Set<ServiceProblem>(["quota", "stillBusy"]);

/** How a service is doing, as its row's light and line. */
export interface ServiceStatus {
  tone: "ok" | "warn" | "danger" | "neutral";
  text: string;
}

interface AiServiceRowsProps {
  services: AiService[];
  /** What the row's light and second line say (`serviceStatus` in AiSettings). */
  statusOf: (service: AiService) => ServiceStatus;
  onOpen: (key: string) => void;
  onAdd: () => void;
  topUpUrl: (service: AiService) => string | null;
  onTopUp: (service: AiService, url: string) => void;
  onRecheck?: (service: AiService) => void;
  recheckingKey?: string | null;
  /** The services in their new calling order. Absent, nothing can be dragged. */
  onReorder?: (services: AiService[]) => void;
  dragDisabled?: boolean;
}

/**
 * AI 服务 (12-07, 2 号 structure): the first layer. One row per service — its
 * name, a light and one line on how it is doing, the one button a problem
 * calls for — and a last row to connect another. Tap a row to open the
 * service's own page. Top to bottom is the order Lantern falls back in.
 */
export default function AiServiceRows({
  services,
  statusOf,
  onOpen,
  onAdd,
  topUpUrl,
  onTopUp,
  onRecheck,
  recheckingKey = null,
  onReorder,
  dragDisabled = false,
}: AiServiceRowsProps) {
  const { t, i18n } = useTranslation();
  const [today] = useState(() => Date.now());
  const canDrag = onReorder != null && !dragDisabled && services.length > 1;
  return (
    <div className="settings-block" data-ai-services="">
      <SortableList
        items={services}
        getId={(service) => service.key}
        onReorder={(next) => onReorder?.(next)}
        disabled={!canDrag}
        className="flex flex-col divide-y divide-border-light"
        renderItem={(service, _index, { handleProps }) => {
          const name = serviceName(service, t);
          const ownHost = serviceHost(service.baseUrl);
          const preset = presetFor(service.provider);
          const host = service.provider === "custom"
            ? (name === ownHost ? "" : ownHost)
            : preset?.baseUrl && ownHost && ownHost !== serviceHost(preset.baseUrl) ? ownHost : "";
          const status = statusOf(service);
          const problem = serviceProblem(service);
          const topUp = TOP_UP_PROBLEMS.has(problem) ? topUpUrl(service) : null;
          const foundAt = serviceProblemFoundAt(service, problem);
          const rechecking = recheckingKey === service.key;
          return (
            <div data-ai-service={service.key} className="flex min-h-[56px] flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 touch:min-h-[64px]">
              <Grip handle={canDrag ? handleProps : undefined} label={t("settings.models.reorderService", { name })} />
              <button
                type="button"
                onClick={() => onOpen(service.key)}
                className="flex min-w-0 flex-1 flex-col items-start text-left"
              >
                <span className="flex min-w-0 max-w-full items-baseline gap-2">
                  <span className="truncate text-body font-semibold text-text-primary touch:text-callout">{name}</span>
                  {host && <span className="truncate text-caption text-text-muted">{host}</span>}
                </span>
                <span className="flex min-w-0 max-w-full items-center gap-1.5 text-caption text-text-muted">
                  <span aria-hidden="true" className="settings-status-dot" data-tone={status.tone} />
                  <span className={`truncate ${status.tone === "danger" ? "font-medium text-danger-text" : status.tone === "warn" ? "font-medium text-accent-text" : ""}`}>
                    {status.text}
                    {foundAt != null && ` · ${t("settings.models.problemFound", { when: foundAtLabel(foundAt, today, i18n.language) })}`}
                  </span>
                </span>
              </button>
              {(topUp || (foundAt != null && onRecheck)) && (
                <div className="flex shrink-0 items-center gap-1 max-md:order-last max-md:basis-full max-md:pl-8">
                  {topUp && (
                    <Button variant="ghost" size="sm" onClick={() => onTopUp(service, topUp)}>
                      {t(problem === "stillBusy" ? "ai.failure.action.look" : "settings.models.topUp")}
                      <ExternalLink size={14} />
                    </Button>
                  )}
                  {foundAt != null && onRecheck && (
                    <Button variant="ghost" size="sm" disabled={rechecking} onClick={() => onRecheck(service)}>
                      {rechecking && <Spinner size="md" />}
                      {t("settings.models.recheck")}
                    </Button>
                  )}
                </div>
              )}
              <button
                type="button"
                onClick={() => onOpen(service.key)}
                aria-label={t("settings.models.manageService", { name })}
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary touch:size-11"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          );
        }}
      />
      <button
        type="button"
        onClick={onAdd}
        data-ai-add-service=""
        className={`flex min-h-[48px] w-full items-center gap-2 px-3 text-left text-body font-medium text-accent-text hover:bg-bg-input touch:min-h-[56px] ${services.length > 0 ? "border-t border-border-light" : ""}`}
      >
        <span className="flex size-6 shrink-0 items-center justify-center touch:size-9"><Plus size={16} /></span>
        {t("settings.models.addService")}
      </button>
    </div>
  );
}
