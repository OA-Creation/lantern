import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, Check, RefreshCw } from "./icons.ts";
import Button from "./ui/Button";
import Spinner from "./ui/Spinner";
import ProgressBar from "./ui/ProgressBar";
import Dialog from "./ui/Dialog";
import BottomSheet from "./ui/BottomSheet";
import GlassCircleButton from "./ui/GlassCircleButton";
import SettingsRow, { SettingsGroup, SettingsNotice } from "./settings/SettingsRow";
import {
  failureKey,
  formatBytes,
  relativeTime,
  useSyncActivity,
  type SyncActivity,
  type SyncPhase,
  type SyncState,
} from "../hooks/useSyncActivity";
import { syncStateSfSymbol } from "../services/native-ios-chrome/nav-bar";

/** Re-render once a minute so "3 分钟前" stays true. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

function channelName(a: SyncActivity, t: (k: string) => string): string {
  if (a.icloud && a.drive) return t("syncActivity.channel.both");
  return a.drive ? t("syncActivity.channel.drive") : t("syncActivity.channel.icloud");
}

/** How far the run has got, 0–1: whole steps done plus the merge's share. */
function runProgress(a: SyncActivity): number | null {
  const s = a.snapshot;
  if (!s || s.state !== "syncing" || !s.phase || s.phases.length === 0) return null;
  const index = s.phases.indexOf(s.phase);
  let inner = 0;
  if (s.phase === "merge" && a.merge && a.merge.total > 0) inner = a.merge.applied / a.merge.total;
  return Math.min(1, (index + inner) / s.phases.length);
}

function StatusIcon({ a, size = 16 }: { a: SyncActivity; size?: 14 | 16 | 20 }) {
  const state = a.snapshot?.state ?? "idle";
  if (state === "syncing") return <Spinner size={size >= 20 ? "lg" : "md"} delay={0} />;
  if (state === "failed") return <AlertCircle size={size} className="text-danger-text" aria-hidden="true" />;
  if (state === "ok") return <Check size={size} className="text-success-text" aria-hidden="true" />;
  return <RefreshCw size={size} aria-hidden="true" />;
}

function statusTitle(a: SyncActivity, t: (k: string) => string): string {
  return t(`syncActivity.state.${a.snapshot?.state ?? "idle"}`);
}

function lastSyncLine(a: SyncActivity, now: number, t: (k: string, v?: Record<string, unknown>) => string): string {
  const at = a.snapshot?.last_ok_ms;
  return at ? t("syncActivity.lastSync", { time: relativeTime(at, now, t) }) : t("syncActivity.never");
}

/** The steps of the run under way (or of the last one). */
function StepList({ a }: { a: SyncActivity }) {
  const { t } = useTranslation();
  const s = a.snapshot;
  if (!s || s.phases.length === 0) return null;
  const current = s.state === "syncing" ? s.phase : null;
  const currentIndex = current ? s.phases.indexOf(current) : s.phases.length;
  const detail = (phase: SyncPhase, done: boolean): string | null => {
    if (phase === "collect" && done) return t("syncActivity.count", { count: s.sent });
    if (phase === "drive" && done) {
      return t("syncActivity.files", { up: s.files_up, down: s.files_down, bytes: formatBytes(s.bytes_up + s.bytes_down) });
    }
    if (phase === "merge" && !done && current === "merge" && a.merge && a.merge.total > 0) {
      return `${a.merge.applied} / ${a.merge.total}`;
    }
    if (phase === "merge" && done) return t("syncActivity.count", { count: s.received });
    return null;
  };
  return (
    <ul className="flex flex-col gap-2">
      {s.phases.map((phase, i) => {
        const failed = s.state === "failed" && ((s.error_channel === "drive" && phase === "drive") || (s.error_channel === "folder" && phase !== "drive" && i === 0));
        const done = !failed && (s.state === "ok" || i < currentIndex);
        const active = phase === current;
        const text = detail(phase, done);
        return (
          <li key={phase} className="flex items-center gap-2.5 text-body">
            <span className="flex size-4 shrink-0 items-center justify-center">
              {active ? (
                <Spinner size="md" delay={0} />
              ) : failed ? (
                <AlertCircle size={14} className="text-danger-text" aria-hidden="true" />
              ) : done ? (
                <Check size={14} className="text-success-text" aria-hidden="true" />
              ) : (
                <span className="size-1.5 rounded-full bg-border" aria-hidden="true" />
              )}
            </span>
            <span className={`flex-1 ${active || done ? "text-text-primary" : "text-text-muted"}`}>
              {t(`syncActivity.phase.${phase}`)}
            </span>
            {text && <span className="text-caption text-text-muted tabular-nums">{text}</span>}
          </li>
        );
      })}
    </ul>
  );
}

/** What the last run did, in a sentence: "发出 4 项改动，收到 12 项". */
function summaryLine(a: SyncActivity, t: (k: string, v?: Record<string, unknown>) => string): string | null {
  const s = a.snapshot;
  if (!s || s.state !== "ok" || s.started_ms == null) return null;
  return t("syncActivity.summary", { sent: s.sent, received: s.received });
}

/** The body of the popover and the phone sheet. */
function SyncActivityBody({ a }: { a: SyncActivity }) {
  const { t } = useTranslation();
  const now = useMinuteClock();
  const s = a.snapshot;
  const progress = runProgress(a);
  const summary = summaryLine(a, t);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2.5">
        <StatusIcon a={a} size={20} />
        <div className="min-w-0 flex-1">
          <p className="text-subhead font-semibold text-text-primary">{statusTitle(a, t)}</p>
          <p className="text-caption text-text-muted">
            {channelName(a, t)} · {lastSyncLine(a, now, t)}
          </p>
        </div>
      </div>
      {s?.state === "syncing" && <ProgressBar value={progress} label={t("syncActivity.state.syncing")} delay={0} className="w-full" />}
      <StepList a={a} />
      {s?.state === "failed" && (
        <p className="text-body text-danger-text">
          {t(failureKey(s.error_code))} {t("syncActivity.safe")}
        </p>
      )}
      {summary && <p className="text-body text-success-text">{summary}</p>}
      {s?.state === "syncing" && a.icloud && <p className="text-caption text-text-muted">{t("syncActivity.icloudNote")}</p>}
    </div>
  );
}

function ActionButton({ a, full = false }: { a: SyncActivity; full?: boolean }) {
  const { t } = useTranslation();
  const syncing = a.snapshot?.state === "syncing";
  return (
    <Button
      variant="secondary"
      size="sm"
      className={full ? "w-full" : undefined}
      onClick={() => void (syncing ? a.stop() : a.syncNow())}
    >
      {syncing ? t("syncActivity.stop") : t("syncActivity.syncNow")}
    </Button>
  );
}

/**
 * The desktop rail's sync button, just above search: the state at a glance,
 * the details and 立即同步 / 停止 in a small dialog.
 */
export function SyncStatusRailButton() {
  const { t } = useTranslation();
  const a = useSyncActivity();
  const [open, setOpen] = useState(false);
  if (!a.icloud && !a.drive) return null;
  const label = `${t("syncActivity.button")} · ${statusTitle(a, t)}`;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={label}
        title={label}
        className="flex h-11 w-[60px] cursor-pointer flex-col items-center justify-center gap-1 rounded-item text-micro text-text-secondary transition-colors duration-[var(--motion-instant)] hover:bg-bg-surface/70 hover:text-text-primary"
      >
        <StatusIcon a={a} size={20} />
        <span>{t("syncActivity.short")}</span>
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        size="sm"
        title={t("syncActivity.button")}
        hideTitle
        footer={<ActionButton a={a} />}
      >
        <SyncActivityBody a={a} />
      </Dialog>
    </>
  );
}

export interface SyncButtonState {
  visible: boolean;
  state: SyncState;
  sfSymbol: string;
  badgeDot: boolean;
  label: string;
  activity: SyncActivity;
}

/** Shared sync-button state for Web glass buttons and iOS native top chrome. */
export function useSyncButtonState(): SyncButtonState {
  const { t } = useTranslation();
  const activity = useSyncActivity();
  const state: SyncState = activity.snapshot?.state ?? "idle";
  return {
    visible: activity.icloud || activity.drive,
    state,
    sfSymbol: syncStateSfSymbol(state),
    badgeDot: state === "failed",
    label: `${t("syncActivity.button")} · ${statusTitle(activity, t)}`,
    activity,
  };
}

/** Shared bottom sheet showing sync progress & actions on phone/iOS. */
export function SyncStatusSheet({
  activity,
  open,
  onClose,
}: {
  activity: SyncActivity;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <BottomSheet open={open} onClose={onClose} title={t("syncActivity.button")}>
      <div className="flex flex-col gap-5 px-5 pb-[calc(var(--spacing-safe-bottom)+1rem)]">
        <SyncActivityBody a={activity} />
        <ActionButton a={activity} full />
      </div>
    </BottomSheet>
  );
}

/** The phone shelf's round button (top right) and its bottom sheet. */
export function SyncStatusCircleButton() {
  const sync = useSyncButtonState();
  const [open, setOpen] = useState(false);
  if (!sync.visible) return null;
  return (
    <>
      <GlassCircleButton
        data-haptic="light"
        onClick={() => setOpen(true)}
        label={sync.label}
        icon={<StatusIcon a={sync.activity} size={20} />}
      />
      <SyncStatusSheet activity={sync.activity} open={open} onClose={() => setOpen(false)} />
    </>
  );
}

/**
 * Settings → 同步 → 同步状态: the overall state with the one 立即同步, what
 * the last run sent and received, and a line per channel.
 */
export function SyncStatusSettingsBlock() {
  const { t } = useTranslation();
  const a = useSyncActivity();
  const now = useMinuteClock();
  if (!a.icloud && !a.drive) return null;
  const s = a.snapshot;
  const summary = summaryLine(a, t);
  const channelHint = (line: { last_ok_ms: number | null; error_code: string | null }, extra?: string): ReactNode => {
    if (line.error_code) return t(failureKey(line.error_code));
    if (!line.last_ok_ms) return t("syncActivity.never");
    const base = t("syncActivity.channelOk", { time: relativeTime(line.last_ok_ms, now, t) });
    return extra ? `${base} · ${extra}` : base;
  };
  return (
    <SettingsGroup label={t("syncActivity.groupLabel")} className="mt-6">
      <SettingsRow
        title={
          <span className="inline-flex items-center gap-1.5">
            <StatusIcon a={a} size={14} />
            {statusTitle(a, t)}
          </span>
        }
        hint={lastSyncLine(a, now, t)}
        control={<ActionButton a={a} />}
      >
        {(s?.state === "syncing" || s?.state === "failed" || summary) && (
          <div className="settings-row-extra flex flex-col gap-3 pt-2">
            {s?.state === "syncing" && <StepList a={a} />}
            {s?.state === "failed" && (
              <SettingsNotice tone="danger">
                {t(failureKey(s.error_code))} {t("syncActivity.safe")}
              </SettingsNotice>
            )}
            {summary && <SettingsNotice tone="ok">{summary}</SettingsNotice>}
          </div>
        )}
      </SettingsRow>
      {a.icloud && s && <SettingsRow title={t("syncActivity.channel.icloud")} hint={channelHint(s.folder)} />}
      {a.drive && s && (
        <SettingsRow
          title={t("syncActivity.channel.drive")}
          hint={channelHint(
            s.drive,
            s.drive.bytes_up + s.drive.bytes_down > 0
              ? `↑${formatBytes(s.drive.bytes_up)} ↓${formatBytes(s.drive.bytes_down)}`
              : undefined,
          )}
        />
      )}
    </SettingsGroup>
  );
}
