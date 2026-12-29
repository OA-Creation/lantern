import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Input from "../ui/Input";
import SettingsRow, { SettingsGroup, SettingsNotice } from "./SettingsRow";
import { useUnsavedForm } from "./unsaved-forms";
import { ROW_CONTROL_WIDTH } from "./types";
import { cleanText } from "../../utils/cleanInput";
import { isPlainHttp, libraryDriveErrorKey, type LibraryDriveAccount } from "../library-drive";

/**
 * 网盘书库: the WebDAV address books are added from. Apart from 网盘同步 in
 * everything: its own account, and Lantern only reads there. Once connected,
 * 添一本书 also offers the drive.
 */
export default function LibraryDriveSettings() {
  const { t } = useTranslation();
  /** `undefined` until the first answer, `null` when not connected. */
  const [account, setAccount] = useState<LibraryDriveAccount | null | undefined>(undefined);
  const [connecting, setConnecting] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [serverUrl, setServerUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const refresh = useCallback(async () => {
    try {
      setAccount(await invoke<LibraryDriveAccount | null>("library_drive_status"));
    } catch (error) {
      setAccount(null);
      setErrorKey(libraryDriveErrorKey(String(error)));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const address = cleanText(serverUrl);
  const plainHttp = isPlainHttp(address);

  const clearForm = () => {
    setServerUrl("");
    setUsername("");
    setPassword("");
  };

  const connect = async () => {
    setConnecting(true);
    setErrorKey(null);
    try {
      await invoke("library_drive_connect", {
        serverUrl: address,
        username: cleanText(username),
        password: cleanText(password),
        // The warning is on screen whenever this is true, above the button.
        plainHttpAccepted: plainHttp,
      });
      clearForm();
      await refresh();
      return true;
    } catch (error) {
      setErrorKey(libraryDriveErrorKey(String(error)));
      return false;
    } finally {
      setConnecting(false);
    }
  };

  /** Also what stops an attempt to connect: the backend then saves nothing. */
  const disconnect = async () => {
    setConfirmDisconnect(false);
    setErrorKey(null);
    try {
      await invoke("library_drive_disconnect");
    } catch (error) {
      setErrorKey(libraryDriveErrorKey(String(error)));
    }
    await refresh();
  };

  const canConnect = !connecting && address !== "";
  // Address, account and password only count together, like the sync sign-in.
  useUnsavedForm(account === null && (address || cleanText(username) || password) ? {
    name: t("libraryDrive.title"),
    canSave: canConnect,
    saveLabel: t("libraryDrive.connect"),
    save: connect,
    discard: clearForm,
  } : null);

  if (account === undefined) return null;

  const field = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    options: { type?: string; autoComplete?: string; inputMode?: "url" } = {},
  ) => (
    <Input
      className={ROW_CONTROL_WIDTH}
      value={value}
      disabled={connecting}
      onChange={(event) => onChange(event.target.value)}
      aria-label={label}
      {...options}
    />
  );

  return (
    <>
      <h3 className="mt-8 mb-1 text-callout font-semibold text-text-primary">{t("libraryDrive.title")}</h3>
      <SettingsGroup footnote={t("libraryDrive.footnote")}>
        {errorKey && (
          <SettingsNotice tone="danger">
            <p className="text-body">{t(errorKey)}</p>
          </SettingsNotice>
        )}
        {account ? (
          <SettingsRow
            title={t("libraryDrive.connected")}
            hint={[account.username, account.server_url].filter(Boolean).join(" · ")}
            control={
              confirmDisconnect ? (
                <div className="flex shrink-0 gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setConfirmDisconnect(false)}>
                    {t("libraryDrive.cancel")}
                  </Button>
                  <Button variant="primary" size="sm" onClick={() => void disconnect()}>
                    {t("libraryDrive.disconnectConfirm")}
                  </Button>
                </div>
              ) : (
                <Button variant="secondary" size="sm" onClick={() => setConfirmDisconnect(true)}>
                  {t("libraryDrive.disconnect")}
                </Button>
              )
            }
          >
            {confirmDisconnect && <p className="settings-hint">{t("libraryDrive.disconnectHint")}</p>}
          </SettingsRow>
        ) : (
          <>
            <SettingsRow
              title={t("libraryDrive.address")}
              hint={t("libraryDrive.addressHint")}
              control={field(t("libraryDrive.address"), serverUrl, setServerUrl, { inputMode: "url" })}
            />
            <SettingsRow
              title={t("libraryDrive.username")}
              control={field(t("libraryDrive.username"), username, setUsername, { autoComplete: "username" })}
            />
            <SettingsRow
              title={t("libraryDrive.password")}
              control={field(t("libraryDrive.password"), password, setPassword, {
                type: "password",
                autoComplete: "current-password",
              })}
            />
            {plainHttp && (
              <SettingsNotice tone="warn">
                <p className="text-body">{t("libraryDrive.plainHttp")}</p>
              </SettingsNotice>
            )}
            <SettingsRow
              title={t("libraryDrive.connectTitle")}
              control={
                <div className="flex shrink-0 gap-2">
                  {connecting && (
                    <Button variant="ghost" size="sm" onClick={() => void disconnect()}>
                      {t("libraryDrive.cancel")}
                    </Button>
                  )}
                  <Button variant="primary" size="sm" disabled={!canConnect} onClick={() => void connect()}>
                    {t(connecting ? "libraryDrive.connecting" : "libraryDrive.connect")}
                  </Button>
                </div>
              }
            />
          </>
        )}
      </SettingsGroup>
    </>
  );
}
