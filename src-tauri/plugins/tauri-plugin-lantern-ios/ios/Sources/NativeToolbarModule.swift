// Native iOS Liquid Glass floating bottom toolbar module (M2 N5).
//
// Renders two centered floating bottom capsule surfaces inside
// `coordinator.toolbarContainer` (sharing N1's 120 Hz `edgeBack` fade track and
// N2/N4's 120 Hz `drawer` fade track with zero per-frame IPC):
// 1. `prominentCta` (`BookDetails`): centered `UIButton.Configuration.prominentGlass()`
//    primary reading CTA capsule (replaces Web `.edge-fade-bottom` CTA).
// 2. `arrangeBar` (`Home` shelf reorder): centered Liquid Glass "Done" pill,
//    strictly mutually exclusive with the compact bottom `UITabBar`, with
//    automatic route-change reset so `UITabBar` can never remain stuck hidden.
//
// Zero-file-conflict N5 module discovered dynamically by
// `NativeChromeCoordinator` via `NSClassFromString("NativeToolbarModule")`.
//
// Overlay container & glass tier fallback patterns inspired by:
// - `tauri-plugin-liquid-glass` (https://github.com/hkandala/tauri-plugin-liquid-glass, MIT)
// - `tauri-plugin-system-components` (https://github.com/sosweetham/tauri-plugin-system-components, MIT)

import QuartzCore
import Tauri
import UIKit
import WebKit

struct SyncBottomToolbarArgs: Decodable, Equatable {
  let visible: Bool
  let kind: String
  let label: String
  let sfSymbol: String?
  let disabled: Bool?
}

private struct ToolbarActionEvent: Encodable {
  let kind: String
}

/// Transparent bottom strip hosting the centered floating glass capsule.
/// Passes through all taps outside the interactive button to `WKWebView`.
private final class ToolbarHostView: UIView {
  var onLayoutChanged: (() -> Void)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    onLayoutChanged?()
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !isHidden, alpha > 0.01, isUserInteractionEnabled else { return nil }
    guard bounds.contains(point) else { return nil }
    let hit = super.hitTest(point, with: event)
    if let hit = hit, isInteractiveDescendant(hit) {
      return hit
    }
    return nil
  }

  private func isInteractiveDescendant(_ view: UIView) -> Bool {
    var cursor: UIView? = view
    while let node = cursor, node !== self {
      if node is UIControl {
        return true
      }
      cursor = node.superview
    }
    return false
  }
}

@objc(NativeToolbarModule)
public final class NativeToolbarModule: NSObject, ChromeOverlayModule {
  public let moduleName: String = "NativeToolbarModule"

  private static let prominentCtaHeight: CGFloat = 52.0
  private static let arrangeBarHeight: CGFloat = 48.0
  private static let arrangeBarMinWidth: CGFloat = 132.0
  private static let prominentCtaMinWidth: CGFloat = 176.0
  private static let regularMaxWidth: CGFloat = 340.0
  private static let horizontalMargin: CGFloat = 20.0
  private static let clearanceBreathingRoom: CGFloat = 16.0

  private weak var coordinator: NativeChromeCoordinator?

  private var hostView: ToolbarHostView?
  private var actionButton: UIButton?
  private var currentArgs: SyncBottomToolbarArgs?
  private var suspendedTabBarForToolbar: Bool = false

  // Stored type-erased to keep deployment target at iOS 15.0.
  private var scrollEdgeInteraction: AnyObject?

  public required override init() {
    super.init()
  }

  // MARK: - ChromeOverlayModule

  public func attach(to coordinator: NativeChromeCoordinator) {
    runOnMainActor {
      self.attachOnMain(to: coordinator)
    }
  }

  public func chromeModeDidChange(_ mode: String, animated: Bool) {
    runOnMainActor {
      self.handleChromeModeChange(mode, animated: animated)
    }
  }

  public func themeDidChange(
    scheme: String,
    accentHex: String,
    surfaceHex: String,
    textPrimaryHex: String
  ) {
    runOnMainActor {
      self.rebuildButtonIfNeeded(force: true)
      self.layoutToolbarIfNeeded()
    }
  }

  public func overlaySuppressionDidChange(
    top: Bool,
    bottom: Bool,
    tabs: Bool,
    reason: String?
  ) {
    runOnMainActor {
      self.applyEffectiveVisibility(animated: true)
      self.coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  public func sizeClassDidChange(_ sizeClass: String) {
    runOnMainActor {
      self.reconcileTabBarMutualExclusion(animated: false)
      self.layoutToolbarIfNeeded()
      self.coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  public func keyboardDidChange(height: CGFloat, visible: Bool) {
    runOnMainActor {
      self.applyEffectiveVisibility(animated: true)
      self.coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  public func reduceTransparencyDidChange(_ reduced: Bool) {
    runOnMainActor {
      self.rebuildButtonIfNeeded(force: true)
      self.layoutToolbarIfNeeded()
    }
  }

  // MARK: - Command Application

  @MainActor
  func apply(_ args: SyncBottomToolbarArgs) {
    // Owner-kind guard: a stale unmount hide from another route (e.g. Home's
    // `arrangeBar` cleaning up after BookDetails mounted `prominentCta`) must
    // never dismiss the newly active toolbar.
    if !args.visible,
      let existing = currentArgs,
      existing.visible,
      existing.kind != args.kind
    {
      return
    }

    let previous = currentArgs
    currentArgs = args.visible ? args : nil

    if args.visible {
      rebuildButtonIfNeeded(force: previous != args)
    }

    let visibilityChanged = (previous?.visible ?? false) != args.visible
    reconcileTabBarMutualExclusion(animated: visibilityChanged)
    applyEffectiveVisibility(animated: visibilityChanged)
    layoutToolbarIfNeeded()
    coordinator?.safeAreaBridge.publishMetrics()
    DispatchQueue.main.async { [weak coordinator] in
      coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  // MARK: - Main-Actor Setup & Layout

  @MainActor
  private func attachOnMain(to coordinator: NativeChromeCoordinator) {
    self.coordinator = coordinator

    let container = coordinator.toolbarContainer
    // N1 already registers `toolbarContainer` on `edgeBack`. Registering it on
    // `drawer` as well ensures `arrangeBar` fades smoothly at 120 Hz if the
    // user drags open `PhoneDrawer` during Home reorder mode.
    coordinator.gestureBridge.registerDrawerFadeView(container)

    let host = ToolbarHostView(frame: .zero)
    host.isHidden = true
    host.accessibilityIdentifier = "lantern.toolbar.bar"
    host.onLayoutChanged = { [weak self] in
      self?.coordinator?.safeAreaBridge.publishMetrics()
    }

    container.addSubview(host)
    self.hostView = host

    container.onLayoutMetricsChanged = { [weak self] in
      self?.layoutToolbarIfNeeded()
      self?.coordinator?.safeAreaBridge.publishMetrics()
    }

    installScrollEdgeInteraction(on: host, webview: coordinator.webview)

    coordinator.toolbarClearanceProvider = { [weak self] rootView in
      self?.measuredClearance(in: rootView) ?? 0
    }
    coordinator.toolbarSnapshotProvider = { [weak self] rootView in
      self?.barSnapshot(in: rootView) ?? .hidden
    }

    layoutToolbarIfNeeded()
  }

  @MainActor
  private func installScrollEdgeInteraction(on host: UIView, webview: WKWebView?) {
    #if compiler(>=6.2)
      if #available(iOS 26.0, *) {
        let interaction = UIScrollEdgeElementContainerInteraction()
        interaction.edge = .bottom
        interaction.scrollView = webview?.scrollView
        host.addInteraction(interaction)
        self.scrollEdgeInteraction = interaction
      }
    #endif
  }

  @MainActor
  private func updateScrollEdgeEffectState() {
    guard let coordinator = coordinator else { return }
    let active = isEffectivelyVisible
    #if compiler(>=6.2)
      if #available(iOS 26.0, *) {
        let scrollView = coordinator.webview?.scrollView
        if let interaction = scrollEdgeInteraction as? UIScrollEdgeElementContainerInteraction {
          interaction.scrollView = active ? scrollView : nil
        }
        if coordinator.isReaderMode, let scrollView = scrollView {
          scrollView.bottomEdgeEffect.isHidden = true
        }
      }
    #endif
  }

  @MainActor
  private func handleChromeModeChange(_ mode: String, animated: Bool) {
    guard let coordinator = coordinator else { return }

    if mode == "reader" {
      if currentArgs?.kind == "arrangeBar" {
        currentArgs = nil
      }
      suspendedTabBarForToolbar = false
      hostView?.isHidden = true
      hostView?.alpha = 1
      updateScrollEdgeEffectState()
      coordinator.safeAreaBridge.publishMetrics()
      return
    }

    // Route-change auto-reset double-guard: leaving Home (except when
    // presenting the Settings sheet over it) always clears `arrangeBar` and
    // releases any TabBar suspension so `UITabBar` can never stay hidden.
    if currentArgs?.kind == "arrangeBar", mode != "home", mode != "settings" {
      currentArgs = nil
      suspendedTabBarForToolbar = false
    } else if currentArgs?.kind == "prominentCta", mode != "details", mode != "settings" {
      currentArgs = nil
    }

    reconcileTabBarMutualExclusion(animated: animated)
    applyEffectiveVisibility(animated: animated)
    layoutToolbarIfNeeded()
    coordinator.safeAreaBridge.publishMetrics()
  }

  @MainActor
  private var isEffectivelyVisible: Bool {
    guard let coordinator = coordinator, let args = currentArgs else { return false }
    guard args.visible else { return false }
    if coordinator.isReaderMode
      || coordinator.suppressedBottom
      || coordinator.safeAreaBridge.isKeyboardVisible
    {
      return false
    }
    switch args.kind {
    case "prominentCta":
      return coordinator.chromeMode == "details"
    case "arrangeBar":
      return coordinator.chromeMode == "home" && !coordinator.tabBarController.isSearchActive
    default:
      return false
    }
  }

  @MainActor
  private func reconcileTabBarMutualExclusion(animated: Bool) {
    guard let coordinator = coordinator else { return }
    let arrangeActive =
      isEffectivelyVisible
      && currentArgs?.kind == "arrangeBar"
      && coordinator.safeAreaBridge.currentSizeClass == "compact"

    if arrangeActive {
      if coordinator.tabBarController.isNativeTabBarVisible {
        suspendedTabBarForToolbar = true
        coordinator.setNativeTabBarVisible(false, animated: animated)
      }
    } else if suspendedTabBarForToolbar {
      suspendedTabBarForToolbar = false
      if coordinator.chromeMode == "home" && !coordinator.isReaderMode {
        coordinator.setNativeTabBarVisible(true, animated: animated)
      }
    }
  }

  @MainActor
  private func applyEffectiveVisibility(animated: Bool) {
    guard let host = hostView else { return }
    let visible = isEffectivelyVisible
    let reduceMotion = UIAccessibility.isReduceMotionEnabled
    let shouldAnimate = animated && !reduceMotion && (visible != !host.isHidden)

    if shouldAnimate {
      if visible {
        host.isHidden = false
        host.alpha = 0
        host.transform = CGAffineTransform(translationX: 0, y: 12)
        UIView.animate(
          withDuration: 0.22,
          delay: 0,
          usingSpringWithDamping: 0.88,
          initialSpringVelocity: 0.4,
          options: [.beginFromCurrentState, .allowUserInteraction],
          animations: {
            host.alpha = 1
            host.transform = .identity
          }
        )
      } else {
        UIView.animate(
          withDuration: 0.16,
          delay: 0,
          options: [.beginFromCurrentState, .allowUserInteraction],
          animations: {
            host.alpha = 0
            host.transform = CGAffineTransform(translationX: 0, y: 8)
          },
          completion: { _ in
            if !self.isEffectivelyVisible {
              host.isHidden = true
              host.alpha = 1
              host.transform = .identity
            }
          }
        )
      }
    } else {
      host.isHidden = !visible
      host.alpha = 1
      host.transform = .identity
    }

    updateScrollEdgeEffectState()
  }

  @MainActor
  private func rebuildButtonIfNeeded(force: Bool) {
    guard let host = hostView, let args = currentArgs else { return }
    if !force, actionButton != nil {
      return
    }

    actionButton?.removeFromSuperview()

    let isProminent = args.kind == "prominentCta"
    let tier = GlassSurface.currentTier()
    var config = GlassSurface.buttonConfiguration(
      prominent: isProminent,
      accentColor: coordinator?.accentColor
    )
    config.cornerStyle = .capsule
    config.titleLineBreakMode = .byTruncatingTail

    let font = UIFontMetrics(forTextStyle: .headline).scaledFont(
      for: UIFont.systemFont(ofSize: isProminent ? 16 : 15, weight: .semibold),
      maximumPointSize: 22
    )
    config.attributedTitle = AttributedString(
      args.label,
      attributes: AttributeContainer([.font: font])
    )

    if let symbolName = args.sfSymbol, !symbolName.isEmpty {
      let symbolConfig = UIImage.SymbolConfiguration(
        pointSize: isProminent ? 17 : 15,
        weight: .semibold
      )
      config.image = UIImage(systemName: symbolName, withConfiguration: symbolConfig)
      config.imagePadding = 8
    }

    if isProminent {
      config.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 26, bottom: 0, trailing: 26)
    } else {
      config.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 22)
      config.baseForegroundColor = coordinator?.textPrimaryColor ?? .label
      if tier == .tierC {
        config.baseBackgroundColor = coordinator?.surfaceColor ?? .systemBackground
        config.background.strokeColor = .separator
        config.background.strokeWidth = 1.0
      }
    }

    let buttonKind = args.kind
    let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
      self?.emitToolbarAction(kind: buttonKind)
    })
    button.isEnabled = !(args.disabled ?? false)
    button.accessibilityIdentifier = "lantern.toolbar.\(buttonKind)"
    button.accessibilityLabel = args.label

    if tier != .tierA {
      button.layer.shadowColor = UIColor.black.cgColor
      button.layer.shadowOpacity = (coordinator?.themeScheme == "dark") ? 0.32 : 0.14
      button.layer.shadowRadius = 12
      button.layer.shadowOffset = CGSize(width: 0, height: 4)
    }

    host.addSubview(button)
    self.actionButton = button
  }

  @MainActor
  private func layoutToolbarIfNeeded() {
    guard let coordinator = coordinator, let host = hostView else { return }
    let containerBounds = coordinator.toolbarContainer.bounds
    guard containerBounds.width > 0, containerBounds.height > 0 else { return }

    let rootInsets =
      coordinator.rootViewController?.view.safeAreaInsets
      ?? coordinator.toolbarContainer.safeAreaInsets
    let safeBottom = rootInsets.bottom
    let safeLeft = rootInsets.left
    let safeRight = rootInsets.right
    let isProminent = (currentArgs?.kind ?? "prominentCta") == "prominentCta"
    let buttonHeight = isProminent ? Self.prominentCtaHeight : Self.arrangeBarHeight
    let bottomMargin = max(16.0, safeBottom + 10.0)
    let hostHeight = buttonHeight + bottomMargin

    let savedTransform = host.transform
    host.transform = .identity
    host.frame = CGRect(
      x: 0,
      y: containerBounds.height - hostHeight,
      width: containerBounds.width,
      height: hostHeight
    )
    host.transform = savedTransform

    guard let button = actionButton else { return }
    let availableWidth = max(
      0,
      containerBounds.width - safeLeft - safeRight - Self.horizontalMargin * 2
    )
    let maxPillWidth: CGFloat =
      coordinator.safeAreaBridge.currentSizeClass == "regular"
      ? min(availableWidth, Self.regularMaxWidth)
      : availableWidth
    let minPillWidth = isProminent ? Self.prominentCtaMinWidth : Self.arrangeBarMinWidth

    let fitting = button.sizeThatFits(CGSize(width: maxPillWidth, height: buttonHeight))
    let clampedWidth = min(maxPillWidth, max(minPillWidth, ceil(fitting.width)))

    button.frame = CGRect(
      x: round((host.bounds.width - clampedWidth) * 0.5),
      y: 0,
      width: clampedWidth,
      height: buttonHeight
    )
  }

  @MainActor
  private func emitToolbarAction(kind: String) {
    let generator = UIImpactFeedbackGenerator(style: .light)
    generator.impactOccurred()
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger("toolbarAction", data: ToolbarActionEvent(kind: kind))
    } catch {
      // Non-fatal: plugin listeners may not be attached yet.
    }
  }

  // MARK: - Clearances & Inspection

  @MainActor
  private func measuredClearance(in rootView: UIView) -> CGFloat {
    guard isEffectivelyVisible,
      let host = hostView,
      !host.isHidden,
      let button = actionButton
    else {
      return 0
    }
    let frameInRoot = button.convert(button.bounds, to: rootView)
    guard !frameInRoot.isEmpty, frameInRoot.height > 0, rootView.bounds.height > 0 else {
      return 0
    }
    return max(0, (rootView.bounds.height - frameInRoot.minY) + Self.clearanceBreathingRoom)
  }

  @MainActor
  private func barSnapshot(in rootView: UIView) -> NativeChromeBarSnapshot {
    guard let coordinator = coordinator, let host = hostView, let button = actionButton else {
      return .hidden
    }
    let containerOpacity = Double(
      coordinator.toolbarContainer.layer.presentation()?.opacity
        ?? coordinator.toolbarContainer.layer.opacity
    )
    let effectiveAlpha = Double(host.alpha) * containerOpacity
    let visible =
      isEffectivelyVisible
      && !coordinator.toolbarContainer.isHidden
      && !host.isHidden
      && effectiveAlpha > 0.01
    let frame = button.convert(button.bounds, to: rootView)
    return NativeChromeBarSnapshot(
      visible: visible,
      alpha: visible ? effectiveAlpha : 0.0,
      height: visible ? Double(frame.height) : 0.0,
      frame: NativeChromeRect(
        x: Double(frame.origin.x),
        y: Double(frame.origin.y),
        width: Double(frame.size.width),
        height: Double(frame.size.height)
      )
    )
  }

  private func runOnMainActor(_ work: @escaping @MainActor () -> Void) {
    if Thread.isMainThread {
      MainActor.assumeIsolated(work)
    } else {
      DispatchQueue.main.async {
        MainActor.assumeIsolated(work)
      }
    }
  }
}

// MARK: - LanternIOSPlugin N5 Command Extension

extension LanternIOSPlugin {
  @objc public func syncBottomToolbar(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncBottomToolbarArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.resolve()
          return
        }
        if let module = self.coordinator.module(named: "NativeToolbarModule") as? NativeToolbarModule {
          module.apply(args)
        }
        invoke.resolve()
      }
    }
  }
}
