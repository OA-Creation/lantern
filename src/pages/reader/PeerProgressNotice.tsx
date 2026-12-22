import { useTranslation } from "react-i18next";
import { Presence } from "../../components/presence";
import Toast from "../../components/ui/Toast";
import { RefreshCw, X } from "../../components/icons.ts";
import type { PeerPosition } from "./usePeerProgress";

interface Props {
  peer: PeerPosition | null;
  onJump: () => void;
  onStay: () => void;
}

/**
 * "Another device read on to 42%" with a way there and a way to stay. The
 * same toast row as the update prompt (`UpdateToast`): an accent button for
 * the action, a quiet close for "stay here". It waits for an answer rather
 * than timing out, because the page here is not saved until it gets one.
 */
export default function PeerProgressNotice({ peer, onJump, onStay }: Props) {
  const { t } = useTranslation();
  return (
    <Presence>{peer && (
      <Toast icon={<RefreshCw size={14} className="shrink-0 text-accent-text" />}>
        <span className="flex items-center gap-3">
          <span className="flex-1 whitespace-nowrap">{t("reader.otherDeviceAhead.line", { progress: peer.progress })}</span>
          <button
            type="button"
            onClick={onJump}
            className="h-7 shrink-0 rounded-full bg-accent px-2.5 text-caption font-medium text-on-accent"
          >
            {t("reader.otherDeviceAhead.jump")}
          </button>
          <button
            type="button"
            onClick={onStay}
            aria-label={t("reader.otherDeviceAhead.stay")}
            title={t("reader.otherDeviceAhead.stay")}
            className="tap-44 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-secondary"
          >
            <X size={14} />
          </button>
        </span>
      </Toast>
    )}</Presence>
  );
}
