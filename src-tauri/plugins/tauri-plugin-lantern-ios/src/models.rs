use serde::{Deserialize, Serialize};

// ── N1 · Core lifecycle, theme, overlay suppression, pinch & inspection ──

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ChromeMode {
    #[default]
    Home,
    Details,
    Flashcards,
    Settings,
    /// Reader route (`/reader/*`): hides all non-reader chrome layers and
    /// disables the 120 Hz shelf/drawer gesture channel; keeps zero glass while
    /// the reader menu is hidden and shows native reader Liquid Glass only when
    /// explicitly raised.
    Reader,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetChromeModePayload {
    pub mode: ChromeMode,
    #[serde(default)]
    pub animated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ColorScheme {
    Light,
    Dark,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetThemePayload {
    pub scheme: ColorScheme,
    pub accent_hex: String,
    pub surface_hex: String,
    pub text_primary_hex: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SetOverlaySuppressionPayload {
    #[serde(default)]
    pub suppressed_top: bool,
    #[serde(default)]
    pub suppressed_bottom: bool,
    #[serde(default)]
    pub suppressed_tabs: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetPinchEnabledPayload {
    pub enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum SizeClass {
    #[default]
    Compact,
    Regular,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChromeRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChromeBarSnapshot {
    pub visible: bool,
    pub alpha: f64,
    pub height: f64,
    pub frame: ChromeRect,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChromeMetrics {
    pub safe_top: f64,
    pub safe_right: f64,
    pub safe_bottom: f64,
    pub safe_left: f64,
    pub top_bar_clearance: f64,
    pub tab_bar_clearance: f64,
    pub toolbar_clearance: f64,
    pub ipad_top_bar_clearance: f64,
    pub settings_top_bar_clearance: f64,
    pub keyboard_height: f64,
    pub size_class: SizeClass,
    #[serde(default)]
    pub liquid_glass_active: bool,
    #[serde(default)]
    pub reduce_transparency: bool,
    #[serde(default)]
    pub glass_tier: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NativeChromeInspection {
    pub mode: ChromeMode,
    pub load_count: u32,
    pub liquid_glass_active: bool,
    pub reduce_transparency: bool,
    pub glass_tier: String,
    pub size_class: SizeClass,
    pub pinch_enabled: bool,
    pub overlay_suppressed_top: bool,
    pub overlay_suppressed_bottom: bool,
    pub overlay_suppressed_tabs: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlay_reason: Option<String>,
    #[serde(default)]
    pub loaded_modules: Vec<String>,
    pub metrics: ChromeMetrics,
    pub tab_bar: ChromeBarSnapshot,
    pub nav_bar: ChromeBarSnapshot,
    pub toolbar: ChromeBarSnapshot,
    pub settings_nav_bar: ChromeBarSnapshot,
    pub ipad_accessory: ChromeBarSnapshot,
    #[serde(default)]
    pub reader_chrome_visible: bool,
    #[serde(default)]
    pub reader_top_bar: ChromeBarSnapshot,
    #[serde(default)]
    pub reader_bottom_bar: ChromeBarSnapshot,
    #[serde(default)]
    pub reader_sheet_visible: bool,
    pub reader_zero_glass_enforced: bool,
}

// ── N2 · Native TabBar + UISearchTab shell ───────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabBarItemPayload {
    pub id: String,
    pub title: String,
    pub sf_symbol: String,
    #[serde(default)]
    pub badge_dot: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge_count: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTabBarPayload {
    pub visible: bool,
    pub active_id: String,
    pub items: Vec<TabBarItemPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_placeholder: Option<String>,
    #[serde(default)]
    pub minimize_on_scroll: bool,
}

// ── N3 · Native Context Menu (with cover preview) & System Alert ─────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuNodePayload {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sf_symbol: Option<String>,
    #[serde(default)]
    pub destructive: bool,
    #[serde(default)]
    pub checked: bool,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub inline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<MenuNodePayload>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentContextMenuPayload {
    pub request_id: String,
    pub anchor_rect: ChromeRect,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub nodes: Vec<MenuNodePayload>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AlertActionStyle {
    Default,
    Cancel,
    Destructive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertActionPayload {
    pub id: String,
    pub title: String,
    pub style: AlertActionStyle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertTextFieldPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit_action_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentAlertPayload {
    pub request_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub actions: Vec<AlertActionPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_field: Option<AlertTextFieldPayload>,
}

// ── N4 · Native Top Navigation Bar ───────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavItemPayload {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sf_symbol: Option<String>,
    #[serde(default)]
    pub badge_dot: bool,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub prominent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub menu: Option<Vec<MenuNodePayload>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accessibility_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncNavBarPayload {
    pub visible: bool,
    pub collapsed: bool,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leading: Option<Vec<NavItemPayload>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trailing: Option<Vec<NavItemPayload>>,
}

// ── N5 · Native Bottom Toolbar ───────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BottomToolbarKind {
    ProminentCta,
    ArrangeBar,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBottomToolbarPayload {
    pub visible: bool,
    pub kind: BottomToolbarKind,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sf_symbol: Option<String>,
    #[serde(default)]
    pub disabled: bool,
}

// ── N7 · Native UISearchTab Results ──────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRowPayload {
    pub id: String,
    pub group: String,
    pub sf_symbol: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_start: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_len: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub is_serif: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSectionPayload {
    pub id: String,
    pub title: String,
    pub rows: Vec<SearchRowPayload>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSearchResultsPayload {
    pub query: String,
    pub sections: Vec<SearchSectionPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub empty_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub footer_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActivateSearchTabPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_query: Option<String>,
}

// ── N8 · Native Settings Navigation Bar ──────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSettingsNavBarPayload {
    pub visible: bool,
    pub current_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_title: Option<String>,
    pub show_back: bool,
    pub show_close_to_home: bool,
    #[serde(default)]
    pub previous_show_close_to_home: bool,
    #[serde(default)]
    pub is_from_drawer_first_level: bool,
}

// ── N9 · iPadOS 26 Top Floating Chrome ───────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IpadSyncState {
    Idle,
    Syncing,
    Ok,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncIpadChromePayload {
    pub visible: bool,
    pub sync_state: IpadSyncState,
    pub show_sync: bool,
    pub avatar_initials: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_view_menu: Option<Vec<MenuNodePayload>>,
    pub show_import: bool,
}

// ── Reader Native Chrome (Top Bar + Bottom Tray) ─────────────────────────

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderScrubberTickPayload {
    pub fraction: f64,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderChromeActionPayload {
    pub id: String,
    pub label: String,
    pub sf_symbol: String,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderPdfZoomPayload {
    pub label: String,
    #[serde(default)]
    pub is_fit: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReaderChromePayload {
    pub visible: bool,
    #[serde(default = "default_true")]
    pub animated: bool,
    #[serde(default)]
    pub book_title: String,
    #[serde(default)]
    pub location_label: String,
    #[serde(default)]
    pub back_label: String,
    #[serde(default)]
    pub ai_label: String,
    #[serde(default)]
    pub ai_active: bool,
    #[serde(default)]
    pub supports_scrubber: bool,
    #[serde(default)]
    pub progress: f64,
    #[serde(default)]
    pub readout_text: String,
    #[serde(default)]
    pub readout_interactive: bool,
    #[serde(default)]
    pub readout_accessibility_label: String,
    #[serde(default)]
    pub scrubber_ticks: Vec<ReaderScrubberTickPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf_zoom: Option<ReaderPdfZoomPayload>,
    #[serde(default)]
    pub actions: Vec<ReaderChromeActionPayload>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn n1_core_payloads_round_trip_in_camel_case() {
        let mode: SetChromeModePayload =
            serde_json::from_str(r#"{"mode":"reader","animated":false}"#).unwrap();
        assert_eq!(mode.mode, ChromeMode::Reader);
        assert!(!mode.animated);

        let theme = SetThemePayload {
            scheme: ColorScheme::Dark,
            accent_hex: "#7c5cff".into(),
            surface_hex: "#1c1c1e".into(),
            text_primary_hex: "#f5f5f7".into(),
        };
        let encoded = serde_json::to_value(&theme).unwrap();
        assert_eq!(encoded["accentHex"], "#7c5cff");
        assert_eq!(encoded["surfaceHex"], "#1c1c1e");
        assert_eq!(encoded["textPrimaryHex"], "#f5f5f7");
        assert_eq!(serde_json::from_value::<SetThemePayload>(encoded).unwrap(), theme);

        let suppression: SetOverlaySuppressionPayload = serde_json::from_str(
            r#"{"suppressedTop":true,"suppressedBottom":true,"suppressedTabs":true,"reason":"bottom-sheet"}"#,
        )
        .unwrap();
        assert!(suppression.suppressed_top && suppression.suppressed_tabs);
        assert_eq!(suppression.reason.as_deref(), Some("bottom-sheet"));
    }

    #[test]
    fn n2_to_n9_frozen_wire_payloads_deserialize_cleanly() {
        let tab_bar: SyncTabBarPayload = serde_json::from_str(
            r#"{
              "visible": true,
              "activeId": "all",
              "items": [{"id":"all","title":"书架","sfSymbol":"books.vertical","badgeDot":false}],
              "searchTitle": "搜索",
              "searchPlaceholder": "搜索书架、生词、笔记",
              "minimizeOnScroll": true
            }"#,
        )
        .unwrap();
        assert_eq!(tab_bar.items.len(), 1);
        assert!(tab_bar.minimize_on_scroll);

        let menu: PresentContextMenuPayload = serde_json::from_str(
            r#"{
              "requestId": "req-1",
              "anchorRect": {"x":16,"y":120,"width":110,"height":160},
              "coverPath": "/tmp/cover.jpg",
              "nodes": [
                {"id":"collections","title":"加入合集","children":[{"id":"col-1","title":"经典","checked":true}]},
                {"id":"delete","title":"删除","destructive":true}
              ]
            }"#,
        )
        .unwrap();
        assert_eq!(menu.nodes.len(), 2);
        assert!(menu.nodes[1].destructive);

        let alert: PresentAlertPayload = serde_json::from_str(
            r#"{
              "requestId": "req-2",
              "title": "新建合集",
              "actions": [
                {"id":"cancel","title":"取消","style":"cancel"},
                {"id":"create","title":"创建","style":"default"}
              ],
              "textField": {"placeholder":"合集名称","submitActionId":"create"}
            }"#,
        )
        .unwrap();
        assert_eq!(alert.actions.len(), 2);

        let nav: SyncNavBarPayload = serde_json::from_str(
            r#"{
              "visible": true,
              "collapsed": false,
              "title": "书架",
              "trailing": [{"id":"more","sfSymbol":"ellipsis","menu":[{"id":"sort-recent","title":"最近阅读","checked":true}]}]
            }"#,
        )
        .unwrap();
        assert_eq!(nav.trailing.unwrap()[0].menu.as_ref().unwrap().len(), 1);

        let toolbar: SyncBottomToolbarPayload = serde_json::from_str(
            r#"{"visible":true,"kind":"prominentCta","label":"继续阅读","sfSymbol":"book.fill"}"#,
        )
        .unwrap();
        assert_eq!(toolbar.kind, BottomToolbarKind::ProminentCta);

        let search: SyncSearchResultsPayload = serde_json::from_str(
            r#"{
              "query": "pride",
              "sections": [{
                "id": "books",
                "title": "书籍",
                "rows": [{"id":"book:1","group":"book","sfSymbol":"book","title":"Pride and Prejudice","matchStart":0,"matchLen":5,"isSerif":true}]
              }]
            }"#,
        )
        .unwrap();
        assert_eq!(search.sections[0].rows[0].match_len, Some(5));

        let settings: SyncSettingsNavBarPayload = serde_json::from_str(
            r#"{
              "visible": true,
              "currentTitle": "阅读偏好",
              "previousTitle": "设置",
              "showBack": true,
              "showCloseToHome": true,
              "previousShowCloseToHome": false,
              "isFromDrawerFirstLevel": false
            }"#,
        )
        .unwrap();
        assert_eq!(settings.previous_title.as_deref(), Some("设置"));

        let ipad: SyncIpadChromePayload = serde_json::from_str(
            r#"{
              "visible": true,
              "syncState": "ok",
              "showSync": true,
              "avatarInitials": "M",
              "showImport": true
            }"#,
        )
        .unwrap();
        assert_eq!(ipad.sync_state, IpadSyncState::Ok);

        let reader: SyncReaderChromePayload = serde_json::from_str(
            r#"{
              "visible": true,
              "animated": true,
              "bookTitle": "Pride and Prejudice",
              "locationLabel": "Chapter 1",
              "backLabel": "返回书架",
              "aiLabel": "AI 助手",
              "aiActive": false,
              "supportsScrubber": true,
              "progress": 24.5,
              "readoutText": "本章剩余 3 页 · 24%",
              "readoutInteractive": true,
              "readoutAccessibilityLabel": "切换进度显示",
              "scrubberTicks": [{"fraction": 0.0, "label": "Chapter 1"}],
              "actions": [{"id": "contents", "label": "目录", "sfSymbol": "list.bullet", "active": false, "disabled": false}]
            }"#,
        )
        .unwrap();
        assert!(reader.visible);
        assert!(reader.supports_scrubber);
        assert_eq!(reader.actions.len(), 1);
    }
}
