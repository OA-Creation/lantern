use serde::de::DeserializeOwned;
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

use crate::{models::*, Result};

tauri::ios_plugin_binding!(init_plugin_lantern_ios);

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<LanternIos<R>> {
    let handle = api.register_ios_plugin(init_plugin_lantern_ios)?;
    Ok(LanternIos(handle))
}

/// Bridge into the Swift `LanternIOSPlugin` instance.
///
/// Every call uses `run_mobile_plugin_async` so Rust commands never block the
/// webview main thread while Swift dispatches UIKit work to `@MainActor`.
pub struct LanternIos<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> LanternIos<R> {
    pub async fn set_chrome_mode(&self, payload: SetChromeModePayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("setChromeMode", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn set_theme(&self, payload: SetThemePayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("setTheme", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn set_overlay_suppression(
        &self,
        payload: SetOverlaySuppressionPayload,
    ) -> Result<()> {
        self.0
            .run_mobile_plugin_async("setOverlaySuppression", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn set_pinch_enabled(&self, payload: SetPinchEnabledPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("setPinchEnabled", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn get_chrome_metrics(&self) -> Result<ChromeMetrics> {
        self.0
            .run_mobile_plugin_async("getChromeMetrics", ())
            .await
            .map_err(Into::into)
    }

    pub async fn inspect_native_chrome(&self) -> Result<NativeChromeInspection> {
        self.0
            .run_mobile_plugin_async("inspectNativeChrome", ())
            .await
            .map_err(Into::into)
    }

    pub async fn sync_tab_bar(&self, payload: SyncTabBarPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncTabBar", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn present_context_menu(&self, payload: PresentContextMenuPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("presentContextMenu", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn present_alert(&self, payload: PresentAlertPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("presentAlert", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn sync_nav_bar(&self, payload: SyncNavBarPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncNavBar", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn sync_bottom_toolbar(&self, payload: SyncBottomToolbarPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncBottomToolbar", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn sync_search_results(&self, payload: SyncSearchResultsPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncSearchResults", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn activate_search_tab(&self, payload: ActivateSearchTabPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("activateSearchTab", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn sync_settings_nav_bar(&self, payload: SyncSettingsNavBarPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncSettingsNavBar", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn sync_ipad_chrome(&self, payload: SyncIpadChromePayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncIpadChrome", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn sync_reader_chrome(&self, payload: SyncReaderChromePayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncReaderChrome", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn sync_reader_toc_sheet(&self, payload: SyncReaderTocSheetPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncReaderTocSheet", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn sync_reader_typography_sheet(
        &self,
        payload: SyncReaderTypographySheetPayload,
    ) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncReaderTypographySheet", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn sync_reader_ai_header(&self, payload: SyncReaderAiHeaderPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncReaderAiHeader", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn sync_reader_search_sheet(
        &self,
        payload: SyncReaderSearchSheetPayload,
    ) -> Result<()> {
        self.0
            .run_mobile_plugin_async("syncReaderSearchSheet", payload)
            .await
            .map_err(Into::into)
    }

    pub async fn present_share_sheet(&self, payload: PresentShareSheetPayload) -> Result<()> {
        self.0
            .run_mobile_plugin_async("presentShareSheet", payload)
            .await
            .map_err(Into::into)
    }
}
