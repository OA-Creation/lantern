import { useEffect, useLayoutEffect, useRef } from "react";
import Button from "../ui/Button";
import Dialog from "../ui/Dialog";
import { usePresenceState } from "../presence";
import {
  buildConfirmAlertPayload,
  dispatchConfirmAlertResult,
  presentNativeAlert,
  shouldUseNativeMenus,
} from "../../services/native-ios-chrome/menus";

interface ConfirmDialogProps {
  title: string;
  description?: string;
  primaryLabel: string;
  primaryDisabled?: boolean;
  /** The primary destroys something: it is red. */
  danger?: boolean;
  onPrimary: () => void;
  secondaryLabel: string;
  onSecondary: () => void;
  tertiaryLabel?: string;
  onTertiary?: () => void;
}

/** A small yes/no question: the `sm` dialog with up to three buttons. */
export default function ConfirmDialog({
  title,
  description,
  primaryLabel,
  primaryDisabled = false,
  danger = false,
  onPrimary,
  secondaryLabel,
  onSecondary,
  tertiaryLabel,
  onTertiary,
}: ConfirmDialogProps) {
  const continueEditing = onTertiary ?? onSecondary;
  const presenceState = usePresenceState();
  const useNativeAlert = shouldUseNativeMenus() && !primaryDisabled;
  const hasTertiary = Boolean(tertiaryLabel && onTertiary);

  const handlersRef = useRef({ onPrimary, onSecondary, onTertiary });
  useLayoutEffect(() => {
    handlersRef.current = { onPrimary, onSecondary, onTertiary };
  });

  useEffect(() => {
    if (!useNativeAlert || presenceState === "closing") return;
    let disposed = false;

    const payload = buildConfirmAlertPayload({
      title,
      description,
      primaryLabel,
      danger,
      secondaryLabel,
      tertiaryLabel: hasTertiary ? tertiaryLabel : undefined,
    });

    void presentNativeAlert(payload).then((result) => {
      if (disposed) return;
      dispatchConfirmAlertResult(result.actionId, handlersRef.current);
    });

    return () => {
      disposed = true;
    };
  }, [
    useNativeAlert,
    presenceState,
    title,
    description,
    primaryLabel,
    danger,
    secondaryLabel,
    tertiaryLabel,
    hasTertiary,
  ]);

  if (useNativeAlert) return null;

  return (
    <Dialog
      size="sm"
      title={title}
      description={description}
      onClose={continueEditing}
      footer={(
        <>
          {tertiaryLabel && onTertiary && (
            <Button variant="ghost" size="sm" onClick={onTertiary}>{tertiaryLabel}</Button>
          )}
          <Button variant="secondary" size="sm" onClick={onSecondary}>{secondaryLabel}</Button>
          <Button variant={danger ? "danger" : "primary"} size="sm" disabled={primaryDisabled} onClick={onPrimary}>{primaryLabel}</Button>
        </>
      )}
    />
  );
}
