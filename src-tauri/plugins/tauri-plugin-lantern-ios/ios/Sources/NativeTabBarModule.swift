// Native iOS Liquid Glass `UITabBar` + `UISearchTab` overlay module (M2 N2).
//
// Populates N1's zero-reparenting `LanternTabBarController` with the 5 workspace
// `UITab`s (`TransparentPassthroughVC`, SF Symbols, vocab due-review badge,
// `tabBarMinimizeBehavior = .onScrollDown`) plus the 6th native `UISearchTab`
// floating glass orb (expands in-place into the system Liquid Glass search bar;
// N7 mounts its 4-section results controller into `searchNavigationController`).
//
// `UITab` / `UISearchTab` & Tauri overlay patterns inspired by:
// - `tauri-plugin-system-components` (https://github.com/sosweetham/tauri-plugin-system-components, MIT)
// - `callstack/react-native-bottom-tabs` (https://github.com/callstack/react-native-bottom-tabs, MIT)

import QuartzCore
import Tauri
import UIKit

public struct TabBarItemArgs: Decodable, Equatable {
  public let id: String
  public let title: String
  public let sfSymbol: String
  public let badgeDot: Bool?
  public let badgeCount: UInt32?
}

public struct SyncTabBarArgs: Decodable, Equatable {
  public let visible: Bool
  public let activeId: String
  public let items: [TabBarItemArgs]
  public let searchTitle: String?
  public let searchPlaceholder: String?
  public let minimizeOnScroll: Bool?
}

private struct TabSelectEvent: Encodable {
  let id: String
}

private struct SearchStateEvent: Encodable {
  let active: Bool
  let query: String
}

/// Lightweight placeholder content inside `UISearchTab` until N7 installs its
/// 4-section `NativeSearchResultsVC` via `installSearchResultsViewController(_:)`.
@MainActor
private final class NativeSearchPlaceholderViewController: UIViewController {
  private let hintLabel = UILabel()

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground

    hintLabel.translatesAutoresizingMaskIntoConstraints = false
    hintLabel.textColor = .secondaryLabel
    hintLabel.font = .preferredFont(forTextStyle: .subheadline)
    hintLabel.adjustsFontForContentSizeCategory = true
    hintLabel.textAlignment = .center
    hintLabel.numberOfLines = 0
    view.addSubview(hintLabel)

    NSLayoutConstraint.activate([
      hintLabel.centerXAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerXAnchor),
      hintLabel.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor),
      hintLabel.leadingAnchor.constraint(greaterThanOrEqualTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
      hintLabel.trailingAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -24),
    ])
  }

  func updatePlaceholderText(_ text: String?) {
    hintLabel.text = text
  }
}

@MainActor
@objc(NativeTabBarModule)
public final class NativeTabBarModule: NSObject, ChromeOverlayModule, UITabBarControllerDelegate,
  UISearchResultsUpdating, UISearchControllerDelegate, UISearchBarDelegate
{
  public static let searchTabIdentifier = "lantern.search"

  public nonisolated var moduleName: String { "NativeTabBarModule" }

  private weak var coordinator: NativeChromeCoordinator?
  private var desiredVisible: Bool = false
  private var currentItems: [TabBarItemArgs] = []
  private var lastWorkspaceId: String = "all"
  private var lastSyncedActiveId: String = "all"
  private var activeWorkspaceIsRelocated: Bool = false
  private var currentSearchTitle: String?
  private var currentSearchPlaceholder: String?
  private var isApplyingProgrammaticSelection: Bool = false
  private var isDismissingSearch: Bool = false
  private var lastEmittedQuery: String?

  // N7 integration surface: shared `UISearchTab` navigation stack & controller.
  public private(set) var searchNavigationController: UINavigationController?
  public private(set) var searchController: UISearchController?
  public var onSearchQueryChanged: ((String) -> Void)?
  public var onSearchActiveChanged: ((Bool) -> Void)?

  private var placeholderSearchVC: NativeSearchPlaceholderViewController?
  private var customSearchResultsVC: UIViewController?
  private var workspaceVCsById: [String: TransparentPassthroughVC] = [:]
  private weak var legacySearchDummyVC: UIViewController?

  public required override init() {
    super.init()
  }

  // MARK: - ChromeOverlayModule

  public nonisolated func attach(to coordinator: NativeChromeCoordinator) {
    MainActor.assumeIsolated {
      self.coordinator = coordinator
      coordinator.tabBarController.delegate = self
      // Register `tabBarController.view` alongside N1's `tabHostView` so
      // `inspect_native_chrome().tabBar.alpha` reflects the 120 Hz drawer fade
      // without disturbing `tabBar.alpha` / `--native-tabbar-clearance`.
      coordinator.gestureBridge.registerDrawerFadeView(coordinator.tabBarController.view)
      applyThemeAndAppearance()
    }
  }

  public nonisolated func chromeModeDidChange(_ mode: String, animated: Bool) {
    MainActor.assumeIsolated {
      if mode != "home" {
        dismissSearchIfActive(animated: false, emitEvent: true)
      }
      applyEffectiveVisibility(animated: animated && mode != "reader")
    }
  }

  public nonisolated func themeDidChange(
    scheme: String,
    accentHex: String,
    surfaceHex: String,
    textPrimaryHex: String
  ) {
    MainActor.assumeIsolated {
      applyThemeAndAppearance()
    }
  }

  public nonisolated func sizeClassDidChange(_ sizeClass: String) {
    MainActor.assumeIsolated {
      coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  public nonisolated func reduceTransparencyDidChange(_ reduced: Bool) {
    MainActor.assumeIsolated {
      applyThemeAndAppearance()
    }
  }

  // MARK: - N2 Command Handler

  public func sync(_ args: SyncTabBarArgs) {
    guard let coordinator = coordinator else { return }
    let tabBarController = coordinator.tabBarController

    desiredVisible = args.visible
    currentSearchTitle = args.searchTitle
    currentSearchPlaceholder = args.searchPlaceholder
    tabBarController.setMinimizeOnScroll(args.minimizeOnScroll ?? true)

    if !args.items.isEmpty {
      if #available(iOS 18.0, *) {
        syncModernTabs(args, on: tabBarController)
      } else {
        syncLegacyTabs(args, on: tabBarController)
      }
      currentItems = args.items
    }

    updateSearchChromeStrings()
    applyThemeAndAppearance()
    applyEffectiveVisibility(animated: false)

    // Force layout and schedule a post-layout measurement pass so Dynamic Type
    // or UISearchTab geometry changes publish exact `--native-tabbar-clearance`.
    tabBarController.view.setNeedsLayout()
    tabBarController.view.layoutIfNeeded()
    coordinator.safeAreaBridge.publishMetrics()
    DispatchQueue.main.async { [weak coordinator] in
      coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  // MARK: - N7 Integration Hooks

  /// Replaces the N2 placeholder inside `UISearchTab` with N7's 4-section results VC.
  public func installSearchResultsViewController(_ vc: UIViewController) {
    customSearchResultsVC = vc
    let nav = ensureSearchNavigationController()
    attachSearchController(to: vc)
    nav.setViewControllers([vc], animated: false)
  }

  /// Programmatically activates `UISearchTab` (e.g., hardware keyboard `⌘K`).
  public func activateSearch(initialQuery: String? = nil) {
    guard let coordinator = coordinator else { return }
    let tabBarController = coordinator.tabBarController
    guard #available(iOS 18.0, *) else {
      emitSearchState(active: true, query: initialQuery ?? "")
      return
    }
    guard let searchTab = tabBarController.tabs.first(where: { $0 is UISearchTab }) else {
      return
    }
    isApplyingProgrammaticSelection = true
    tabBarController.selectedTab = searchTab
    isApplyingProgrammaticSelection = false
    tabBarController.isSearchActive = true
    if let query = initialQuery {
      searchController?.searchBar.text = query
    }
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { return }
      self.searchController?.isActive = true
      self.searchController?.searchBar.becomeFirstResponder()
    }
    emitSearchState(active: true, query: initialQuery ?? (searchController?.searchBar.text ?? ""))
    coordinator.safeAreaBridge.publishMetrics()
  }

  /// Exits `UISearchTab` and restores the last active workspace tab.
  public func dismissSearchAndRestoreWorkspace(animated: Bool = true) {
    dismissSearchIfActive(animated: animated, emitEvent: true)
  }

  // MARK: - iOS 18+ / 26+ `UITab` + `UISearchTab` Sync

  @available(iOS 18.0, *)
  private func syncModernTabs(_ args: SyncTabBarArgs, on tabBarController: LanternTabBarController) {
    let incomingIds = args.items.map(\.id)
    let existingWorkspaceTabs = tabBarController.tabs.filter { !($0 is UISearchTab) }
    let existingIds = existingWorkspaceTabs.map(\.identifier)

    if existingIds != incomingIds || tabBarController.tabs.isEmpty {
      var tabs: [UITab] = args.items.map { item in
        let vc = workspaceViewController(for: item.id)
        let tab = UITab(
          title: item.title,
          image: Self.symbolImage(named: item.sfSymbol, selected: false),
          identifier: item.id
        ) { _ in vc }
        tab.badgeValue = Self.badgeValue(for: item)
        tab.accessibilityIdentifier = "lantern.tab.\(item.id)"
        return tab
      }

      let searchTab = UISearchTab { [weak self] _ in
        self?.ensureSearchNavigationController() ?? UIViewController()
      }
      #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
          searchTab.automaticallyActivatesSearch = true
        }
      #endif
      if let title = args.searchTitle, !title.isEmpty {
        searchTab.title = title
      }
      searchTab.accessibilityIdentifier = "lantern.tab.search"
      tabs.append(searchTab)

      isApplyingProgrammaticSelection = true
      tabBarController.tabs = tabs
      // In compact width UIKit caps total visible slots at 5 (including UISearchTab).
      // Cap compact identifiers to at most 4 workspaces + searchTab so More never appears.
      if incomingIds.count > 4 {
        tabBarController.compactTabIdentifiers = Array(incomingIds.prefix(4)) + [searchTab.identifier]
      } else {
        tabBarController.compactTabIdentifiers = nil
      }
      isApplyingProgrammaticSelection = false
    } else {
      // Update existing UITab instances in place to preserve Liquid Glass state
      // and avoid interrupting active transitions or UISearchTab presentation.
      for (tab, item) in zip(existingWorkspaceTabs, args.items) {
        if tab.title != item.title {
          tab.title = item.title
        }
        let nextBadge = Self.badgeValue(for: item)
        if tab.badgeValue != nextBadge {
          tab.badgeValue = nextBadge
        }
        if let prev = currentItems.first(where: { $0.id == item.id }), prev.sfSymbol != item.sfSymbol {
          tab.image = Self.symbolImage(named: item.sfSymbol, selected: false)
        }
      }
      if let searchTab = tabBarController.tabs.first(where: { $0 is UISearchTab }),
        let title = args.searchTitle, !title.isEmpty, searchTab.title != title
      {
        searchTab.title = title
      }
    }

    let isRelocated = !incomingIds.contains(args.activeId)
    let resolvedActiveId = isRelocated ? lastWorkspaceId : args.activeId
    let activeChangedFromJS = args.activeId != lastSyncedActiveId
    activeWorkspaceIsRelocated = isRelocated
    lastSyncedActiveId = args.activeId
    if !isRelocated {
      lastWorkspaceId = resolvedActiveId
    }

    if !isRelocated && (!tabBarController.isSearchActive || activeChangedFromJS) {
      if tabBarController.isSearchActive && activeChangedFromJS {
        dismissSearchIfActive(animated: false, emitEvent: true)
      }
      if let targetTab = tabBarController.tabs.first(where: { $0.identifier == resolvedActiveId }),
        tabBarController.selectedTab?.identifier != resolvedActiveId
      {
        isApplyingProgrammaticSelection = true
        tabBarController.selectedTab = targetTab
        isApplyingProgrammaticSelection = false
      }
    } else if isRelocated && tabBarController.isSearchActive && activeChangedFromJS {
      dismissSearchIfActive(animated: false, emitEvent: true)
    }
  }

  // MARK: - iOS 15–17 Legacy `UITabBar` Fallback

  private func syncLegacyTabs(_ args: SyncTabBarArgs, on tabBarController: LanternTabBarController) {
    let incomingIds = args.items.map(\.id)
    let existingIds = currentItems.map(\.id)

    if existingIds != incomingIds || (tabBarController.viewControllers?.isEmpty ?? true) {
      var vcs: [UIViewController] = args.items.enumerated().map { index, item in
        let vc = workspaceViewController(for: item.id)
        let tabItem = UITabBarItem(
          title: item.title,
          image: Self.symbolImage(named: item.sfSymbol, selected: false),
          selectedImage: Self.symbolImage(named: item.sfSymbol, selected: true)
        )
        tabItem.tag = index
        tabItem.badgeValue = Self.badgeValue(for: item)
        tabItem.accessibilityIdentifier = "lantern.tab.\(item.id)"
        vc.tabBarItem = tabItem
        return vc
      }

      let searchDummy = TransparentPassthroughVC(workspaceId: Self.searchTabIdentifier)
      let searchItem = UITabBarItem(
        title: args.searchTitle ?? "",
        image: UIImage(systemName: "magnifyingglass"),
        selectedImage: UIImage(systemName: "magnifyingglass")
      )
      searchItem.accessibilityIdentifier = "lantern.tab.search"
      searchDummy.tabBarItem = searchItem
      legacySearchDummyVC = searchDummy
      vcs.append(searchDummy)

      isApplyingProgrammaticSelection = true
      tabBarController.setViewControllers(vcs, animated: false)
      isApplyingProgrammaticSelection = false
    } else if let vcs = tabBarController.viewControllers {
      for (vc, item) in zip(vcs, args.items) {
        vc.tabBarItem.title = item.title
        vc.tabBarItem.badgeValue = Self.badgeValue(for: item)
      }
      if let dummy = legacySearchDummyVC, let title = args.searchTitle {
        dummy.tabBarItem.title = title
      }
    }

    let resolvedIndex = incomingIds.firstIndex(of: args.activeId) ?? 0
    lastWorkspaceId = incomingIds[safe: resolvedIndex] ?? "all"
    lastSyncedActiveId = lastWorkspaceId
    if tabBarController.selectedIndex != resolvedIndex {
      isApplyingProgrammaticSelection = true
      tabBarController.selectedIndex = resolvedIndex
      isApplyingProgrammaticSelection = false
    }
  }

  // MARK: - Search Navigation Stack

  private func ensureSearchNavigationController() -> UINavigationController {
    if let existing = searchNavigationController {
      return existing
    }

    let controller = UISearchController(searchResultsController: nil)
    controller.obscuresBackgroundDuringPresentation = false
    controller.hidesNavigationBarDuringPresentation = false
    controller.automaticallyShowsCancelButton = true
    controller.searchResultsUpdater = self
    controller.delegate = self
    controller.searchBar.delegate = self
    controller.searchBar.placeholder = currentSearchPlaceholder
    controller.searchBar.accessibilityIdentifier = "lantern.search.bar"
    controller.searchBar.searchTextField.accessibilityIdentifier = "lantern.search.field"
    self.searchController = controller

    let rootVC: UIViewController
    if let custom = customSearchResultsVC {
      rootVC = custom
    } else {
      let placeholder = NativeSearchPlaceholderViewController()
      placeholder.updatePlaceholderText(currentSearchPlaceholder)
      self.placeholderSearchVC = placeholder
      rootVC = placeholder
    }
    attachSearchController(to: rootVC)

    let nav = UINavigationController(rootViewController: rootVC)
    nav.navigationBar.prefersLargeTitles = false
    self.searchNavigationController = nav
    return nav
  }

  private func attachSearchController(to vc: UIViewController) {
    vc.definesPresentationContext = true
    vc.navigationItem.title = currentSearchTitle
    vc.navigationItem.searchController = searchController
    vc.navigationItem.hidesSearchBarWhenScrolling = false
  }

  private func updateSearchChromeStrings() {
    searchController?.searchBar.placeholder = currentSearchPlaceholder
    placeholderSearchVC?.updatePlaceholderText(currentSearchPlaceholder)
    if let title = currentSearchTitle, !title.isEmpty {
      searchNavigationController?.topViewController?.navigationItem.title = title
    }
  }

  private func dismissSearchIfActive(animated: Bool, emitEvent: Bool) {
    guard let coordinator = coordinator else { return }
    let tabBarController = coordinator.tabBarController
    guard !isDismissingSearch else { return }
    let wasActive = tabBarController.isSearchActive || (searchController?.isActive == true)
    guard wasActive else { return }

    isDismissingSearch = true
    defer { isDismissingSearch = false }

    tabBarController.isSearchActive = false
    if searchController?.isActive == true {
      searchController?.isActive = false
    }
    searchController?.searchBar.resignFirstResponder()
    lastEmittedQuery = nil

    if #available(iOS 18.0, *) {
      if tabBarController.selectedTab is UISearchTab,
        let target = tabBarController.tabs.first(where: { $0.identifier == lastWorkspaceId })
          ?? tabBarController.tabs.first(where: { !($0 is UISearchTab) })
      {
        isApplyingProgrammaticSelection = true
        tabBarController.selectedTab = target
        isApplyingProgrammaticSelection = false
      }
    }

    if emitEvent {
      emitSearchState(active: false, query: "")
    }
    coordinator.safeAreaBridge.publishMetrics()
  }

  // MARK: - Visibility & Appearance

  private func applyEffectiveVisibility(animated: Bool) {
    guard let coordinator = coordinator else { return }
    let tabBarController = coordinator.tabBarController
    let shouldShow = desiredVisible && coordinator.chromeMode == "home"

    if shouldShow != tabBarController.isNativeTabBarVisible {
      coordinator.setNativeTabBarVisible(shouldShow, animated: animated)
    }

    // Never pop the tab bar visible while the PhoneDrawer is open.
    if shouldShow && coordinator.gestureBridge.isDrawerOpen {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      coordinator.tabHostView.layer.opacity = 0
      coordinator.tabHostView.isUserInteractionEnabled = false
      tabBarController.view.layer.opacity = 0
      tabBarController.view.isUserInteractionEnabled = false
      CATransaction.commit()
    }
  }

  private func applyThemeAndAppearance() {
    guard let coordinator = coordinator else { return }
    let tabBar = coordinator.tabBarController.tabBar
    tabBar.tintColor = coordinator.accentColor

    switch GlassSurface.currentTier() {
    case .tierA:
      // Leave standardAppearance untouched on iOS 26+ so the system renders
      // authentic Liquid Glass refraction and floating platter geometry.
      tabBar.isTranslucent = true
    case .tierB:
      let appearance = UITabBarAppearance()
      appearance.configureWithDefaultBackground()
      tabBar.standardAppearance = appearance
      tabBar.scrollEdgeAppearance = appearance
      tabBar.isTranslucent = true
    case .tierC:
      let appearance = UITabBarAppearance()
      appearance.configureWithOpaqueBackground()
      appearance.backgroundColor = coordinator.surfaceColor
      tabBar.standardAppearance = appearance
      tabBar.scrollEdgeAppearance = appearance
      tabBar.isTranslucent = false
    }
  }

  // MARK: - UITabBarControllerDelegate

  @available(iOS 18.0, *)
  public func tabBarController(
    _ tabBarController: UITabBarController,
    shouldSelectTab tab: UITab
  ) -> Bool {
    // When the active workspace is relocated into PhoneDrawer (e.g. `stats`),
    // tapping the already-selected bottom tab (e.g. `all`) may not trigger
    // `didSelectTab`; emit `tabSelect` here so returning to that tab always works.
    if !(tab is UISearchTab),
      activeWorkspaceIsRelocated,
      tab === tabBarController.selectedTab
    {
      activeWorkspaceIsRelocated = false
      lastWorkspaceId = tab.identifier
      lastSyncedActiveId = tab.identifier
      if !isApplyingProgrammaticSelection {
        emitTabSelect(id: tab.identifier)
      }
    }
    return true
  }

  @available(iOS 18.0, *)
  public func tabBarController(
    _ tabBarController: UITabBarController,
    didSelectTab selectedTab: UITab,
    previousTab: UITab?
  ) {
    guard let coordinator = coordinator else { return }
    let lanternTabBar = coordinator.tabBarController

    if selectedTab is UISearchTab {
      lanternTabBar.isSearchActive = true
      let query = searchController?.searchBar.text ?? ""
      lastEmittedQuery = query
      emitSearchState(active: true, query: query)
      coordinator.safeAreaBridge.publishMetrics()
      return
    }

    let wasSearch = lanternTabBar.isSearchActive
    if wasSearch {
      isDismissingSearch = true
      lanternTabBar.isSearchActive = false
      if searchController?.isActive == true {
        searchController?.isActive = false
      }
      isDismissingSearch = false
      lastEmittedQuery = nil
      emitSearchState(active: false, query: "")
    }

    let alreadyEmittedInShouldSelect =
      !activeWorkspaceIsRelocated
      && previousTab === selectedTab
      && lastSyncedActiveId == selectedTab.identifier

    activeWorkspaceIsRelocated = false
    lastWorkspaceId = selectedTab.identifier
    if !isApplyingProgrammaticSelection && !alreadyEmittedInShouldSelect {
      lastSyncedActiveId = selectedTab.identifier
      emitTabSelect(id: selectedTab.identifier)
    }
    if wasSearch {
      coordinator.safeAreaBridge.publishMetrics()
    }
  }

  public func tabBarController(
    _ tabBarController: UITabBarController,
    shouldSelect viewController: UIViewController
  ) -> Bool {
    if #available(iOS 18.0, *) {
      return true
    }
    if viewController === legacySearchDummyVC {
      emitSearchState(active: true, query: "")
      return false
    }
    return true
  }

  public func tabBarController(
    _ tabBarController: UITabBarController,
    didSelect viewController: UIViewController
  ) {
    if #available(iOS 18.0, *) {
      return
    }
    guard let passthrough = viewController as? TransparentPassthroughVC else { return }
    lastWorkspaceId = passthrough.workspaceId
    if !isApplyingProgrammaticSelection {
      lastSyncedActiveId = passthrough.workspaceId
      emitTabSelect(id: passthrough.workspaceId)
    }
  }

  // MARK: - UISearchResultsUpdating / UISearchControllerDelegate / UISearchBarDelegate

  public func updateSearchResults(for searchController: UISearchController) {
    guard coordinator?.tabBarController.isSearchActive == true || searchController.isActive else {
      return
    }
    // Guard CJK / IME marked text so intermediate pinyin keystrokes do not flood JS.
    if searchController.searchBar.searchTextField.markedTextRange != nil {
      return
    }
    let query = searchController.searchBar.text ?? ""
    if query == lastEmittedQuery {
      return
    }
    lastEmittedQuery = query
    emitSearchState(active: true, query: query)
  }

  public func willPresentSearchController(_ searchController: UISearchController) {
    guard let coordinator = coordinator else { return }
    if !coordinator.tabBarController.isSearchActive {
      coordinator.tabBarController.isSearchActive = true
      let query = searchController.searchBar.text ?? ""
      lastEmittedQuery = query
      emitSearchState(active: true, query: query)
      coordinator.safeAreaBridge.publishMetrics()
    }
  }

  public func didDismissSearchController(_ searchController: UISearchController) {
    if !isDismissingSearch && coordinator?.tabBarController.isSearchActive == true {
      dismissSearchIfActive(animated: true, emitEvent: true)
    }
  }

  public func searchBarCancelButtonClicked(_ searchBar: UISearchBar) {
    dismissSearchIfActive(animated: true, emitEvent: true)
  }

  // MARK: - Helpers & Event Emission

  private func workspaceViewController(for id: String) -> TransparentPassthroughVC {
    if let existing = workspaceVCsById[id] {
      return existing
    }
    let vc = TransparentPassthroughVC(workspaceId: id)
    workspaceVCsById[id] = vc
    return vc
  }

  private func emitTabSelect(id: String) {
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger("tabSelect", data: TabSelectEvent(id: id))
    } catch {
      // Non-fatal: JS state stays consistent on next sync.
    }
  }

  private func emitSearchState(active: Bool, query: String) {
    onSearchActiveChanged?(active)
    if active {
      onSearchQueryChanged?(query)
    }
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger("searchStateChange", data: SearchStateEvent(active: active, query: query))
    } catch {
      // Non-fatal.
    }
  }

  private static func symbolImage(named name: String, selected: Bool) -> UIImage? {
    if selected, let filled = UIImage(systemName: "\(name).fill") {
      return filled
    }
    return UIImage(systemName: name)
  }

  private static func badgeValue(for item: TabBarItemArgs) -> String? {
    if let count = item.badgeCount, count > 0 {
      return count > 99 ? "99+" : String(count)
    }
    if item.badgeDot == true {
      return ""
    }
    return nil
  }
}

private extension Array {
  subscript(safe index: Int) -> Element? {
    indices.contains(index) ? self[index] : nil
  }
}

// MARK: - LanternIOSPlugin N2 Command Extension

extension LanternIOSPlugin {
  @objc public func syncTabBar(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncTabBarArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.reject("LanternIOSPlugin deallocated")
          return
        }
        if let module = self.coordinator.module(named: "NativeTabBarModule") as? NativeTabBarModule {
          module.sync(args)
        }
        invoke.resolve()
      }
    }
  }
}
