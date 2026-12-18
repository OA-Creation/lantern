use tauri::{command, AppHandle, Runtime};

use crate::{models::*, LanternIosExt, Result};

#[command]
pub(crate) async fn set_chrome_mode<R: Runtime>(
    app: AppHandle<R>,
    mode: ChromeMode,
    animated: Option<bool>,
) -> Result<()> {
    app.lantern_ios()
        .set_chrome_mode(SetChromeModePayload {
            mode,
            animated: animated.unwrap_or(false),
        })
        .await
}

#[command]
pub(crate) async fn set_theme<R: Runtime>(
    app: AppHandle<R>,
    scheme: ColorScheme,
    accent_hex: String,
    surface_hex: String,
    text_primary_hex: String,
) -> Result<()> {
    app.lantern_ios()
        .set_theme(SetThemePayload {
            scheme,
            accent_hex,
            surface_hex,
            text_primary_hex,
        })
        .await
}

#[command]
pub(crate) async fn set_overlay_suppression<R: Runtime>(
    app: AppHandle<R>,
    suppressed_top: bool,
    suppressed_bottom: bool,
    suppressed_tabs: bool,
    reason: Option<String>,
) -> Result<()> {
    app.lantern_ios()
        .set_overlay_suppression(SetOverlaySuppressionPayload {
            suppressed_top,
            suppressed_bottom,
            suppressed_tabs,
            reason,
        })
        .await
}

#[command]
pub(crate) async fn set_pinch_enabled<R: Runtime>(app: AppHandle<R>, enabled: bool) -> Result<()> {
    app.lantern_ios()
        .set_pinch_enabled(SetPinchEnabledPayload { enabled })
        .await
}

#[command]
pub(crate) async fn get_chrome_metrics<R: Runtime>(app: AppHandle<R>) -> Result<ChromeMetrics> {
    app.lantern_ios().get_chrome_metrics().await
}

#[command]
pub(crate) async fn inspect_native_chrome<R: Runtime>(
    app: AppHandle<R>,
) -> Result<NativeChromeInspection> {
    app.lantern_ios().inspect_native_chrome().await
}

#[command]
pub(crate) async fn sync_tab_bar<R: Runtime>(
    app: AppHandle<R>,
    visible: bool,
    active_id: String,
    items: Vec<TabBarItemPayload>,
    search_title: Option<String>,
    search_placeholder: Option<String>,
    minimize_on_scroll: Option<bool>,
) -> Result<()> {
    app.lantern_ios()
        .sync_tab_bar(SyncTabBarPayload {
            visible,
            active_id,
            items,
            search_title,
            search_placeholder,
            minimize_on_scroll: minimize_on_scroll.unwrap_or(false),
        })
        .await
}

#[command]
pub(crate) async fn present_context_menu<R: Runtime>(
    app: AppHandle<R>,
    request_id: String,
    anchor_rect: ChromeRect,
    cover_path: Option<String>,
    title: Option<String>,
    author: Option<String>,
    nodes: Vec<MenuNodePayload>,
) -> Result<()> {
    app.lantern_ios()
        .present_context_menu(PresentContextMenuPayload {
            request_id,
            anchor_rect,
            cover_path,
            title,
            author,
            nodes,
        })
        .await
}

#[command]
pub(crate) async fn present_alert<R: Runtime>(
    app: AppHandle<R>,
    request_id: String,
    title: String,
    message: Option<String>,
    actions: Vec<AlertActionPayload>,
    text_field: Option<AlertTextFieldPayload>,
) -> Result<()> {
    app.lantern_ios()
        .present_alert(PresentAlertPayload {
            request_id,
            title,
            message,
            actions,
            text_field,
        })
        .await
}

#[command]
pub(crate) async fn sync_nav_bar<R: Runtime>(
    app: AppHandle<R>,
    visible: bool,
    collapsed: bool,
    title: String,
    subtitle: Option<String>,
    leading: Option<Vec<NavItemPayload>>,
    trailing: Option<Vec<NavItemPayload>>,
) -> Result<()> {
    app.lantern_ios()
        .sync_nav_bar(SyncNavBarPayload {
            visible,
            collapsed,
            title,
            subtitle,
            leading,
            trailing,
        })
        .await
}

#[command]
pub(crate) async fn sync_bottom_toolbar<R: Runtime>(
    app: AppHandle<R>,
    visible: bool,
    kind: BottomToolbarKind,
    label: String,
    sf_symbol: Option<String>,
    disabled: Option<bool>,
) -> Result<()> {
    app.lantern_ios()
        .sync_bottom_toolbar(SyncBottomToolbarPayload {
            visible,
            kind,
            label,
            sf_symbol,
            disabled: disabled.unwrap_or(false),
        })
        .await
}

#[command]
pub(crate) async fn sync_search_results<R: Runtime>(
    app: AppHandle<R>,
    query: String,
    sections: Vec<SearchSectionPayload>,
    empty_text: Option<String>,
    footer_text: Option<String>,
) -> Result<()> {
    app.lantern_ios()
        .sync_search_results(SyncSearchResultsPayload {
            query,
            sections,
            empty_text,
            footer_text,
        })
        .await
}

#[command]
pub(crate) async fn activate_search_tab<R: Runtime>(
    app: AppHandle<R>,
    initial_query: Option<String>,
) -> Result<()> {
    app.lantern_ios()
        .activate_search_tab(ActivateSearchTabPayload { initial_query })
        .await
}

#[command]
pub(crate) async fn sync_settings_nav_bar<R: Runtime>(
    app: AppHandle<R>,
    visible: bool,
    current_title: String,
    previous_title: Option<String>,
    show_back: bool,
    show_close_to_home: bool,
    previous_show_close_to_home: Option<bool>,
    is_from_drawer_first_level: Option<bool>,
) -> Result<()> {
    app.lantern_ios()
        .sync_settings_nav_bar(SyncSettingsNavBarPayload {
            visible,
            current_title,
            previous_title,
            show_back,
            show_close_to_home,
            previous_show_close_to_home: previous_show_close_to_home.unwrap_or(false),
            is_from_drawer_first_level: is_from_drawer_first_level.unwrap_or(false),
        })
        .await
}

#[command]
pub(crate) async fn sync_ipad_chrome<R: Runtime>(
    app: AppHandle<R>,
    visible: bool,
    sync_state: IpadSyncState,
    show_sync: bool,
    avatar_initials: String,
    sort_view_menu: Option<Vec<MenuNodePayload>>,
    show_import: bool,
) -> Result<()> {
    app.lantern_ios()
        .sync_ipad_chrome(SyncIpadChromePayload {
            visible,
            sync_state,
            show_sync,
            avatar_initials,
            sort_view_menu,
            show_import,
        })
        .await
}

#[allow(clippy::too_many_arguments)]
#[command]
pub(crate) async fn sync_reader_chrome<R: Runtime>(
    app: AppHandle<R>,
    visible: bool,
    animated: Option<bool>,
    book_title: Option<String>,
    location_label: Option<String>,
    back_label: Option<String>,
    ai_label: Option<String>,
    ai_active: Option<bool>,
    supports_scrubber: Option<bool>,
    progress: Option<f64>,
    readout_text: Option<String>,
    readout_interactive: Option<bool>,
    readout_accessibility_label: Option<String>,
    scrubber_ticks: Option<Vec<ReaderScrubberTickPayload>>,
    pdf_zoom: Option<ReaderPdfZoomPayload>,
    actions: Option<Vec<ReaderChromeActionPayload>>,
) -> Result<()> {
    app.lantern_ios()
        .sync_reader_chrome(SyncReaderChromePayload {
            visible,
            animated: animated.unwrap_or(true),
            book_title: book_title.unwrap_or_default(),
            location_label: location_label.unwrap_or_default(),
            back_label: back_label.unwrap_or_default(),
            ai_label: ai_label.unwrap_or_default(),
            ai_active: ai_active.unwrap_or(false),
            supports_scrubber: supports_scrubber.unwrap_or(false),
            progress: progress.unwrap_or(0.0),
            readout_text: readout_text.unwrap_or_default(),
            readout_interactive: readout_interactive.unwrap_or(false),
            readout_accessibility_label: readout_accessibility_label.unwrap_or_default(),
            scrubber_ticks: scrubber_ticks.unwrap_or_default(),
            pdf_zoom,
            actions: actions.unwrap_or_default(),
        })
        .await
}

#[command]
pub(crate) async fn sync_reader_toc_sheet<R: Runtime>(
    app: AppHandle<R>,
    payload: SyncReaderTocSheetPayload,
) -> Result<()> {
    app.lantern_ios().sync_reader_toc_sheet(payload).await
}

#[command]
pub(crate) async fn sync_reader_typography_sheet<R: Runtime>(
    app: AppHandle<R>,
    payload: SyncReaderTypographySheetPayload,
) -> Result<()> {
    app.lantern_ios()
        .sync_reader_typography_sheet(payload)
        .await
}

#[command]
pub(crate) async fn sync_reader_ai_header<R: Runtime>(
    app: AppHandle<R>,
    payload: SyncReaderAiHeaderPayload,
) -> Result<()> {
    app.lantern_ios().sync_reader_ai_header(payload).await
}

#[command]
pub(crate) async fn sync_reader_search_sheet<R: Runtime>(
    app: AppHandle<R>,
    payload: SyncReaderSearchSheetPayload,
) -> Result<()> {
    app.lantern_ios().sync_reader_search_sheet(payload).await
}

#[command]
pub(crate) async fn present_share_sheet<R: Runtime>(
    app: AppHandle<R>,
    text: String,
    anchor_rect: Option<ChromeRect>,
) -> Result<()> {
    app.lantern_ios()
        .present_share_sheet(PresentShareSheetPayload { text, anchor_rect })
        .await
}
