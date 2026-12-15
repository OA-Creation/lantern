// Zero-reparenting `UITabBarController` container and passthrough overlay views.
//
// `WKWebView` stays pinned full-bleed on the root UIViewController at index 0.
// `LanternTabBarController` sits above it as a child VC: workspace tabs (0..4)
// hold `TransparentPassthroughVC` instances whose empty areas return `nil` from
// `hitTest`, letting taps/scrolls reach `WKWebView` directly while preserving
// real Liquid Glass refraction behind `UITabBar` and native `UISearchTab`.
//
// Overlay container & `UITabBarController` iOS 18/26 patterns inspired by:
// - `tauri-plugin-system-components` (https://github.com/sosweetham/tauri-plugin-system-components, MIT)
// - `callstack/react-native-bottom-tabs` (https://github.com/callstack/react-native-bottom-tabs, MIT)

import UIKit

/// Transparent leaf view for workspace tabs (0..4) that never intercepts touches.
public final class TransparentPassthroughView: UIView {
  public override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  public override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    let hit = super.hitTest(point, with: event)
    return hit === self ? nil : hit
  }
}

/// Child VC for each non-search workspace tab (0..4).
public final class TransparentPassthroughVC: UIViewController {
  public let workspaceId: String

  public init(workspaceId: String) {
    self.workspaceId = workspaceId
    super.init(nibName: nil, bundle: nil)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  public override func loadView() {
    self.view = TransparentPassthroughView()
  }

  public override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
    view.isOpaque = false
  }
}

/// Top-level sibling overlay above `LanternTabBarController` for native nav bars,
/// bottom toolbars, iPad accessory pills, settings nav bar, and context-menu anchors.
/// Passes through all touches that do not land on an active child control.
public final class PassthroughOverlayView: UIView {
  public var onLayoutMetricsChanged: (() -> Void)?

  public override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  public override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !isHidden, alpha > 0.01, isUserInteractionEnabled else { return nil }
    let hit = super.hitTest(point, with: event)
    return hit === self ? nil : hit
  }

  public override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    onLayoutMetricsChanged?()
  }

  public override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    if previousTraitCollection?.horizontalSizeClass != traitCollection.horizontalSizeClass
      || previousTraitCollection?.userInterfaceStyle != traitCollection.userInterfaceStyle
      || previousTraitCollection?.preferredContentSizeCategory != traitCollection.preferredContentSizeCategory
    {
      onLayoutMetricsChanged?()
    }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    onLayoutMetricsChanged?()
  }
}

/// Host wrapper around `LanternTabBarController.view` that intercepts UIKit's
/// private `UITransitionView` / `UIViewControllerWrapperView` hits and returns
/// `nil` whenever the tap landed outside `UITabBar` and outside any opaque child
/// VC (such as the active `UISearchTab` search results controller).
public final class PassthroughTabHostView: UIView {
  public weak var tabBarController: LanternTabBarController?

  public override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  public override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !isHidden, alpha > 0.01, isUserInteractionEnabled else { return nil }
    guard let tabController = tabBarController else { return nil }
    guard let hit = super.hitTest(point, with: event) else { return nil }
    if hit === self || hit === tabController.view || hit is TransparentPassthroughView {
      return nil
    }
    if tabController.isSearchActive {
      return hit
    }
    if shouldCaptureHit(hit, inside: tabController) {
      return hit
    }
    return nil
  }

  private func shouldCaptureHit(_ hit: UIView, inside tabController: LanternTabBarController) -> Bool {
    // Always capture touches inside the UITabBar itself or any interactive
    // floating tab/search bar element.
    if !tabController.tabBar.isHidden, tabController.tabBar.alpha > 0.01,
      hit.isDescendant(of: tabController.tabBar)
    {
      return true
    }

    // If the currently selected VC is NOT a TransparentPassthroughVC (e.g. a
    // UINavigationController hosting NativeSearchResultsVC), capture its subtree.
    if let selected = tabController.selectedViewController,
      !(selected is TransparentPassthroughVC),
      hit.isDescendant(of: selected.view)
    {
      return true
    }

    // Walk up from `hit` to see if it belongs to a real interactive chrome control
    // (such as iOS 18/26's floating top/bottom tab bar platter or search pill
    // hosted outside the legacy `tabBar` view) vs a passive UIKit transition wrapper.
    var cursor: UIView? = hit
    while let node = cursor, node !== self, node !== tabController.view {
      if node is UITabBar || node is UISearchBar || node is UINavigationBar
        || node is UIControl || node is UICollectionView || node is UITableView
        || node is UITextField
      {
        return true
      }
      let className = NSStringFromClass(type(of: node))
      if className.contains("FloatingTabBar") || className.contains("TabBarPlatter")
        || className.contains("TabAccessory")
      {
        return true
      }
      cursor = node.superview
    }
    return false
  }
}

/// Real `UITabBarController` mounted over `WKWebView` with zero reparenting.
///
/// N1 provides the transparent container, iOS 18+/26+ configuration hooks,
/// layout measurement, and hard visibility control. N2 populates the 5 workspace
/// `UITab`s + `UISearchTab`, N7 mounts `NativeSearchResultsVC` in `UISearchTab`,
/// and N9 tunes iPad regular-width top floating tab bar behavior.
public final class LanternTabBarController: UITabBarController {
  public var isSearchActive: Bool = false
  public var onLayoutMetricsChanged: (() -> Void)?

  private var hasActiveTabs: Bool = false

  public override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
    view.isOpaque = false
    if #available(iOS 18.0, *) {
      // Enables iPadOS top-centered floating capsule tab bar in `.regular` width
      // and automatically adapts to bottom tab bar in `.compact` width.
      self.mode = .tabBar
    }
    // Hidden in N1 until N2 populates tabs and requests `visible = true`.
    tabBar.isHidden = true
    clearInternalBackgrounds()
  }

  public override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    clearInternalBackgrounds()
    onLayoutMetricsChanged?()
  }

  public override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    if previousTraitCollection?.horizontalSizeClass != traitCollection.horizontalSizeClass {
      onLayoutMetricsChanged?()
    }
  }

  /// Marks whether N2/N9 have populated native tabs and wish the bar visible.
  public func setNativeTabBarVisible(_ visible: Bool) {
    hasActiveTabs = visible
    tabBar.isHidden = !visible
    if #available(iOS 18.0, *) {
      setTabBarHidden(!visible, animated: false)
    }
    onLayoutMetricsChanged?()
  }

  public var isNativeTabBarVisible: Bool {
    hasActiveTabs && !tabBar.isHidden && tabBar.alpha > 0.01
  }

  /// Configures iOS 26+ `tabBarMinimizeBehavior` when supported.
  public func setMinimizeOnScroll(_ enabled: Bool) {
    #if compiler(>=6.2)
      if #available(iOS 26.0, *) {
        self.tabBarMinimizeBehavior = enabled ? .onScrollDown : .never
      }
    #endif
  }

  /// Measured bottom clearance (pt) for compact floating `UITabBar` (+ 12pt gutter).
  public func measuredBottomTabBarClearance(in rootView: UIView) -> CGFloat {
    guard isNativeTabBarVisible, traitCollection.horizontalSizeClass != .regular else {
      return 0
    }
    let frameInRoot = tabBar.convert(tabBar.bounds, to: rootView)
    guard !frameInRoot.isEmpty, frameInRoot.height > 0, rootView.bounds.height > 0 else {
      return 0
    }
    // Only treat as bottom bar when positioned in the lower half of the screen.
    guard frameInRoot.midY > rootView.bounds.height * 0.5 else { return 0 }
    return max(0, (rootView.bounds.height - frameInRoot.minY) + 12.0)
  }

  /// Measured top clearance (pt) for iPadOS `.regular` floating top `UITabBar`.
  public func measuredIPadTopTabBarClearance(in rootView: UIView) -> CGFloat {
    guard isNativeTabBarVisible, traitCollection.horizontalSizeClass == .regular else {
      return 0
    }
    let frameInRoot = tabBar.convert(tabBar.bounds, to: rootView)
    if !frameInRoot.isEmpty, frameInRoot.height > 0, frameInRoot.midY < rootView.bounds.height * 0.5 {
      return max(0, frameInRoot.maxY + 8.0)
    }
    // On iOS 18+/26+ iPad `.tabBar` mode, the floating capsule may live in a
    // private container rather than `tabBar.frame`; fall back to `safeTop + 60pt`
    // only when native tabs are actively shown in `.regular` width.
    return rootView.safeAreaInsets.top + 60.0
  }

  public func tabBarSnapshot(in rootView: UIView) -> NativeChromeBarSnapshot {
    let visible = isNativeTabBarVisible && !view.isHidden && view.alpha > 0.01
    let frame = tabBar.convert(tabBar.bounds, to: rootView)
    return NativeChromeBarSnapshot(
      visible: visible,
      alpha: visible ? Double(min(view.alpha, tabBar.alpha)) : 0.0,
      height: visible ? Double(frame.height) : 0.0,
      frame: NativeChromeRect(
        x: Double(frame.origin.x),
        y: Double(frame.origin.y),
        width: Double(frame.size.width),
        height: Double(frame.size.height)
      )
    )
  }

  private func clearInternalBackgrounds() {
    view.backgroundColor = .clear
    view.isOpaque = false
    clearPassiveContainerBackgrounds(in: view, depth: 0)
  }

  private func clearPassiveContainerBackgrounds(in container: UIView, depth: Int) {
    guard depth < 4 else { return }
    let opaqueSelectedView: UIView? = {
      guard let selected = selectedViewController, !(selected is TransparentPassthroughVC) else {
        return nil
      }
      return selected.viewIfLoaded
    }()

    for subview in container.subviews {
      if subview === tabBar || subview === opaqueSelectedView { continue }
      if subview is UITabBar || subview is UISearchBar || subview is UINavigationBar
        || subview is UIVisualEffectView || subview is UIControl
        || subview is UICollectionView || subview is UITableView
      {
        continue
      }
      let name = NSStringFromClass(type(of: subview))
      if name.contains("FloatingTabBar") || name.contains("TabBarPlatter")
        || name.contains("TabAccessory")
      {
        continue
      }
      subview.backgroundColor = .clear
      subview.isOpaque = false
      clearPassiveContainerBackgrounds(in: subview, depth: depth + 1)
    }
  }
}
