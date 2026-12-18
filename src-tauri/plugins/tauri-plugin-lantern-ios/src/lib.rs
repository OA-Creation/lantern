use serde::{ser::Serializer, Serialize};
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

pub use models::*;

#[cfg(not(target_os = "ios"))]
mod desktop;
#[cfg(target_os = "ios")]
mod mobile;

mod commands;
mod models;

#[cfg(not(target_os = "ios"))]
pub use desktop::LanternIos;
#[cfg(target_os = "ios")]
pub use mobile::LanternIos;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[cfg(target_os = "ios")]
    #[error(transparent)]
    PluginInvoke(#[from] tauri::plugin::mobile::PluginInvokeError),
    #[error(transparent)]
    Tauri(#[from] tauri::Error),
}

impl Serialize for Error {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(self.to_string().as_ref())
    }
}

pub type Result<T> = std::result::Result<T, Error>;

pub trait LanternIosExt<R: Runtime> {
    fn lantern_ios(&self) -> &LanternIos<R>;
}

impl<R: Runtime, T: Manager<R>> LanternIosExt<R> for T {
    fn lantern_ios(&self) -> &LanternIos<R> {
        self.state::<LanternIos<R>>().inner()
    }
}

/// Initializes the `lantern-ios` Tauri plugin.
///
/// `register_listener` / `remove_listener` are intentionally left out of
/// `invoke_handler` so Tauri's mobile fallback routes them (with `Channel`
/// hydration) straight to Swift's `Plugin.registerListener` / `removeListener`.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("lantern-ios")
        .invoke_handler(tauri::generate_handler![
            commands::set_chrome_mode,
            commands::set_theme,
            commands::set_overlay_suppression,
            commands::set_pinch_enabled,
            commands::get_chrome_metrics,
            commands::inspect_native_chrome,
            commands::sync_tab_bar,
            commands::present_context_menu,
            commands::present_alert,
            commands::sync_nav_bar,
            commands::sync_bottom_toolbar,
            commands::sync_search_results,
            commands::activate_search_tab,
            commands::sync_settings_nav_bar,
            commands::sync_ipad_chrome,
            commands::sync_reader_chrome,
            commands::sync_reader_toc_sheet,
            commands::sync_reader_typography_sheet,
            commands::sync_reader_ai_header,
            commands::sync_reader_search_sheet,
            commands::present_share_sheet,
        ])
        .setup(|app, api| {
            #[cfg(target_os = "ios")]
            let plugin = mobile::init(app, api)?;
            #[cfg(not(target_os = "ios"))]
            let plugin = desktop::init(app, api)?;
            app.manage(plugin);
            Ok(())
        })
        .build()
}
