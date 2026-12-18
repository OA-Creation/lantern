const COMMANDS: &[&str] = &[
    // Tauri mobile event listener commands (`addPluginListener` / `unregister`).
    "register_listener",
    "remove_listener",
    // N1: core lifecycle, theme, overlay suppression, pinch, metrics & inspection.
    "set_chrome_mode",
    "set_theme",
    "set_overlay_suppression",
    "set_pinch_enabled",
    "get_chrome_metrics",
    "inspect_native_chrome",
    // N2: native UITabBar + UISearchTab shell.
    "sync_tab_bar",
    // N3: native context menu (with cover preview) & system alert.
    "present_context_menu",
    "present_alert",
    // N4: native top glass navigation bar.
    "sync_nav_bar",
    // N5: native bottom toolbar (BookDetails CTA / shelf arrange bar).
    "sync_bottom_toolbar",
    // N7: native UISearchTab results & activation.
    "sync_search_results",
    "activate_search_tab",
    // N8: SettingsModal native glass top bar.
    "sync_settings_nav_bar",
    // N9: iPadOS 26 top floating tab bar & accessory chrome.
    "sync_ipad_chrome",
    // Reader native chrome (top bar, bottom tray, and native panels).
    "sync_reader_chrome",
    "sync_reader_toc_sheet",
    "sync_reader_typography_sheet",
    "sync_reader_ai_header",
    "sync_reader_search_sheet",
    // Native iOS / iPadOS system share sheet (`UIActivityViewController`).
    "present_share_sheet",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).ios_path("ios").build();
}
