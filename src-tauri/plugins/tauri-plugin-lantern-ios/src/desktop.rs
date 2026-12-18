use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::{models::*, Result};

pub fn init<R: Runtime, C: DeserializeOwned>(
    app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> Result<LanternIos<R>> {
    Ok(LanternIos(app.clone()))
}

/// Non-iOS no-op stub: compiles everywhere (macOS, Linux, Windows, Android)
/// with zero Swift or platform dependencies.
pub struct LanternIos<R: Runtime>(#[allow(dead_code)] AppHandle<R>);

impl<R: Runtime> LanternIos<R> {
    pub async fn set_chrome_mode(&self, _payload: SetChromeModePayload) -> Result<()> {
        Ok(())
    }

    pub async fn set_theme(&self, _payload: SetThemePayload) -> Result<()> {
        Ok(())
    }

    pub async fn set_overlay_suppression(
        &self,
        _payload: SetOverlaySuppressionPayload,
    ) -> Result<()> {
        Ok(())
    }

    pub async fn set_pinch_enabled(&self, _payload: SetPinchEnabledPayload) -> Result<()> {
        Ok(())
    }

    pub async fn get_chrome_metrics(&self) -> Result<ChromeMetrics> {
        Ok(ChromeMetrics::default())
    }

    pub async fn inspect_native_chrome(&self) -> Result<NativeChromeInspection> {
        Ok(NativeChromeInspection::default())
    }

    pub async fn sync_tab_bar(&self, _payload: SyncTabBarPayload) -> Result<()> {
        Ok(())
    }

    pub async fn present_context_menu(&self, _payload: PresentContextMenuPayload) -> Result<()> {
        Ok(())
    }

    pub async fn present_alert(&self, _payload: PresentAlertPayload) -> Result<()> {
        Ok(())
    }

    pub async fn sync_nav_bar(&self, _payload: SyncNavBarPayload) -> Result<()> {
        Ok(())
    }

    pub async fn sync_bottom_toolbar(&self, _payload: SyncBottomToolbarPayload) -> Result<()> {
        Ok(())
    }

    pub async fn sync_search_results(&self, _payload: SyncSearchResultsPayload) -> Result<()> {
        Ok(())
    }

    pub async fn activate_search_tab(&self, _payload: ActivateSearchTabPayload) -> Result<()> {
        Ok(())
    }

    pub async fn sync_settings_nav_bar(&self, _payload: SyncSettingsNavBarPayload) -> Result<()> {
        Ok(())
    }

    pub async fn sync_ipad_chrome(&self, _payload: SyncIpadChromePayload) -> Result<()> {
        Ok(())
    }

    pub async fn sync_reader_chrome(&self, _payload: SyncReaderChromePayload) -> Result<()> {
        Ok(())
    }

    pub async fn sync_reader_toc_sheet(&self, _payload: SyncReaderTocSheetPayload) -> Result<()> {
        Ok(())
    }

    pub async fn sync_reader_typography_sheet(
        &self,
        _payload: SyncReaderTypographySheetPayload,
    ) -> Result<()> {
        Ok(())
    }

    pub async fn sync_reader_ai_header(&self, _payload: SyncReaderAiHeaderPayload) -> Result<()> {
        Ok(())
    }

    pub async fn sync_reader_search_sheet(
        &self,
        _payload: SyncReaderSearchSheetPayload,
    ) -> Result<()> {
        Ok(())
    }

    pub async fn present_share_sheet(&self, _payload: PresentShareSheetPayload) -> Result<()> {
        Ok(())
    }
}
