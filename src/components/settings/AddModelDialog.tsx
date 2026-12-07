import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Search } from "../icons.ts";
import Button from "../ui/Button";
import Dialog from "../ui/Dialog";
import Input from "../ui/Input";
import Select from "../ui/Select";
import { serviceName, type AiService } from "./ai-service-view";
import type { AddModelTarget } from "./ai-add-target";
import { modelDisplayName } from "./ai-prices";
import ModelPickList from "./ModelPickList";
import { KeyField, ListStatus } from "./ServiceKeyFields";
import { useModelListing } from "./useModelListing";

/** Where the dialog starts: which service, and words already in the search box. */
export interface AddModelStart {
  serviceKey?: string;
  query?: string;
}

interface AddModelDialogProps {
  open: boolean;
  onClose: () => void;
  services: AiService[];
  initial?: AddModelStart;
  /** Fetch what a service offers; rejects when it cannot be reached or does not list. */
  listModels: (target: AddModelTarget) => Promise<string[]>;
  onAdd: (target: AddModelTarget, modelIds: string[]) => Promise<void>;
}

/**
 * 添加模型: tick more models from a service already set up. Each becomes one
 * entry in the service's list, sharing its key and name. A new service is
 * connected on its own page instead (`ConnectServiceFlow`, 12-07).
 */
export default function AddModelDialog({ open, onClose, services, initial, listModels, onAdd }: AddModelDialogProps) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState(() => (
    initial?.serviceKey && services.some((service) => service.key === initial.serviceKey)
      ? initial.serviceKey
      : services[0]?.key ?? ""
  ));
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState(initial?.query ?? "");
  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState("");
  const [adding, setAdding] = useState(false);

  const service = services.find((each) => each.key === choice);
  const target: AddModelTarget | null = service ? { kind: "existing", service } : null;
  const listing = useModelListing(open && service != null, choice, () => (
    target ? listModels(target) : Promise.reject(new Error("no service"))
  ));
  const unlisted = listing.error?.error_kind === "list_unavailable";
  const already = new Set(service?.profiles.map((profile) => profile.model) ?? []);
  const name = service ? serviceName(service, t) : "";

  const shown = (listing.models ?? []).filter((id) => {
    const needle = query.trim().toLowerCase();
    return !needle || id.toLowerCase().includes(needle) || modelDisplayName(id).toLowerCase().includes(needle);
  });
  const toggle = (id: string) => setPicked((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const addManual = () => {
    const id = manual.trim();
    if (!id) return;
    listing.setModels((current) => (current?.includes(id) ? current : [id, ...(current ?? [])]));
    setPicked((current) => new Set(current).add(id));
    setManual("");
  };
  const count = picked.size;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="md"
      fullScreenOnPhone
      title={t("settings.models.addTitle")}
      dirty={count > 0}
      footer={(
        <>
          <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
          <Button
            variant="primary"
            disabled={count === 0 || !target || adding}
            onClick={() => {
              if (!target) return;
              setAdding(true);
              void onAdd(target, [...picked]).finally(() => setAdding(false));
            }}
          >
            {count > 0 ? t("settings.models.addCount", { count }) : t("settings.models.addNone")}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-4">
        {services.length > 0 && (
          <KeyField label={t("settings.models.service")}>
            <div data-add-model-service="">
              <Select
                value={choice}
                onChange={(value) => {
                  setChoice(value);
                  listing.reset();
                  setPicked(new Set());
                  setManualOpen(false);
                  setQuery("");
                }}
                options={services.map((each) => ({
                  value: each.key,
                  label: serviceName(each, t),
                  description: each.credentials[0]
                    ? t("settings.models.existingDescription", { suffix: each.credentials[0].masked_suffix, count: each.profiles.length })
                    : t("settings.models.existingDescriptionKeyless", { count: each.profiles.length }),
                }))}
                menuMinWidth={320}
              />
            </div>
          </KeyField>
        )}

        <KeyField
          label={t("settings.models.pick")}
          description={listing.models ? t("settings.models.pickHint") : undefined}
          action={listing.models && (listing.models.length > 8 || query) ? (
            <Input
              className="w-[160px]"
              icon={<Search size={14} />}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("settings.models.search")}
            />
          ) : undefined}
        >
          {!listing.models && service && (
            <ListStatus
              listing={listing.listing}
              models={null}
              error={listing.error}
              provider={service.provider}
              baseUrl={service.baseUrl}
              name={name}
              onRetry={listing.retry}
            />
          )}
          {listing.models && (
            <ModelPickList models={shown} picked={picked} already={already} onToggle={toggle} />
          )}
          {manualOpen || unlisted ? (
            <div className="mt-2 flex items-center gap-2">
              <Input
                className="min-w-0 flex-1"
                value={manual}
                onChange={(event) => setManual(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") addManual();
                }}
                placeholder={t("settings.models.manualPlaceholder")}
              />
              <Button variant="secondary" size="sm" disabled={!manual.trim()} onClick={addManual}>
                {t("settings.models.manualAdd")}
              </Button>
            </div>
          ) : listing.models ? (
            <button
              type="button"
              onClick={() => setManualOpen(true)}
              className="mt-1 self-start text-caption text-text-secondary hover:text-text-primary"
            >
              {t("settings.models.manual")}
            </button>
          ) : null}
        </KeyField>
      </div>
    </Dialog>
  );
}
