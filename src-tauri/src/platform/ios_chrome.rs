//! Native iOS UIKit & Liquid Glass chrome plugin registration.
//!
//! Only iOS registers `tauri-plugin-lantern-ios`; macOS, Windows, Linux, and
//! Android leave the builder untouched and compile only the plugin's no-op
//! stub so protocol serde tests still run everywhere.

/// Registers the `lantern-ios` plugin on iOS; no-op on every other platform.
pub fn register_plugins(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    #[cfg(target_os = "ios")]
    let builder = builder.plugin(tauri_plugin_lantern_ios::init());
    builder
}

#[cfg(test)]
mod tests {
    use tauri_plugin_lantern_ios::{ChromeMode, SetChromeModePayload};

    #[test]
    fn reader_mode_wire_shape_is_reachable_from_backend_tests() {
        let payload = SetChromeModePayload {
            mode: ChromeMode::Reader,
            animated: false,
        };
        let value = serde_json::to_value(&payload).unwrap();
        assert_eq!(value["mode"], "reader");
        assert_eq!(value["animated"], false);
    }
}
